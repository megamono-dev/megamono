import { spawnSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { rustState } from './rust-state';

vi.mock('node:child_process', () => ({ spawnSync: vi.fn() }));

describe('the Rust state that Nx has no files for', () => {
  let base: string;
  let root: string;
  let env: Record<string, string>;
  const write = (path: string, source: string) => {
    mkdirSync(dirname(join(base, path)), { recursive: true });
    writeFileSync(join(base, path), source);
  };
  const state = (more: Record<string, string> = {}) =>
    rustState(root, { ...env, ...more });

  beforeEach(() => {
    base = realpathSync(mkdtempSync(join(tmpdir(), 'nx-cargo-state-')));
    root = join(base, 'above/repo');
    mkdirSync(root, { recursive: true });
    env = { CARGO_HOME: join(base, 'cargo-home') };
    answer('1.99.1');
  });
  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(base, { recursive: true, force: true });
  });
  const answer = (version: string, status = 0) =>
    vi
      .mocked(spawnSync)
      .mockImplementation(
        (tool) =>
          ({ status, stdout: `${tool} ${version}` }) as ReturnType<
            typeof spawnSync
          >,
      );

  it('is the same until something changes', () => {
    write('above/repo/.cargo/config.toml', '[build]\njobs = 2\n');
    expect(state()).toBe(state());
    expect(state()).toMatch(/^[0-9a-f]{64}$/);
  });

  it('changes with the toolchain, and asks the rustc that Cargo uses', () => {
    const before = state();
    expect(state({ RUSTC: '/opt/rustc' })).not.toBe(before);
    expect(spawnSync).toHaveBeenCalledWith(
      '/opt/rustc',
      ['-vV'],
      expect.objectContaining({ cwd: root }),
    );
    answer('1.98.0');
    expect(state()).not.toBe(before);
  });

  it.each([
    ...['RUSTFLAGS', 'CARGO_ENCODED_RUSTFLAGS', 'CARGO_BUILD_RUSTFLAGS'],
    ...['RUSTDOCFLAGS', 'RUSTC_BOOTSTRAP', 'RUSTUP_TOOLCHAIN'],
    ...['CARGO_BUILD_TARGET', 'RUSTC_WORKSPACE_WRAPPER', 'CLIPPY_CONF_DIR'],
    'CARGO_TARGET_AARCH64_APPLE_DARWIN_RUSTFLAGS',
    'CARGO_TARGET_AARCH64_APPLE_DARWIN_RUNNER',
    'CARGO_PROFILE_TEST_OVERFLOW_CHECKS',
    'RUSTC_WRAPPER',
  ])('changes with %s', (name) => {
    const one = state({ [name]: 'one' });
    expect(one).not.toBe(state());
    expect(one).not.toBe(state({ [name]: 'two' }));
  });

  it.each([
    ['CARGO_TARGET_DIR', '/build'],
    ['CARGO_BUILD_JOBS', '2'],
    ['CARGO_TERM_COLOR', 'always'],
    ['CARGO_REGISTRIES_MINE_TOKEN', 'secret'],
    ['RUSTC_WRAPPER', '/opt/bin/sccache'],
    ['OTHER', 'x'],
  ])('stays the same with %s=%s', (name, value) => {
    expect(state({ [name]: value })).toBe(state());
  });

  it.each([
    'above/repo/.cargo/config.toml',
    'above/repo/.cargo/config',
    'above/.cargo/config.toml',
    'cargo-home/config.toml',
  ])('changes with %s', (path) => {
    const before = state();
    write(path, '[build]\nrustflags = ["--cfg", "a"]\n');
    const one = state();
    expect(one).not.toBe(before);
    write(path, '[build]\nrustflags = ["--cfg", "b"]\n');
    expect(state()).not.toBe(one);
  });

  it('changes with the files that the config includes or names', () => {
    write(
      'above/repo/.cargo/config.toml',
      `include = ["more.toml"]\n[build]\nrustflags = ["-Clink-arg=-Tmemory.x"]\n`,
    );
    write('above/repo/.cargo/more.toml', `[target.x]\nrunner = './run.sh'\n`);
    const seen = [state()];
    for (const path of ['memory.x', 'run.sh', '.cargo/more.toml']) {
      write(`above/repo/${path}`, path);
      seen.push(state());
      write(`above/repo/${path}`, `${path} edited`);
      seen.push(state());
    }
    // Without its text, more.toml no longer names run.sh.
    expect(new Set(seen).size).toBe(seen.length);
  });

  it.each([
    ['paths = ["../fork"]', true],
    [`[patch.crates-io]\nx = { path = '../fork' }`, true],
    ['[alias]\nfork = "../fork"', false],
    ['[build]\ntarget-dir = "../fork"', false],
    ['paths = ["fork"]', false],
  ])('is unsure when the config has %s: %s', (config, unsure) => {
    write('above/fork/Cargo.toml', '');
    write('above/repo/fork/Cargo.toml', '');
    write('above/repo/.cargo/config.toml', config);
    if (unsure) expect(() => state()).toThrow("Nx can't see the files in");
    else expect(state()).toBe(state());
  });

  it("is unsure when a tool doesn't run", () => {
    answer('', 1);
    expect(() => state()).toThrow("rustc didn't run");
  });
});

describe('print-rust-state', () => {
  const print = async () => {
    const written = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    vi.resetModules();
    await import('./print-rust-state.js');
    const text = String(written.mock.calls.at(-1)?.[0]);
    written.mockRestore();
    return text;
  };

  it('prints something new when it is unsure, and never fails', async () => {
    vi.mocked(spawnSync).mockReturnValue({ status: null } as ReturnType<
      typeof spawnSync
    >);
    const first = await print();
    expect(first).toContain("rustc didn't run");
    expect(await print()).not.toBe(first);
  });
});
