import type * as Devkit from '@nx/devkit';
import type { ProjectConfiguration } from '@nx/devkit';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createNodes, getCargoDiagnostics } from './cargo';

const api = vi.hoisted(() => ({
  globAsync: undefined as unknown,
  glob: undefined as unknown,
  NX_VERSION: undefined as unknown,
}));
vi.mock('@nx/devkit', async (original) => ({
  ...(await original<typeof Devkit>()),
  get globAsync() {
    return api.globAsync;
  },
  get glob() {
    return api.glob;
  },
  get NX_VERSION() {
    return api.NX_VERSION;
  },
}));

const LOCK = `version = 4

[[package]]
name = "app"
version = "0.1.0"
`;

// Nx's own glob reads real files here. Windows can't start a script as cargo.
describe.skipIf(process.platform === 'win32')('the files that Nx sees', () => {
  let base: string;
  let root: string;
  beforeEach(async () => {
    const devkit = await vi.importActual<typeof Devkit>('@nx/devkit');
    api.globAsync = devkit.globAsync;
    api.glob = devkit.glob;
    api.NX_VERSION = devkit.NX_VERSION;
    base = mkdtempSync(join(tmpdir(), 'nx-cargo-visible-'));
    root = join(base, 'repo');
    // Nothing here may use your daemon, folders or tools.
    vi.stubEnv('NX_DAEMON', 'false');
    for (const name of [
      ...['HOME', 'CFFIXED_USER_HOME', 'CARGO_HOME'],
      ...['NX_CACHE_DIRECTORY', 'NX_WORKSPACE_DATA_DIRECTORY'],
    ])
      vi.stubEnv(name, join(base, 'home'));
    vi.stubEnv('PATH', `${join(base, 'bin')}:/usr/bin:/bin`);
    const metadata = {
      packages: [
        {
          id: 'app',
          name: 'app',
          version: '0.1.0',
          manifest_path: join(root, 'app/Cargo.toml'),
          dependencies: [],
          targets: [
            { name: 'app', kind: ['lib'], src_path: join(root, 'app/lib.rs') },
          ],
        },
      ],
      workspace_members: ['app'],
      workspace_root: join(root, 'app'),
      target_directory: join(root, 'app/target'),
    };
    write('app/Cargo.toml', '');
    write('app/Cargo.lock', LOCK);
    write('app/lib.rs', '');
    write('nx.json', '{}');
    write('../bin/metadata.json', JSON.stringify(metadata));
    write('../bin/cargo', '#!/bin/sh\ncat "${0%/*}/metadata.json"\n', 0o755);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(base, { recursive: true, force: true });
  });

  function write(path: string, source: string, mode?: number) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), source, { mode });
  }

  async function test(nxJsonConfiguration: object = {}) {
    const infer = createNodes[1] as unknown as (
      files: readonly string[],
      options: object,
      context: object,
    ) => Promise<
      [string, { projects: Record<string, ProjectConfiguration> }][]
    >;
    const found = await infer(
      ['app/Cargo.toml'],
      {},
      { workspaceRoot: root, nxJsonConfiguration },
    );
    expect(getCargoDiagnostics()).toEqual([]);
    const { cache, metadata } = found[0][1].projects.app.targets?.test ?? {};
    return { cache, description: metadata?.description };
  }

  // A deleted file that matches this makes `nx affected` pick every project.
  it('are not in the glob that Nx finds projects by', () => {
    expect(createNodes[0]).toBe('**/Cargo.toml');
  });

  it('include the sources and the lockfile, on old and new versions', async () => {
    expect((await test()).cache).toBe(true);
    // Nx 18 has no globAsync.
    api.globAsync = undefined;
    expect((await test()).cache).toBe(true);
  });

  it('do not include what .nxignore ignores', async () => {
    write('.nxignore', '*.rs\n');
    expect(await test()).toEqual({
      cache: false,
      description:
        "Test Cargo package app. Not cached: it uses app/lib.rs, which Nx can't hash.",
    });
  });

  it.each([
    ['is missing', undefined],
    ['fails', () => Promise.reject(new Error('moved'))],
  ])('are unknown when the function for it %s', async (_, glob) => {
    api.globAsync = api.glob = glob;
    expect(await test()).toEqual({
      cache: false,
      description:
        "Test Cargo package app. Not cached: Nx didn't list the files it can hash.",
    });
  });

  it.each([
    ['22.7.5', 'the daemon of Nx 22.7.5 may keep old environment variables'],
    [undefined, "it isn't clear which version of Nx runs it"],
  ])('are not enough when Nx is %s', async (version, because) => {
    api.NX_VERSION = version;
    const { cache, description } = await test();
    expect(cache).toBe(false);
    expect(description).toContain(`Not cached: ${because}`);
  });

  it('are used with the settings in nx.json', async () => {
    const targetDefaults = { test: { inputs: [] } };
    expect((await test({ targetDefaults })).cache).toBe(false);
  });
});
