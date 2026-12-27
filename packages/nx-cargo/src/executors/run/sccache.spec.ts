import { logger } from '@nx/devkit';
import { spawnSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sccacheEnvironment } from './sccache';

vi.mock('node:child_process', () => ({ spawnSync: vi.fn() }));

const installed = (yes: boolean) =>
  vi
    .mocked(spawnSync)
    .mockReturnValue({ status: yes ? 0 : null } as ReturnType<
      typeof spawnSync
    >);

describe('sharing compiled crates through sccache', () => {
  let root: string;
  let warn: ReturnType<typeof vi.spyOn>;
  const settings = (source: string) =>
    writeFileSync(join(root, 'megamono.json'), source);

  beforeEach(() => {
    vi.mocked(spawnSync).mockClear();
    root = mkdtempSync(join(tmpdir(), 'nx-cargo-sccache-'));
    vi.stubEnv('TMPDIR', root);
    vi.stubEnv('TEMP', root);
    vi.stubEnv('RUSTC_WRAPPER', undefined);
    vi.stubEnv('CARGO_BUILD_RUSTC_WRAPPER', undefined);
    vi.stubEnv('CARGO_HOME', join(root, 'cargo-home'));
    vi.stubEnv('NX_INVOCATION_ROOT_PID', '4242');
    warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
    settings('{"worktrees":{"rust":"sccache"}}');
    installed(true);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    rmSync(root, { recursive: true, force: true });
  });

  it('wraps rustc when the setting is on and sccache runs', () => {
    expect(sccacheEnvironment(root)).toMatchObject({
      RUSTC_WRAPPER: 'sccache',
      TMPDIR: root,
    });
    expect(warn).not.toHaveBeenCalled();
  });

  it.each(['{}', '{"worktrees":{"rust":"per-worktree"}}', 'not JSON'])(
    'changes nothing with %s',
    (source) => {
      settings(source);
      expect(sccacheEnvironment(root)).toBeUndefined();
      rmSync(join(root, 'megamono.json'));
      expect(sccacheEnvironment(root)).toBeUndefined();
      expect(spawnSync).not.toHaveBeenCalled();
      expect(warn).not.toHaveBeenCalled();
    },
  );

  it.each(['/opt/wrapper', ''])('leaves RUSTC_WRAPPER=%j alone', (wrapper) => {
    vi.stubEnv('RUSTC_WRAPPER', wrapper);
    expect(sccacheEnvironment(root)).toBeUndefined();
    expect(warn).not.toHaveBeenCalled();
  });

  it("leaves a wrapper from Cargo's own settings alone", () => {
    mkdirSync(join(root, '.cargo'));
    const config = join(root, '.cargo/config.toml');
    writeFileSync(config, '[build]\n# rustc-wrapper = "x"\njobs = 2\n');
    expect(sccacheEnvironment(root)).toBeDefined();
    writeFileSync(config, '[build]\nrustc-wrapper = "/opt/wrapper"\n');
    expect(sccacheEnvironment(root)).toBeUndefined();
    rmSync(config);
    vi.stubEnv('CARGO_BUILD_RUSTC_WRAPPER', '/opt/wrapper');
    expect(sccacheEnvironment(root)).toBeUndefined();
    expect(spawnSync).toHaveBeenCalledTimes(1);
    expect(warn).not.toHaveBeenCalled();
  });

  it('warns once in each run when sccache is missing', () => {
    installed(false);
    for (let task = 0; task < 3; task++)
      expect(sccacheEnvironment(root)).toBeUndefined();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0][0])).toContain('Building without it');

    vi.stubEnv('NX_INVOCATION_ROOT_PID', '4243');
    sccacheEnvironment(root);
    expect(warn).toHaveBeenCalledTimes(2);
  });

  it('warns again when an old run had the same process id', () => {
    installed(false);
    sccacheEnvironment(root);
    const yesterday = new Date(Date.now() - 86_400_000);
    utimesSync(join(root, 'megamono-no-sccache-4242'), yesterday, yesterday);
    sccacheEnvironment(root);
    sccacheEnvironment(root);
    expect(warn).toHaveBeenCalledTimes(2);
  });

  it('warns each time when an older Nx has no id for the run', () => {
    vi.stubEnv('NX_INVOCATION_ROOT_PID', undefined);
    installed(false);
    sccacheEnvironment(root);
    sccacheEnvironment(root);
    expect(warn).toHaveBeenCalledTimes(2);
  });
});
