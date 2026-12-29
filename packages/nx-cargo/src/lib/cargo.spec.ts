import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { DependencyType, type ProjectConfiguration } from '@nx/devkit';
import {
  collectCargoMetadata,
  createNodes,
  getCargoDiagnostics,
  dependenciesFromCargoMetadata,
  projectsFromCargoMetadata,
  type CargoMetadata,
  type CargoMetadataPackage,
  type CargoMetadataRecord,
} from './cargo';

// Nx lists its files here, and that must not start or ask a daemon.
beforeAll(() => vi.stubEnv('NX_DAEMON', 'false'));

describe('Cargo createNodes compatibility', () => {
  it('adapts the Nx 18/19 single-file createNodes contract', async () => {
    const workspaceRoot = await mkdtemp(resolve(tmpdir(), 'nx-cargo-v1-node-'));
    const singleFileCallback = createNodes[1] as unknown as (
      configFile: string,
      options: Record<string, never>,
      context: { workspaceRoot: string },
    ) => Promise<{ projects: Record<string, ProjectConfiguration> }>;

    const result = await singleFileCallback(
      'missing/Cargo.toml',
      {},
      {
        workspaceRoot,
      },
    );

    expect(Array.isArray(result)).toBe(false);
    expect(result.projects).toEqual({});
    expect(getCargoDiagnostics()).toHaveLength(1);
  });
});

function cargoPackage(
  root: string,
  name: string,
  kind: string[],
  dependencies: CargoMetadataPackage['dependencies'] = [],
): CargoMetadataPackage {
  return {
    id: `${name} 0.1.0 (path+file://${root})`,
    name,
    manifest_path: resolve(root, 'Cargo.toml'),
    dependencies,
    targets: [{ kind }],
  };
}

function metadata(
  root: string,
  packages: CargoMetadataPackage[],
): CargoMetadata {
  return {
    packages,
    workspace_members: packages.map((pkg) => pkg.id),
    workspace_root: root,
    target_directory: resolve(root, 'target'),
  };
}

async function cargoFixture() {
  const root = await mkdtemp(resolve(tmpdir(), 'nx-cargo-'));
  const coreRoot = resolve(root, 'packages/core');
  const helperRoot = resolve(root, 'packages/helper');
  const appManifestRoot = resolve(root, 'apps/desktop/src-tauri');
  await Promise.all([
    mkdir(coreRoot, { recursive: true }),
    mkdir(helperRoot, { recursive: true }),
    mkdir(appManifestRoot, { recursive: true }),
  ]);
  await writeFile(resolve(appManifestRoot, 'tauri.conf.json'), '{}');
  const core = cargoPackage(coreRoot, 'core', ['lib']);
  const helper = cargoPackage(helperRoot, 'helper', ['lib']);
  const desktop = cargoPackage(
    appManifestRoot,
    'desktop',
    ['bin'],
    [
      { name: 'core', path: coreRoot, kind: 'normal' },
      { name: 'core', path: coreRoot, kind: 'dev', target: 'cfg(test)' },
      { name: 'helper', path: helperRoot, kind: 'build' },
      { name: 'serde', path: null, kind: 'normal' },
    ],
  );
  const record: CargoMetadataRecord = {
    manifest: 'Cargo.toml',
    metadata: metadata(root, [core, helper, desktop]),
  };
  return { root, core, helper, desktop, record };
}

describe('projectsFromCargoMetadata', () => {
  it('creates one project per package and no virtual workspace project', async () => {
    const { root, record } = await cargoFixture();
    const [[source, result]] = projectsFromCargoMetadata([record], root);
    expect(source).toBe('Cargo.toml');
    expect(Object.keys(result.projects).sort()).toEqual([
      'apps/desktop',
      'packages/core',
      'packages/helper',
    ]);
    expect(result.projects['.']).toBeUndefined();
    expect(result.projects['packages/core']).toMatchObject({
      name: 'core',
      projectType: 'library',
      tags: ['platform:rust', 'scope:shared', 'type:util'],
    });
    expect(result.projects['apps/desktop']).toMatchObject({
      name: 'desktop',
      projectType: 'application',
      tags: [
        'app:desktop',
        'platform:rust',
        'scope:shared',
        'type:app',
        'visibility:internal',
      ],
      metadata: { technologies: ['rust', 'tauri'] },
    });
  });

  it('leaves the app type to a tag set by hand, and off a plain binary', async () => {
    const { root, record } = await cargoFixture();
    await writeFile(
      resolve(root, 'apps/desktop/project.json'),
      '{"tags":["app:web"]}',
    );
    const daemonRoot = resolve(root, 'apps/daemon');
    await mkdir(daemonRoot, { recursive: true });
    const daemon = cargoPackage(daemonRoot, 'daemon', ['bin']);
    const [[, { projects }]] = projectsFromCargoMetadata([record], root);
    const [[, tools]] = projectsFromCargoMetadata(
      [{ manifest: 'Cargo.toml', metadata: metadata(root, [daemon]) }],
      root,
    );
    for (const project of [
      projects['apps/desktop'],
      tools.projects['apps/daemon'],
    ]) {
      expect(project.tags).toContain('type:app');
      expect(project.tags?.join()).not.toContain('app:desktop');
    }
  });

  it('always scopes commands to one package and supports renamed targets and flags', async () => {
    const { root, record } = await cargoFixture();
    const [[, result]] = projectsFromCargoMetadata([record], root, {
      buildTargetName: 'compile',
      lintTargetName: 'clippy',
      target: 'aarch64-apple-darwin',
      features: ['desktop', 'updates'],
      noDefaultFeatures: true,
      profile: 'release',
      targetDir: 'dist/cargo',
      locked: true,
      allTargets: true,
      denyWarnings: true,
    });
    const desktop = result.projects['apps/desktop'];
    expect(desktop.targets?.['build']).toBeUndefined();
    expect(desktop.targets?.['compile']).toMatchObject({
      cache: false,
      inputs: ['default', '^default'],
      outputs: [
        `{workspaceRoot}/dist/cargo/desktop/aarch64-apple-darwin/release/desktop`,
      ],
    });
    expect(desktop.targets?.['compile'].executor).toBe(
      '@megamono/nx-cargo:run',
    );
    expect(desktop.targets?.['compile'].options?.['args']).toEqual([
      'build',
      '--manifest-path',
      'apps/desktop/src-tauri/Cargo.toml',
      '--package',
      'desktop',
      '--target',
      'aarch64-apple-darwin',
      '--features',
      'desktop,updates',
      '--no-default-features',
      '--profile',
      'release',
      '--locked',
      '--all-targets',
      '--target-dir',
      'dist/cargo/desktop',
    ]);
    expect(desktop.targets?.['clippy'].options?.['args'].slice(-3)).toEqual([
      '--',
      '-D',
      'warnings',
    ]);
    expect(desktop.targets?.['tauri'].options?.['args']).toContain('--package');
    // Nothing says here that Nx can see Cargo.lock.
    for (const target of Object.values(desktop.targets ?? {}))
      expect(target.cache).toBe(false);
  });

  it('applies a configured scope tag to every inferred project', async () => {
    const { root, record } = await cargoFixture();
    const [[, result]] = projectsFromCargoMetadata([record], root, {
      scope: 'acme-tools',
    });
    expect(result.projects['apps/desktop'].tags).toContain('scope:acme-tools');
    expect(result.projects['packages/core'].tags).toContain('scope:acme-tools');
  });

  it('uses the local pinned npm Tauri CLI when the lifted app provides it', async () => {
    const { root, record } = await cargoFixture();
    await writeFile(
      resolve(root, 'apps/desktop/package.json'),
      JSON.stringify({
        devDependencies: { '@tauri-apps/cli': '2.11.4' },
      }),
    );
    const [[, result]] = projectsFromCargoMetadata([record], root);
    expect(result.projects['apps/desktop'].targets?.['tauri']).toMatchObject({
      outputs: expect.arrayContaining([
        '{workspaceRoot}/.nx/cargo/desktop/release/bundle',
      ]),
      options: {
        cwd: 'apps/desktop',
        tool: 'tauri',
        args: [
          'build',
          '--ci',
          '--',
          '--package',
          'desktop',
          '--target-dir',
          '../../.nx/cargo/desktop',
        ],
      },
    });
  });
});

describe("what a crate's AGENTS.md says", () => {
  it('names the files that Cargo and Tauri write', async () => {
    const { root, record } = await cargoFixture();
    const [[, { projects }]] = projectsFromCargoMetadata([record], root);
    const why = expect.any(String);
    expect(projects['packages/core'].metadata?.['megamono:notes']).toEqual({
      schemaVersion: 1,
      found: [{ what: 'Rust library', from: 'Cargo.toml' }],
      tools: ['cargo'],
      generated: [{ path: '../../Cargo.lock', why }],
      graph: [{ path: 'Cargo.toml', why }],
    });
    expect(projects['apps/desktop'].metadata?.['megamono:notes']).toEqual({
      schemaVersion: 1,
      found: [{ what: 'Tauri app', from: 'src-tauri/Cargo.toml' }],
      tools: ['cargo', 'tauri'],
      generated: [
        { path: '../../Cargo.lock', why },
        { path: 'src-tauri/gen/schemas/', why },
      ],
      graph: [{ path: 'src-tauri/Cargo.toml', why }],
    });
  });
});

describe('dependenciesFromCargoMetadata', () => {
  it('maps normal, development, build, and target-specific paths to deduplicated static edges', async () => {
    const { root, record } = await cargoFixture();
    const [[, result]] = projectsFromCargoMetadata([record], root);
    const projects = Object.fromEntries(
      Object.values(result.projects).map((project) => [project.name, project]),
    ) as Record<string, ProjectConfiguration>;
    expect(dependenciesFromCargoMetadata([record], projects, root)).toEqual([
      {
        source: 'desktop',
        target: 'core',
        sourceFile: 'apps/desktop/src-tauri/Cargo.toml',
        type: DependencyType.static,
      },
      {
        source: 'desktop',
        target: 'helper',
        sourceFile: 'apps/desktop/src-tauri/Cargo.toml',
        type: DependencyType.static,
      },
    ]);
  });
});

describe('collectCargoMetadata', () => {
  it('runs metadata once for a workspace and separately for an excluded nested package', async () => {
    const root = await mkdtemp(resolve(tmpdir(), 'nx-cargo-roots-'));
    const memberRoot = resolve(root, 'crates/member');
    const excludedRoot = resolve(root, 'examples/excluded');
    await Promise.all([
      mkdir(memberRoot, { recursive: true }),
      mkdir(excludedRoot, { recursive: true }),
    ]);
    await writeFile(
      resolve(root, 'Cargo.toml'),
      '[workspace]\nmembers=["crates/member"]\n',
    );
    await writeFile(
      resolve(memberRoot, 'Cargo.toml'),
      '[package]\nname="member"\nversion="0.1.0"\n',
    );
    await writeFile(
      resolve(excludedRoot, 'Cargo.toml'),
      '[package]\nname="excluded"\nversion="0.1.0"\n',
    );
    const member = cargoPackage(memberRoot, 'member', ['lib']);
    const excluded = cargoPackage(excludedRoot, 'excluded', ['bin']);
    const calls: string[] = [];
    const collected = await collectCargoMetadata(
      [
        'Cargo.toml',
        'crates/member/Cargo.toml',
        'examples/excluded/Cargo.toml',
      ],
      root,
      async (manifest) => {
        calls.push(manifest);
        return manifest === resolve(root, 'Cargo.toml')
          ? metadata(root, [member])
          : metadata(excludedRoot, [excluded]);
      },
    );
    expect(calls).toEqual([
      resolve(root, 'Cargo.toml'),
      resolve(excludedRoot, 'Cargo.toml'),
    ]);
    expect(collected.records).toHaveLength(2);
    expect(collected.diagnostics).toEqual([]);
  });

  it('keeps valid roots when another manifest is malformed or Cargo is missing', async () => {
    const root = await mkdtemp(resolve(tmpdir(), 'nx-cargo-errors-'));
    const goodRoot = resolve(root, 'good');
    const badRoot = resolve(root, 'bad');
    await Promise.all([
      mkdir(goodRoot, { recursive: true }),
      mkdir(badRoot, { recursive: true }),
    ]);
    await writeFile(
      resolve(goodRoot, 'Cargo.toml'),
      '[package]\nname="good"\nversion="0.1.0"\n',
    );
    await writeFile(resolve(badRoot, 'Cargo.toml'), 'not toml');
    const good = cargoPackage(goodRoot, 'good', ['lib']);
    const collected = await collectCargoMetadata(
      ['good/Cargo.toml', 'bad/Cargo.toml'],
      root,
      async (manifest) => {
        if (manifest.includes('/bad/')) {
          const error = new Error('spawn cargo ENOENT');
          (error as NodeJS.ErrnoException).code = 'ENOENT';
          throw error;
        }
        return metadata(goodRoot, [good]);
      },
    );
    expect(collected.records).toHaveLength(1);
    expect(collected.diagnostics).toEqual([
      expect.objectContaining({
        manifest: resolve(badRoot, 'Cargo.toml'),
        message: expect.stringContaining('spawn cargo ENOENT'),
      }),
    ]);
  });

  it("says on stderr which crates it can't list, for `megamono explain`", async () => {
    const root = await mkdtemp(resolve(tmpdir(), 'nx-cargo-stderr-'));
    await writeFile(resolve(root, 'Cargo.toml'), '[package]\nname = "x"\n');
    vi.stubEnv('PATH', root);
    const written = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    try {
      const infer = createNodes[1] as unknown as (
        files: readonly string[],
        options: object,
        context: { workspaceRoot: string },
      ) => Promise<[unknown, { projects: Record<string, unknown> }][]>;
      const results = await infer(
        ['Cargo.toml'],
        {},
        {
          workspaceRoot: root,
        },
      );
      expect(
        results.flatMap(([, { projects }]) => Object.keys(projects)),
      ).toEqual([]);
      expect(written.mock.calls).toEqual([
        [
          `@megamono/nx-cargo: cargo metadata failed for ${resolve(root, 'Cargo.toml')}: spawn cargo ENOENT\n`,
        ],
      ]);
    } finally {
      written.mockRestore();
      vi.unstubAllEnvs();
      vi.stubEnv('NX_DAEMON', 'false');
    }
  });
});
