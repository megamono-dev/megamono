import {
  access,
  mkdtemp,
  mkdir,
  readdir,
  readFile,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { execFileSync } from 'node:child_process';
import {
  cappedRangeFix,
  minimumNodeRange,
  runtimePolicyIssue,
} from '@megamono/cli/runtime-policy';
import { PACKAGE_MANAGERS } from './package-manager.js';
import {
  APP_IDS,
  assertCreationRuntime,
  compatibility,
  configurePublishablePackages,
  CREATION_STATE_FILE,
  CreateMegamonoError,
  createMegamono as createWithProbe,
  createPlan,
  executePlan,
  normalizeCreateOptions,
  preflightPlan,
  readRecovery,
  renderPlan,
  requiredMegamonoPackages,
  runCommand,
  type CommandRunner,
} from './create-megamono.js';

async function fixture(): Promise<string> {
  return mkdtemp(resolve(tmpdir(), 'create-megamono-'));
}

function options(cwd: string, overrides: Record<string, unknown> = {}) {
  return normalizeCreateOptions({
    name: 'Acme Tools',
    apps: ['web', 'api'],
    cwd,
    platform: 'darwin',
    packageManager: 'npm',
    ...overrides,
  });
}

async function writeYalcStore(
  root: string,
  packages: readonly string[],
): Promise<void> {
  for (const name of packages) {
    const version = compatibility.scaffoldPackages[name];
    const packageRoot = resolve(root, 'packages', ...name.split('/'), version);
    await mkdir(packageRoot, { recursive: true });
    await writeFile(
      resolve(packageRoot, 'package.json'),
      JSON.stringify({ name, version }),
    );
  }
}

describe('runCommand', () => {
  it('isolates npm exec launcher selection while preserving child configuration', async () => {
    const root = await fixture();
    const output = resolve(root, 'environment.json');
    vi.stubEnv('npm_config_package', 'create-megamono@0.1.0-next.2');
    vi.stubEnv('NPM_CONFIG_CALL', 'outer-launcher');
    vi.stubEnv('npm_config_registry', 'https://example.test/registry/');
    vi.stubEnv('MEGAMONO_ENV_PROBE', 'retained');
    try {
      await runCommand({
        command: process.execPath,
        args: [
          '-e',
          `require('node:fs').writeFileSync(process.argv[1], JSON.stringify({
            package: process.env.npm_config_package,
            call: process.env.NPM_CONFIG_CALL,
            registry: process.env.npm_config_registry,
            probe: process.env.MEGAMONO_ENV_PROBE,
          }))`,
          output,
        ],
        cwd: root,
      });
      expect(JSON.parse(await readFile(output, 'utf8'))).toEqual({
        registry: 'https://example.test/registry/',
        probe: 'retained',
      });
      expect(process.env.npm_config_package).toBe(
        'create-megamono@0.1.0-next.2',
      );
      expect(process.env.NPM_CONFIG_CALL).toBe('outer-launcher');
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe('normalizeCreateOptions', () => {
  it('plans packages-only generation before release discovery and verifies explicit project IDs', () => {
    const plan = createPlan(
      options('/workspace', {
        apps: undefined,
        packages: ['core', 'client'],
        packageScope: '@acme',
        packageAccess: 'public',
        verify: 'build',
      }),
    );
    expect(plan.options.apps).toEqual([]);
    expect(plan.options.packageScope).toBe('acme');
    const rendered = renderPlan(plan);
    expect(rendered).toContain('@nx/js:library');
    expect(rendered).toContain('--directory=packages/core');
    expect(rendered).toContain('--importPath=@acme/core');
    expect(rendered).toContain('--publishable=true');
    expect(rendered).toContain('--projects=acme-tools-core,acme-tools-client');
    expect(rendered).not.toContain('@megamono/plugin:app');
    const ids = plan.steps.map((step) => step.id);
    for (const name of plan.options.packages) {
      expect(
        plan.steps[ids.indexOf(`generate-package-${name}`) + 1],
      ).toMatchObject({
        id: `hydrate-package-${name}`,
        command: 'npm',
        args: ['install'],
      });
    }
    expect(ids.indexOf('configure-publishable-packages')).toBeLessThan(
      ids.indexOf('initialize-megamono'),
    );
  });

  it.each([
    { packages: ['../escape'] },
    { packages: ['core', 'core'] },
    { packages: ['theme'] },
    { packages: ['nest-home'] },
    { packages: ['api'] },
    { packages: ['core'], packageScope: '../acme' },
    { packages: ['core'], packageAccess: 'private' },
  ])('rejects invalid or conflicting package choices: %j', (input) => {
    expect(() => options('/workspace', input)).toThrow(CreateMegamonoError);
  });

  it('sets publication access without replacing generated package exports', async () => {
    const root = await fixture();
    const plan = createPlan(options(root, { apps: [], packages: ['core'] }));
    const packageRoot = resolve(plan.options.stagingDirectory, 'packages/core');
    await mkdir(packageRoot, { recursive: true });
    await writeFile(
      resolve(plan.options.stagingDirectory, 'package.json'),
      JSON.stringify({
        private: true,
        nx: { targets: { 'local-registry': {} } },
      }),
    );
    await writeFile(
      resolve(plan.options.stagingDirectory, 'nx.json'),
      JSON.stringify({
        release: {
          version: { preVersionCommand: 'pnpm dlx nx run-many -t build' },
        },
      }),
    );
    const manifest = {
      name: '@acme-tools/core',
      exports: { '.': './dist/index.js' },
      files: ['dist'],
      publishConfig: { provenance: true },
    };
    await writeFile(
      resolve(packageRoot, 'package.json'),
      JSON.stringify(manifest),
    );
    await configurePublishablePackages(plan);
    const nx = JSON.parse(
      await readFile(resolve(plan.options.stagingDirectory, 'nx.json'), 'utf8'),
    );
    expect(nx.release.projects).toEqual(['acme-tools-core']);
    expect(nx.release.version.preVersionCommand).toBe(
      'npm exec nx -- run-many -t build --projects=acme-tools-core',
    );
    expect(
      JSON.parse(await readFile(resolve(packageRoot, 'package.json'), 'utf8')),
    ).toEqual({
      ...manifest,
      publishConfig: { provenance: true, access: 'restricted' },
    });
  });

  it('extends app-scoped lint inference to generated packages', async () => {
    const root = await fixture();
    const plan = createPlan(
      options(root, { apps: ['site'], packages: ['core'] }),
    );
    const packageRoot = resolve(plan.options.stagingDirectory, 'packages/core');
    await mkdir(packageRoot, { recursive: true });
    await writeFile(
      resolve(plan.options.stagingDirectory, 'package.json'),
      '{}',
    );
    const scoped = {
      plugin: '@nx/eslint/plugin',
      options: { targetName: 'lint' },
      include: ['apps/site/**/*'],
    };
    await writeFile(
      resolve(plan.options.stagingDirectory, 'nx.json'),
      JSON.stringify({ plugins: [scoped] }),
    );
    await writeFile(
      resolve(packageRoot, 'package.json'),
      JSON.stringify({ name: '@acme-tools/core' }),
    );
    await configurePublishablePackages(plan);
    const nx = JSON.parse(
      await readFile(resolve(plan.options.stagingDirectory, 'nx.json'), 'utf8'),
    );
    expect(nx.plugins).toEqual([
      scoped,
      { ...scoped, include: ['packages/core/**/*'] },
    ]);
  });
  it('normalizes the scope and applies stable defaults', () => {
    const normalized = options('/workspace');
    expect(normalized).toMatchObject({
      scope: 'acme-tools',
      apps: ['api', 'web'],
      appInstances: [
        { type: 'api', name: 'api', directory: 'apps/api' },
        { type: 'web', name: 'web', directory: 'apps/web' },
      ],
      services: [],
      databaseAdapter: 'none',
      styling: 'chakra',
      serviceRunner: 'none',
      install: true,
      verify: 'config',
      localPackages: 'registry',
      packageManager: 'npm',
    });
    expect(normalized.destination).toBe('/workspace/acme-tools');
    expect(normalized.stagingDirectory).toBe(
      '/workspace/megamono-acme-tools-staging',
    );
  });

  it('normalizes multiple named instances without collapsing their types', () => {
    const normalized = options('/workspace', {
      apps: [
        'site:marketing',
        'extension:extension-grids',
        'extension:extension-guides',
        'api',
        'web:admin',
        'web',
      ],
    });

    expect(normalized.apps).toEqual(['api', 'extension', 'site', 'web']);
    expect(normalized.appInstances).toEqual([
      { type: 'api', name: 'api', directory: 'apps/api' },
      {
        type: 'extension',
        name: 'extension-grids',
        directory: 'apps/extension-grids',
      },
      {
        type: 'extension',
        name: 'extension-guides',
        directory: 'apps/extension-guides',
      },
      { type: 'site', name: 'marketing', directory: 'apps/marketing' },
      { type: 'web', name: 'web', directory: 'apps/web' },
      { type: 'web', name: 'admin', directory: 'apps/admin' },
    ]);
  });

  it('defaults new workspaces to npm', () => {
    expect(
      normalizeCreateOptions({
        name: 'Acme Tools',
        apps: ['web'],
        cwd: '/workspace',
        platform: 'darwin',
      }).packageManager,
    ).toBe('npm');
  });

  it.each([
    [{ apps: undefined }, 4, 'Select applications'],
    [{ name: undefined }, 4, 'workspace name'],
    [{ apps: ['unknown'] }, 2, 'Unknown app'],
    [{ apps: ['extensions:guides'] }, 2, 'extension:guides'],
    [{ apps: ['web', 'site:web'] }, 2, 'unique name'],
    [{ apps: ['web:Admin Portal'] }, 2, 'normalized slug'],
    [{ integrations: ['sentry'] }, 3, 'fixture gate'],
    [{ apps: ['apple'], platform: 'linux' }, 3, 'requires macOS'],
    [{ localPackages: 'unknown' }, 2, 'local package source'],
    [{ packageManager: 'bower' }, 2, 'package manager'],
    [{ databaseAdapter: 'typeorm' }, 2, 'database adapter'],
    [
      { databaseAdapter: 'prisma', databaseName: 'Main Database' },
      2,
      'database name',
    ],
    [{ platform: 'win32' }, 3, 'supports macOS and Linux'],
  ])('returns a stable diagnostic for %j', (overrides, exitCode, message) => {
    expect(() => options('/workspace', overrides)).toThrowError(
      expect.objectContaining({
        exitCode,
        message: expect.stringContaining(message),
      }),
    );
  });
});

describe('createPlan', () => {
  it('creates an explicitly app-free workspace without app dependencies or empty build selectors', () => {
    const plan = createPlan(
      options('/workspace', { apps: [], verify: 'build' }),
    );
    expect(plan.options.appInstances).toEqual([]);
    expect(plan.options.databaseAdapter).toBe('none');
    expect(plan.steps.some((step) => step.id === 'initialize-megamono')).toBe(
      true,
    );
    expect(plan.steps.some((step) => step.id === 'check-structure')).toBe(true);
    expect(
      plan.steps.some((step) => step.id === 'verify-generated-projects'),
    ).toBe(false);
    expect(renderPlan(plan)).not.toContain('@megamono/plugin:app');
    expect(renderPlan(plan)).not.toContain('@nx/next');
    expect(renderPlan(plan)).not.toContain('@nx/nest');
  });
  it('generates and verifies every named app instance independently', () => {
    const rendered = renderPlan(
      createPlan(
        options('/workspace', {
          apps: [
            'extension:extension-grids',
            'extension:extension-guides',
            'site:marketing',
            'web',
            'web:admin',
          ],
          verify: 'build',
        }),
      ),
    );

    expect(rendered).toContain('--type=extension" "--name=extension-grids');
    expect(rendered).toContain('--type=extension" "--name=extension-guides');
    expect(rendered).toContain('--type=site" "--name=marketing');
    expect(rendered).toContain('--type=web" "--name=admin');
    expect(rendered).toContain('--type=web" "--name=web');
    expect(rendered).toContain(
      '--ports={\\"marketing\\":43017,\\"web\\":43018,\\"admin\\":43021}',
    );
    expect(rendered).toContain(
      '--projects=acme-tools-extension-grids,acme-tools-extension-guides,acme-tools-marketing,acme-tools-web,acme-tools-admin',
    );
    expect(rendered).toContain('acme-tools-marketing-e2e:e2e');
    expect(rendered).toContain('acme-tools-admin-e2e:e2e');
  });

  it.each([
    ['prisma', 'npm'],
    ['drizzle', 'npm'],
    ['prisma', 'pnpm'],
    ['drizzle', 'pnpm'],
  ])(
    'bootstraps the canonical %s database generator with %s in Git-free staging',
    (databaseAdapter, packageManager) => {
      const plan = createPlan(
        options('/workspace', {
          databaseAdapter,
          packageManager,
          databaseName: 'events',
          verify: 'config',
        }),
      );
      const ids = plan.steps.map((step) => step.id);
      expect(ids.indexOf('generate-database-events')).toBe(
        ids.indexOf('initialize-megamono') + 1,
      );
      expect(plan.steps).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            id: 'generate-database-events',
            command: packageManager,
            cwd: 'staging',
            args: expect.arrayContaining([
              '@megamono/plugin:database',
              '--name=events',
              `--adapter=${databaseAdapter}`,
              `--project=acme-tools-${databaseAdapter}-events`,
              '--scope=acme-tools',
              '--bootstrap',
            ]),
          }),
          expect.objectContaining({
            id: 'validate-database-events',
            args: expect.arrayContaining([
              'run',
              `acme-tools-${databaseAdapter}-events:validate`,
            ]),
          }),
        ]),
      );
    },
  );

  it('uses a temporary hydrated bootstrap and dehydrates before commit when install is false', () => {
    const plan = createPlan(
      options('/workspace', { install: false, verify: 'none' }),
    );
    const ids = plan.steps.map((step) => step.id);
    const createWorkspace = plan.steps.find(
      (step) => step.kind === 'command' && step.id === 'create-nx-workspace',
    );

    expect(createWorkspace).toEqual(
      expect.objectContaining({
        args: expect.arrayContaining(['--skipInstall=false']),
      }),
    );
    expect(ids).toContain('install-plugins');
    expect(ids.indexOf('dehydrate-workspace')).toBe(
      ids.indexOf('commit-workspace') - 1,
    );
    expect(renderPlan(plan)).toContain(
      'remove bootstrap node_modules for an install-free destination',
    );
  });

  it('projects every supported service through tested Springbar pins', () => {
    const plan = createPlan(
      options('/workspace', {
        services: ['postgres', 'redis', 'clickhouse', 'typesense'],
        serviceRunner: 'springbar',
        verify: 'none',
      }),
    );
    const initialize = plan.steps.find(
      (step) => step.kind === 'command' && step.id === 'initialize-megamono',
    );

    expect(initialize).toEqual(
      expect.objectContaining({
        args: expect.arrayContaining([
          '--serviceRunner=springbar',
          '--serviceRequirements={"clickhouse":"25.8","postgres":"17","redis":"8","typesense":"30.2"}',
        ]),
      }),
    );
  });

  it('uses pnpm for workspace creation, installs, generators, and checks', () => {
    const plan = createPlan(
      options('/workspace', {
        apps: ['desktop', 'web'],
        packageManager: 'pnpm',
        verify: 'build',
      }),
    );
    const commands = plan.steps.filter(
      (
        step,
      ): step is Extract<(typeof plan.steps)[number], { kind: 'command' }> =>
        step.kind === 'command',
    );

    expect(commands).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: 'create-nx-workspace',
          command: 'pnpm',
          args: expect.arrayContaining([
            'dlx',
            'create-nx-workspace@23.3.1',
            '--packageManager=pnpm',
          ]),
        }),
        expect.objectContaining({
          id: 'install-plugins',
          command: 'pnpm',
          args: expect.arrayContaining([
            'add',
            '--save-dev',
            '--save-exact',
            '@nx/eslint@23.3.1',
            '@nx/next@23.3.1',
            '@nx/playwright@23.3.1',
          ]),
        }),
        expect.objectContaining({
          id: 'generate-desktop',
          command: 'pnpm',
          args: expect.arrayContaining([
            'exec',
            'nx',
            'generate',
            '@megamono/plugin:app',
            '--type=desktop',
          ]),
        }),
        expect.objectContaining({
          id: 'generate-web',
          command: 'pnpm',
          args: expect.arrayContaining([
            'exec',
            'nx',
            'generate',
            '@megamono/plugin:app',
            '--type=web',
            '--port=43018',
          ]),
        }),
        expect.objectContaining({
          id: 'verify-generated-projects',
          command: 'pnpm',
        }),
        expect.objectContaining({
          id: 'verify-acme-tools-web-e2e',
          command: 'pnpm',
          args: expect.arrayContaining(['run', 'acme-tools-web-e2e:e2e']),
        }),
      ]),
    );
    expect(renderPlan(plan)).not.toContain('npm exec');
  });

  it.each([
    ['yarn', 'yarn', 'dlx', 'create-nx-workspace@23.3.1', 'add', ['nx']],
    ['bun', 'bun', 'x', 'create-nx-workspace@23.3.1', 'add', ['x', 'nx']],
  ] as const)(
    'uses %s consistently across bootstrap, install, and Nx delegation',
    (manager, command, scaffoldVerb, scaffoldPackage, addVerb, nxParts) => {
      const plan = createPlan(
        options('/workspace', {
          apps: ['web'],
          packageManager: manager,
          verify: 'config',
        }),
      );
      const commands = plan.steps.filter(
        (
          step,
        ): step is Extract<(typeof plan.steps)[number], { kind: 'command' }> =>
          step.kind === 'command',
      );
      expect(
        commands.find(({ id }) => id === 'create-nx-workspace'),
      ).toMatchObject({
        command,
        args: expect.arrayContaining([
          scaffoldVerb,
          scaffoldPackage,
          `--packageManager=${manager}`,
        ]),
      });
      expect(commands.find(({ id }) => id === 'install-plugins')).toMatchObject(
        {
          command,
          args: expect.arrayContaining([addVerb, '--dev']),
        },
      );
      expect(commands.find(({ id }) => id === 'generate-web')).toMatchObject({
        command,
        args: expect.arrayContaining([...nxParts, '@megamono/plugin:app']),
      });
    },
  );

  it('uses exact package versions and a deterministic ordered plan', () => {
    const plan = createPlan(
      options('/workspace', { apps: ['site', 'web'], verify: 'build' }),
    );
    const rendered = renderPlan(plan);
    expect(plan.steps.map((step) => step.id)).toEqual([
      'create-nx-workspace',
      'configure-package-manager',
      'install-plugins',
      'validate-bootstrap-toolchain',
      'generate-site',
      'generate-web',
      'initialize-megamono',
      'configure-workspace-identity',
      'update-agents-map',
      'sync-workspace',
      'format',
      'validate-docs',
      'check-structure',
      'build-project-graph',
      'verify-generated-projects',
      'verify-acme-tools-site-e2e',
      'verify-acme-tools-web-e2e',
      'commit-workspace',
    ]);
    expect(rendered).toContain('create-nx-workspace@23.3.1');
    expect(rendered).toContain(
      `@megamono/plugin@${compatibility.scaffoldPackages['@megamono/plugin']}`,
    );
    expect(rendered).toContain('@nx/next@23.3.1');
    expect(rendered).toContain('@nx/eslint@23.3.1');
    expect(rendered).toContain('@nx/playwright@23.3.1');
    expect(rendered).toContain('@playwright/test@1.64.1');
    expect(rendered).toContain('@megamono/plugin:app');
    expect(rendered).toContain('--type=site');
    expect(rendered).toContain('--type=web');
    expect(rendered).toContain('--styling=chakra');
    expect(rendered).toContain('--requestedApps=site,web');
    expect(rendered).toContain('--port=43017');
    expect(rendered).toContain('--port=43018');
    expect(rendered).toContain(
      '--only=docs,agents,ci,release,lint,skills,health,inference',
    );
    expect(rendered).toContain('--yes');
    expect(rendered).toContain('--bootstrap');
    expect(rendered).toContain('--platforms=web');
    expect(rendered).toContain('--serviceRunner=none');
    expect(rendered).toContain('--serviceRequirements={}');
    expect(rendered).toContain('"nx" "--" "sync"');
    expect(rendered).toContain('"format:write" "--all"');
    expect(rendered).not.toContain('@latest');
  });

  it('delegates Nest composition and e2e setup to the shared app preset', () => {
    const rendered = renderPlan(
      createPlan(options('/workspace', { apps: ['api'], verify: 'build' })),
    );

    expect(rendered).toContain('@nx/eslint@23.3.1');
    expect(rendered).toContain('@nx/jest@23.3.1');
    expect(rendered).toContain('@swc/jest@0.2.39');
    expect(rendered).toContain('@types/jest@30.0.0');
    expect(rendered).toContain('jest@30.5.2');
    expect(rendered).toContain('jest-environment-node@30.5.2');
    expect(rendered).toContain('jest-util@30.5.1');
    expect(rendered).toContain('ts-jest@29.4.15');
    expect(rendered).toContain('@megamono/plugin:app');
    expect(rendered).toContain('--type=api');
    expect(rendered).toContain('--name=api');
    expect(rendered).toContain('--scope=acme-tools');
    expect(rendered).toContain('--port=43016');
    expect(rendered).toContain('ts-node@10.9.2');
    expect(rendered).toContain('acme-tools-api-e2e:e2e');
  });

  it('ships the same compatibility registry as the workspace plugin', async () => {
    const bundled = JSON.parse(
      await readFile(
        new URL('../../compatibility.json', import.meta.url),
        'utf8',
      ),
    );
    const canonical = JSON.parse(
      await readFile(
        new URL('../../../plugin/compatibility.json', import.meta.url),
        'utf8',
      ),
    );
    expect(bundled).toEqual(canonical);
  });

  it('delegates the Tauri scaffold to the shared app preset', () => {
    const plan = createPlan(
      options('/workspace', { apps: ['desktop'], verify: 'none' }),
    );
    expect(plan.steps.map((step) => step.id)).toEqual([
      'create-nx-workspace',
      'configure-package-manager',
      'install-plugins',
      'validate-bootstrap-toolchain',
      'generate-desktop',
      'initialize-megamono',
      'configure-workspace-identity',
      'update-agents-map',
      'commit-workspace',
    ]);
    const rendered = renderPlan(plan);
    expect(rendered).toContain(
      `@megamono/nx-cargo@${compatibility.scaffoldPackages['@megamono/nx-cargo']}`,
    );
    expect(rendered).toContain('@megamono/plugin:app');
    expect(rendered).toContain('--type=desktop');
    expect(rendered).toContain('--defaultScope=acme-tools');
    expect(rendered).toContain('--defaultPlatform=rust');
    expect(rendered).not.toContain('create-tauri-app');
  });

  it('plans a build-ready Apple scaffold on macOS', () => {
    const plan = createPlan(
      options('/workspace', { apps: ['apple'], verify: 'build' }),
    );
    expect(plan.steps.map((step) => step.id)).toEqual([
      'create-nx-workspace',
      'configure-package-manager',
      'install-plugins',
      'validate-bootstrap-toolchain',
      'generate-apple',
      'initialize-megamono',
      'configure-workspace-identity',
      'update-agents-map',
      'sync-workspace',
      'format',
      'validate-docs',
      'check-structure',
      'build-project-graph',
      'verify-generated-projects',
      'commit-workspace',
    ]);
    const rendered = renderPlan(plan);
    expect(rendered).toContain(
      `@megamono/nx-apple@${compatibility.scaffoldPackages['@megamono/nx-apple']}`,
    );
    expect(rendered).toContain('@megamono/plugin:app');
    expect(rendered).toContain('--type=apple');
    expect(rendered).toContain('--workspaceName=Acme Tools');
    expect(rendered).toContain('--scope=acme-tools');
    expect(rendered).toContain('--projects=acme-tools-apple');
  });

  it.each(['darwin', 'linux'] as const)(
    'plans native Android applications on %s without Expo or Apple dependencies',
    (platform) => {
      const plan = createPlan(
        options('/workspace', { apps: ['android'], platform, verify: 'build' }),
      );
      const rendered = renderPlan(plan);
      expect(rendered).toContain('--type=android');
      expect(rendered).toContain('--name=android');
      expect(rendered).toContain('--platforms=android');
      expect(rendered).toContain('--projects=acme-tools-android');
      expect(rendered).not.toContain('@nx/expo');
      expect(rendered).not.toContain('@megamono/nx-apple');
    },
  );

  it('plans multiple named Android apps independently', () => {
    const plan = createPlan(
      options('/workspace', {
        apps: ['android:reader', 'android:admin'],
        verify: 'none',
      }),
    );
    const rendered = renderPlan(plan);
    expect(rendered).toContain('--name=reader');
    expect(rendered).toContain('--name=admin');
  });

  it('pins the peers of a hoisted Vitest compiler only for npm extensions', () => {
    const bootstrap = (apps: string[], packageManager = 'npm') => {
      const step = createPlan(
        options('/workspace', { apps, packageManager }),
      ).steps.find(({ id }) => id === 'install-plugins');
      if (step?.kind !== 'command') throw new Error('Missing plugin install');
      return step.args;
    };
    const peers = ['esbuild@0.28.2', 'yaml@2.9.1'];
    for (const apps of [
      ['extension'],
      ['api', 'site', 'extension:browser', 'extension:tools'],
    ]) {
      const install = bootstrap(apps);
      expect(install).toEqual(
        expect.arrayContaining(['--save-dev', '--save-exact']),
      );
      for (const peer of peers) {
        expect(install.filter((arg) => arg === peer)).toEqual([peer]);
      }
    }
    for (const install of [
      bootstrap(['site', 'api']),
      ...['pnpm', 'yarn', 'bun'].map((manager) =>
        bootstrap(['extension'], manager),
      ),
    ]) {
      expect(install.some((arg) => /^(esbuild|yaml)@/.test(arg))).toBe(false);
    }
  });

  it('plans the pinned nx-cloudflare Worker generator', () => {
    const plan = createPlan(
      options('/workspace', { apps: ['worker'], verify: 'build' }),
    );
    expect(plan.steps.map((step) => step.id)).toEqual([
      'create-nx-workspace',
      'configure-package-manager',
      'install-plugins',
      'validate-bootstrap-toolchain',
      'generate-worker',
      'initialize-megamono',
      'configure-workspace-identity',
      'update-agents-map',
      'sync-workspace',
      'format',
      'validate-docs',
      'check-structure',
      'build-project-graph',
      'verify-generated-projects',
      'commit-workspace',
    ]);
    const rendered = renderPlan(plan);
    expect(rendered).toContain(
      `@megamono/nx-cloudflare@${compatibility.scaffoldPackages['@megamono/nx-cloudflare']}`,
    );
    expect(rendered).toContain('wrangler@4.153.0');
    expect(rendered).toContain('@megamono/plugin:app');
    expect(rendered).toContain('--type=worker');
    expect(rendered).toContain('--scope=acme-tools');
    expect(rendered).not.toContain('@nx/vitest');
  });

  it('assigns every Worker a distinct recorded port', () => {
    const plan = createPlan(
      options('/workspace', {
        apps: ['worker', 'worker:events'],
        verify: 'none',
      }),
    );
    const rendered = renderPlan(plan);
    expect(rendered).toContain('--port=8787');
    expect(rendered).toContain('--port=8790');
    expect(rendered).toContain('--ports={\\"worker\\":8787,\\"events\\":8790}');
  });

  it('deduplicates native peers once after generating a new pnpm workspace', () => {
    const input = {
      packageManager: 'pnpm',
      apps: ['mobile', 'web', 'mobile:reader'],
    };
    const plan = createPlan(options('/workspace', input));
    const ids = plan.steps.map(({ id }) => id);
    const index = ids.indexOf('dedupe-mobile-peers');
    expect(plan.steps[index]).toEqual({
      kind: 'command',
      id: 'dedupe-mobile-peers',
      command: 'pnpm',
      args: ['dedupe'],
      cwd: 'staging',
    });
    expect(ids.lastIndexOf('dedupe-mobile-peers')).toBe(index);
    expect(ids).toContain('generate-web');
    expect(ids).toContain('initialize-megamono');
    expect(index).toBeGreaterThan(ids.indexOf('generate-web'));
    expect(index).toBeGreaterThan(ids.indexOf('initialize-megamono'));
    expect(index).toBeLessThan(ids.indexOf('check-structure'));
    const preview = createPlan(
      options('/workspace', { ...input, dryRun: true }),
    );
    expect(preview.steps).toEqual(plan.steps);
    expect(renderPlan(preview)).toContain('[staging] "pnpm" "dedupe"');
  });

  it.each([
    ['pnpm', 'web'],
    ['npm', 'mobile'],
    ['yarn', 'mobile'],
    ['bun', 'mobile'],
  ])('does not change peer resolution for %s and %s', (packageManager, app) => {
    const plan = createPlan(
      options('/workspace', { packageManager, apps: [app] }),
    );
    expect(plan.steps.map(({ id }) => id)).not.toContain('dedupe-mobile-peers');
  });

  it('initializes governance once before composing each shared app preset', () => {
    const plan = createPlan(
      options('/workspace', {
        apps: ['worker', 'mobile', 'desktop'],
        verify: 'none',
      }),
    );
    expect(plan.steps.map((step) => step.id)).toEqual([
      'create-nx-workspace',
      'configure-package-manager',
      'install-plugins',
      'validate-bootstrap-toolchain',
      'generate-desktop',
      'generate-mobile',
      'generate-worker',
      'initialize-megamono',
      'configure-workspace-identity',
      'update-agents-map',
      'commit-workspace',
    ]);
    expect(renderPlan(plan)).toContain('--platforms=mobile,rust,worker');
  });

  it('keeps the dry-run and execution plan identical', () => {
    const execute = createPlan(options('/workspace'));
    const dryRun = createPlan(options('/workspace', { dryRun: true }));
    expect(dryRun.steps).toEqual(execute.steps);
  });

  it('installs only Megamono packages from exact yalc store versions', () => {
    const plan = createPlan(
      options('/workspace', {
        apps: ['desktop', 'worker'],
        localPackages: 'yalc',
        verify: 'none',
      }),
    );
    expect(requiredMegamonoPackages(plan.options)).toEqual([
      '@megamono/nx-cargo',
      '@megamono/nx-cloudflare',
      '@megamono/plugin',
    ]);
    expect(plan.steps.slice(0, 5).map((step) => step.id)).toEqual([
      'create-nx-workspace',
      'configure-package-manager',
      'install-plugins',
      'install-local-packages',
      'hydrate-local-packages',
    ]);
    const registryInstall = plan.steps[2];
    const yalcInstall = plan.steps[3];
    expect(registryInstall).toMatchObject({
      kind: 'command',
      command: 'npm',
      args: expect.arrayContaining([
        'install',
        '--save-dev',
        '--save-exact',
        'typescript@6.0.3',
        'wrangler@4.153.0',
      ]),
    });
    expect(registryInstall).not.toEqual(
      expect.objectContaining({
        args: expect.arrayContaining([
          `@megamono/plugin@${compatibility.scaffoldPackages['@megamono/plugin']}`,
        ]),
      }),
    );
    expect(yalcInstall).toEqual({
      kind: 'command',
      id: 'install-local-packages',
      command: 'yalc',
      args: [
        'add',
        `@megamono/nx-cargo@${compatibility.scaffoldPackages['@megamono/nx-cargo']}`,
        `@megamono/nx-cloudflare@${compatibility.scaffoldPackages['@megamono/nx-cloudflare']}`,
        `@megamono/plugin@${compatibility.scaffoldPackages['@megamono/plugin']}`,
        '--dev',
        '--no-pure',
      ],
      cwd: 'staging',
    });
    expect(renderPlan(plan)).toContain(
      `"@megamono/plugin@${compatibility.scaffoldPackages['@megamono/plugin']}" "--dev" "--no-pure"`,
    );
  });

  it('places the optional Springbar MCP handoff after the atomic commit', () => {
    const plan = createPlan(
      options('/workspace', { serviceRunner: 'springbar', verify: 'none' }),
    );
    expect(plan.steps.slice(-2).map((step) => step.id)).toEqual([
      'commit-workspace',
      'configure-springbar',
    ]);
    expect(renderPlan(plan)).toContain(
      'Springbar MCP inspect_candidates -> setup_workspace',
    );
  });
});

// The unit tests don't depend on the npm installed here.
const createMegamono: typeof createWithProbe = (
  input,
  runner,
  springbar,
  yalcStore,
  versionProbe = async () => undefined,
) => createWithProbe(input, runner, springbar, yalcStore, versionProbe);

describe('creation runtime', () => {
  it.each(['v18.17.1', 'v20.20.2'])('stops on Node %s', (node) => {
    expect(() => assertCreationRuntime({ node })).toThrow(
      `Use Node ${compatibility.runtimePolicy.node.recommended}.`,
    );
  });

  it.each([
    ['v24.22.0', 'warning'],
    ['v27.0.0', 'information'],
  ])('continues on Node %s with a %s', (node, severity) => {
    expect(assertCreationRuntime({ node })).toEqual([
      expect.objectContaining({ severity }),
    ]);
  });

  it.each([
    // A newer patch, the npm that Node 22 bundles, and a newer major.
    ['npm', '11.21.3', undefined],
    ['npm', '10.9.9', undefined],
    ['npm', '12.2.3', '12.2.3'],
    ['bun', undefined, undefined],
  ])('creates with %s %s', async (packageManager, version, recorded) => {
    const cwd = await fixture();
    const plan = await createMegamono(
      { name: 'Acme Tools', apps: [], cwd, packageManager, verify: 'none' },
      async ({ cwd: commandCwd }) => {
        const staging = resolve(commandCwd, 'megamono-acme-tools-staging');
        if (commandCwd !== cwd) return;
        await mkdir(staging);
        await writeFile(resolve(staging, 'package.json'), '{}');
      },
      undefined,
      undefined,
      async () => version,
    );
    const manifest = JSON.parse(
      await readFile(resolve(plan.options.destination, 'package.json'), 'utf8'),
    );
    const manager = plan.options.packageManager;
    expect(manifest.packageManager).toBe(
      `${manager}@${recorded ?? compatibility.packageManagers[manager]}`,
    );
    expect(plan.runtimeNotes ?? []).toHaveLength(recorded ? 1 : 0);
  });

  it('refuses an npm older than the minimum before writing anything', async () => {
    const cwd = await fixture();
    const runner = vi.fn();
    await expect(
      createMegamono(
        { name: 'Acme Tools', apps: [], cwd, packageManager: 'npm' },
        runner,
        undefined,
        undefined,
        async () => '8.19.4',
      ),
    ).rejects.toMatchObject({ exitCode: 3 });
    expect(runner).not.toHaveBeenCalled();
  });

  it('refuses Yarn 1 before writing anything, and says which Yarn to use', async () => {
    const cwd = await fixture();
    const runner = vi.fn();
    const probe = vi.fn(async () => '1.22.22');
    await expect(
      createMegamono(
        { name: 'Acme Tools', apps: [], cwd, packageManager: 'yarn' },
        runner,
        undefined,
        undefined,
        probe,
      ),
    ).rejects.toMatchObject({
      exitCode: 3,
      message: expect.stringContaining(
        `corepack install --global yarn@${compatibility.packageManagers.yarn}`,
      ),
    });
    // The version can depend on the folder that the commands run in.
    expect(probe).toHaveBeenCalledWith('yarn', cwd);
    expect(runner).not.toHaveBeenCalled();
    expect(await readdir(cwd)).toEqual([]);
  });

  it.each(PACKAGE_MANAGERS)('never installs globally with %s', (manager) => {
    const base = { packageManager: manager, verify: 'build' as const };
    const plans = [
      { ...base, apps: [...APP_IDS], services: ['postgres'] },
      { ...base, apps: undefined, packages: ['core'], packageScope: '@acme' },
      { ...base, apps: ['web'], localPackages: 'yalc' as const },
    ].map((input) => createPlan(options('/workspace', input)));
    for (const { steps } of plans)
      for (const step of steps) {
        if (step.kind !== 'command') continue;
        const line = [step.command, ...step.args].join(' ');
        // `yarn create` is `yarn global add` in Yarn 1.
        expect(line).not.toMatch(/^yarn (?:global|create)\b/);
        expect(line).not.toMatch(/ (?:-g|--global|--location[= ]global)\b/);
      }
  });

  it('writes engines with a minimum only, and a pin its own policy accepts', () => {
    const range = minimumNodeRange(compatibility.runtimePolicy);
    expect(cappedRangeFix(range)).toBeUndefined();
    expect(
      runtimePolicyIssue(
        {
          today: compatibility.runtimePolicy.node.dataAsOf,
          declarations: {
            range,
            pins: [
              {
                path: '.nvmrc',
                value: compatibility.runtimePolicy.node.recommended,
              },
            ],
          },
        },
        compatibility.runtimePolicy,
      ),
    ).toEqual([]);
  });
});

describe('executePlan', () => {
  it('retains org/source when org is the explicitly selected workspace scope', async () => {
    const cwd = await fixture();
    const plan = createPlan(
      options(cwd, { name: 'Org', apps: [], verify: 'none' }),
    );
    let initialized = false;
    await executePlan(plan, async () => {
      if (initialized) return;
      initialized = true;
      await mkdir(plan.options.stagingDirectory);
      await writeFile(
        resolve(plan.options.stagingDirectory, 'package.json'),
        JSON.stringify({
          name: '@org/source',
          exports: { '.': { '@org/source': './src/index.ts' } },
        }),
      );
    });
    const manifest = JSON.parse(
      await readFile(resolve(plan.options.destination, 'package.json'), 'utf8'),
    );
    expect(manifest.name).toBe('@org/source');
    expect(manifest.exports['.']).toEqual({ '@org/source': './src/index.ts' });
  });

  it('pins the bootstrap toolchain and normalizes only generated identity fields', async () => {
    const cwd = await fixture();
    const plan = createPlan(options(cwd, { apps: [], verify: 'none' }));
    let initialized = false;
    const runner: CommandRunner = async ({
      command,
      args,
      cwd: commandCwd,
    }) => {
      if (!initialized) {
        initialized = true;
        await mkdir(resolve(plan.options.stagingDirectory, 'node_modules/nx'), {
          recursive: true,
        });
        await mkdir(
          resolve(plan.options.stagingDirectory, 'node_modules/@nx/js'),
          { recursive: true },
        );
        await writeFile(
          resolve(plan.options.stagingDirectory, 'package.json'),
          JSON.stringify({
            name: '@org/source',
            description: 'Keep @org/source in ordinary text',
            engines: { npm: '>=11' },
            devDependencies: { nx: '24.0.0', '@nx/js': '24.0.0' },
            exports: {
              '.': {
                '@org/source': './src/index.ts',
                default: './dist/index.js',
              },
            },
          }),
        );
        await writeFile(
          resolve(plan.options.stagingDirectory, 'tsconfig.base.json'),
          '{\n // Preserve generated JSONC comments\n "compilerOptions": {"customConditions": [/* keep "@org/source" and ] */ "@org/source", "development"], "paths": {"@org/source": ["keep.ts"]}}\n}\n',
        );
        const workflows = resolve(
          plan.options.stagingDirectory,
          '.github/workflows',
        );
        await mkdir(workflows, { recursive: true });
        await writeFile(resolve(workflows, 'ci.yml'), 'name: Nx starter CI\n');
        await writeFile(
          resolve(plan.options.stagingDirectory, 'CLAUDE.md'),
          'Nx starter agent instructions\n',
        );
        await writeFile(
          resolve(workflows, 'custom.yml'),
          'name: Keep this workflow\n',
        );
        await writeFile(
          resolve(
            plan.options.stagingDirectory,
            'node_modules/nx/package.json',
          ),
          JSON.stringify({ version: compatibility.scaffoldPackages.nx }),
        );
        await writeFile(
          resolve(
            plan.options.stagingDirectory,
            'node_modules/@nx/js/package.json',
          ),
          JSON.stringify({ version: compatibility.scaffoldPackages.nx }),
        );
      } else if (command === 'node') {
        const manifest = JSON.parse(
          await readFile(resolve(commandCwd, 'package.json'), 'utf8'),
        );
        expect(manifest.devDependencies).toEqual({
          nx: '23.3.1',
          '@nx/js': '23.3.1',
        });
        execFileSync(command, [...args], { cwd: commandCwd });
      } else if (args.includes('@megamono/plugin:workspace-init')) {
        await expect(
          readFile(resolve(commandCwd, 'CLAUDE.md'), 'utf8'),
        ).rejects.toMatchObject({ code: 'ENOENT' });
        await expect(
          readFile(resolve(commandCwd, '.github/workflows/ci.yml'), 'utf8'),
        ).rejects.toMatchObject({ code: 'ENOENT' });
        expect(
          await readFile(
            resolve(commandCwd, '.github/workflows/custom.yml'),
            'utf8',
          ),
        ).toBe('name: Keep this workflow\n');
        await mkdir(resolve(commandCwd, 'libs/later'), { recursive: true });
        await writeFile(
          resolve(commandCwd, 'libs/later/package.json'),
          JSON.stringify({
            name: '@acme/later',
            exports: {
              '.': {
                '@org/source': './src/index.ts',
                default: './dist/index.js',
              },
            },
          }),
        );
      }
    };
    await executePlan(plan, runner);
    const manifest = JSON.parse(
      await readFile(resolve(plan.options.destination, 'package.json'), 'utf8'),
    );
    expect(manifest).toMatchObject({
      name: '@acme-tools/source',
      description: 'Keep @org/source in ordinary text',
      engines: { npm: '>=11', node: '>=22' },
      exports: {
        '.': {
          '@acme-tools/source': './src/index.ts',
          default: './dist/index.js',
        },
      },
    });
    expect(
      await readFile(resolve(plan.options.destination, '.nvmrc'), 'utf8'),
    ).toBe(`${compatibility.runtimePolicy.node.recommended}\n`);
    const config = await readFile(
      resolve(plan.options.destination, 'tsconfig.base.json'),
      'utf8',
    );
    expect(config).toContain('// Preserve generated JSONC comments');
    expect(config).toContain(
      '"customConditions": [/* keep "@org/source" and ] */ "@acme-tools/source", "development"]',
    );
    expect(config).toContain('"paths": {"@org/source": ["keep.ts"]}');
    const generated = JSON.parse(
      await readFile(
        resolve(plan.options.destination, 'libs/later/package.json'),
        'utf8',
      ),
    );
    expect(generated.exports['.']).toEqual({
      '@acme-tools/source': './src/index.ts',
      default: './dist/index.js',
    });
  });

  it('fails before any app generator when the installed Nx ignores the exact pin', async () => {
    const cwd = await fixture();
    const plan = createPlan(options(cwd, { apps: ['api'], verify: 'none' }));
    let initialized = false;
    const generated: string[] = [];
    await expect(
      executePlan(plan, async ({ command, args, cwd: commandCwd }) => {
        if (!initialized) {
          initialized = true;
          await mkdir(
            resolve(plan.options.stagingDirectory, 'node_modules/nx'),
            { recursive: true },
          );
          await writeFile(
            resolve(plan.options.stagingDirectory, 'package.json'),
            '{}',
          );
          await writeFile(
            resolve(
              plan.options.stagingDirectory,
              'node_modules/nx/package.json',
            ),
            '{"version":"24.0.0"}',
          );
        }
        if (command === 'node')
          execFileSync(command, [...args], { cwd: commandCwd, stdio: 'pipe' });
        if (args.includes('@megamono/plugin:app')) generated.push('app');
      }),
    ).rejects.toThrow(
      'Bootstrap toolchain mismatch: nx@24.0.0; expected 23.3.1',
    );
    expect(generated).toEqual([]);
    expect(await readRecovery(plan.options.stagingDirectory)).toContain(
      'install-plugins',
    );
  });

  it('does not create staging or destination during a dry run', async () => {
    const cwd = await fixture();
    const plan = createPlan(options(cwd, { dryRun: true }));
    let calls = 0;
    await executePlan(plan, async () => {
      calls += 1;
    });
    expect(calls).toBe(0);
    await expect(readFile(plan.options.destination)).rejects.toMatchObject({
      code: 'ENOENT',
    });
    await expect(readFile(plan.options.stagingDirectory)).rejects.toMatchObject(
      { code: 'ENOENT' },
    );
  });

  it('commits an install-free workspace with its manifests and lockfile intact', async () => {
    const cwd = await fixture();
    const plan = createPlan(
      options(cwd, {
        apps: ['worker'],
        install: false,
        verify: 'none',
      }),
    );
    let initialized = false;
    const runner: CommandRunner = async () => {
      if (initialized) return;
      initialized = true;
      await mkdir(resolve(plan.options.stagingDirectory, 'node_modules/pkg'), {
        recursive: true,
      });
      await mkdir(
        resolve(plan.options.stagingDirectory, 'apps/worker/node_modules/pkg'),
        { recursive: true },
      );
      await writeFile(
        resolve(plan.options.stagingDirectory, 'package.json'),
        JSON.stringify({ private: true }),
      );
      await writeFile(
        resolve(plan.options.stagingDirectory, 'package-lock.json'),
        '{}',
      );
    };

    await executePlan(plan, runner);

    expect(
      JSON.parse(
        await readFile(
          resolve(plan.options.destination, 'package.json'),
          'utf8',
        ),
      ),
    ).toMatchObject({ private: true, packageManager: 'npm@11.21.1' });
    await expect(
      readFile(resolve(plan.options.destination, 'package-lock.json'), 'utf8'),
    ).resolves.toBe('{}');
    await expect(
      readFile(resolve(plan.options.destination, 'node_modules/pkg')),
    ).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(
      readFile(
        resolve(plan.options.destination, 'apps/worker/node_modules/pkg'),
      ),
    ).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('refuses a non-empty destination before running commands', async () => {
    const cwd = await fixture();
    const plan = createPlan(options(cwd));
    await mkdir(plan.options.destination);
    await writeFile(resolve(plan.options.destination, 'owned.txt'), 'keep');
    await expect(preflightPlan(plan)).rejects.toMatchObject({ exitCode: 3 });
    expect(
      await readFile(resolve(plan.options.destination, 'owned.txt'), 'utf8'),
    ).toBe('keep');
  });

  it('refuses a file destination as a preflight error', async () => {
    const cwd = await fixture();
    const plan = createPlan(options(cwd));
    await writeFile(plan.options.destination, 'keep');
    await expect(preflightPlan(plan)).rejects.toMatchObject({ exitCode: 3 });
    expect(await readFile(plan.options.destination, 'utf8')).toBe('keep');
  });

  it('refuses a missing exact yalc package before creating staging', async () => {
    const cwd = await fixture();
    const store = await fixture();
    const plan = createPlan(
      options(cwd, {
        apps: ['worker'],
        localPackages: 'yalc',
        verify: 'none',
      }),
    );
    await writeYalcStore(store, ['@megamono/plugin']);
    await expect(preflightPlan(plan, async () => store)).rejects.toMatchObject({
      exitCode: 3,
      message: expect.stringContaining(
        `missing: @megamono/nx-cloudflare@${compatibility.scaffoldPackages['@megamono/nx-cloudflare']}`,
      ),
    });
    await expect(readFile(plan.options.stagingDirectory)).rejects.toMatchObject(
      { code: 'ENOENT' },
    );
  });

  it('hydrates yalc packages before invoking the shared app preset', async () => {
    const cwd = await fixture();
    const store = await fixture();
    const plan = createPlan(
      options(cwd, {
        apps: ['api'],
        localPackages: 'yalc',
        verify: 'none',
      }),
    );
    await writeYalcStore(store, requiredMegamonoPackages(plan.options));
    const invocations: string[] = [];
    let initialized = false;
    const runner: CommandRunner = async ({ command, args }) => {
      invocations.push([command, ...args].join(' '));
      if (!initialized) {
        initialized = true;
        await mkdir(plan.options.stagingDirectory, { recursive: true });
        await writeFile(
          resolve(plan.options.stagingDirectory, 'package.json'),
          '{}',
        );
      }
    };

    await executePlan(plan, runner, undefined, async () => store);

    expect(invocations.slice(0, 4)).toEqual([
      expect.stringContaining('create-nx-workspace@23.3.1'),
      expect.stringContaining(
        'npm install --save-dev --save-exact @nx/eslint@23.3.1 @nx/jest@23.3.1 @nx/nest@23.3.1',
      ),
      `yalc add @megamono/plugin@${compatibility.scaffoldPackages['@megamono/plugin']} --dev --no-pure`,
      'npm install',
    ]);
    expect(invocations[4]).toContain('Bootstrap toolchain mismatch');
    expect(invocations[5]).toContain('@megamono/plugin:app');
    expect(invocations[5]).toContain('--type=api');
    expect(invocations[6]).toContain('@megamono/plugin:workspace-init');
    expect(
      JSON.parse(
        await readFile(
          resolve(plan.options.destination, 'package.json'),
          'utf8',
        ),
      ),
    ).toMatchObject({
      packageManager: 'npm@11.21.1',
      name: '@acme-tools/source',
      engines: { node: '>=22' },
    });
  });

  it.each(['prisma', 'drizzle', 'none'])(
    'configures adapter-scoped build approvals before installing %s',
    async (databaseAdapter) => {
      const cwd = await fixture();
      const plan = createPlan(
        options(cwd, {
          packageManager: 'pnpm',
          databaseAdapter,
          verify: 'none',
        }),
      );
      let first = true;
      const runner: CommandRunner = async () => {
        if (first) {
          first = false;
          await mkdir(plan.options.stagingDirectory);
          await writeFile(
            resolve(plan.options.stagingDirectory, 'package.json'),
            '{}',
          );
          await writeFile(
            resolve(plan.options.stagingDirectory, 'pnpm-workspace.yaml'),
            "packages:\n  - 'packages/*'\nallowBuilds:\n  '@swc/core': false\n  custom: false\n",
          );
          return;
        }
        const policy = await readFile(
          resolve(plan.options.stagingDirectory, 'pnpm-workspace.yaml'),
          'utf8',
        );
        expect(policy).toContain('"@swc/core": false');
        expect(policy).toContain('custom: false');
        expect(policy.match(/@swc\/core/g)).toHaveLength(1);
        if (databaseAdapter === 'prisma') {
          expect(policy).toContain('"@prisma/engines": true');
          expect(policy).toContain('prisma: true');
        } else {
          expect(policy).not.toContain('prisma');
        }
      };
      await executePlan(plan, runner);
    },
  );

  it('drops pre-approved builds the final lockfile does not install', async () => {
    const cwd = await fixture();
    const plan = createPlan(
      options(cwd, { apps: ['site'], packageManager: 'pnpm', verify: 'none' }),
    );
    expect(plan.steps.map((step) => step.id).slice(-2)).toEqual([
      'prune-build-approvals',
      'commit-workspace',
    ]);
    let first = true;
    const runner: CommandRunner = async () => {
      if (!first) return;
      first = false;
      await mkdir(plan.options.stagingDirectory);
      await writeFile(
        resolve(plan.options.stagingDirectory, 'package.json'),
        '{}',
      );
      await writeFile(
        resolve(plan.options.stagingDirectory, 'pnpm-workspace.yaml'),
        "packages:\n  - 'packages/*'\nallowBuilds:\n  sharp: false\n",
      );
      await writeFile(
        resolve(plan.options.stagingDirectory, 'pnpm-lock.yaml'),
        [
          "lockfileVersion: '9.0'",
          'importers:',
          '  .:',
          '    devDependencies:',
          '      nx:',
          '        specifier: 23.3.1',
          'packages:',
          "  '@parcel/watcher@2.5.1':",
          '    resolution: {}',
          "  '@swc/core@1.16.20':",
          '    resolution: {}',
          '  esbuild@0.25.12:',
          '    resolution: {}',
          '  nx@23.3.1:',
          '    resolution: {}',
          '  unrs-resolver@1.12.2:',
          '    resolution: {}',
          '',
        ].join('\n'),
      );
    };
    await executePlan(plan, runner);
    const policy = await readFile(
      resolve(plan.options.destination, 'pnpm-workspace.yaml'),
      'utf8',
    );
    expect(policy).toContain('"@parcel/watcher": true');
    expect(policy).toContain('nx: true');
    expect(policy).toContain('sharp: false');
    expect(policy).not.toContain('workerd');
    expect(policy).not.toContain('less');
  });

  it('commits a staged workspace over an empty destination', async () => {
    const cwd = await fixture();
    const plan = createPlan(
      options(cwd, { verify: 'none', services: ['postgres'] }),
    );
    await mkdir(plan.options.destination);
    let first = true;
    const runner: CommandRunner = async () => {
      if (first) {
        first = false;
        await mkdir(plan.options.stagingDirectory);
        await writeFile(
          resolve(plan.options.stagingDirectory, 'package.json'),
          '{}',
        );
        await writeFile(
          resolve(plan.options.stagingDirectory, 'megamono.json'),
          JSON.stringify({
            version: 1,
            platforms: ['node', 'web'],
            services: { runner: 'none', requirements: { postgres: '17' } },
          }),
        );
      }
    };
    await executePlan(plan, runner);
    expect(
      JSON.parse(
        await readFile(
          resolve(plan.options.destination, 'package.json'),
          'utf8',
        ),
      ),
    ).toMatchObject({
      packageManager: 'npm@11.21.1',
      name: '@acme-tools/source',
      engines: { node: '>=22' },
    });
    expect(
      JSON.parse(
        await readFile(
          resolve(plan.options.destination, 'megamono.json'),
          'utf8',
        ),
      ),
    ).toMatchObject({
      platforms: ['node', 'web'],
      services: { runner: 'none', requirements: { postgres: '17' } },
    });
  });

  it('retains staging with recovery details after a forced failure', async () => {
    const cwd = await fixture();
    const plan = createPlan(options(cwd));
    const runner: CommandRunner = async () => {
      await mkdir(plan.options.stagingDirectory, { recursive: true });
      throw new Error('forced install failure');
    };
    await expect(executePlan(plan, runner)).rejects.toMatchObject({
      exitCode: 1,
      name: 'CreateMegamonoError',
    } satisfies Partial<CreateMegamonoError>);
    const recovery = await readRecovery(plan.options.stagingDirectory);
    expect(recovery).toContain('forced install failure');
    expect(recovery).toContain('Completed steps:\n- none');
    await expect(readFile(plan.options.destination)).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });

  it('resumes a failed creation from the first incomplete step', async () => {
    const cwd = await fixture();
    const input = {
      name: 'Acme Tools',
      apps: ['api'],
      cwd,
      platform: 'darwin' as const,
      packageManager: 'npm',
      verify: 'none',
    };
    const plan = createPlan(normalizeCreateOptions(input));
    const ran: string[] = [];
    const failing: CommandRunner = async ({ args }) => {
      ran.push(args.join(' '));
      if (ran.length === 1) {
        await mkdir(plan.options.stagingDirectory);
        await writeFile(
          resolve(plan.options.stagingDirectory, 'package.json'),
          '{}',
        );
        return;
      }
      if (args.includes('@megamono/plugin:app'))
        throw new Error('forced generator failure');
    };
    await expect(createMegamono(input, failing)).rejects.toMatchObject({
      exitCode: 1,
    });
    const recovery = await readRecovery(plan.options.stagingDirectory);
    expect(recovery).toContain('create-megamono "Acme Tools" --resume');
    const state = JSON.parse(
      await readFile(
        resolve(plan.options.stagingDirectory, CREATION_STATE_FILE),
        'utf8',
      ),
    );
    expect(state.completed).toEqual([
      'create-nx-workspace',
      'configure-package-manager',
      'install-plugins',
      'validate-bootstrap-toolchain',
    ]);
    await expect(createMegamono(input, failing)).rejects.toThrow(
      /Rerun with --resume/,
    );

    const resumed: string[] = [];
    const resumedPlan = await createMegamono(
      { name: 'Acme Tools', cwd, resume: true },
      async ({ args }) => {
        resumed.push(args.join(' '));
      },
    );
    expect(resumed[0]).toContain('@megamono/plugin:app');
    expect(resumed.some((args) => args.includes('create-nx-workspace'))).toBe(
      false,
    );
    expect(renderPlan(resumedPlan)).toContain('1. [parent] "npm"');
    expect(renderPlan(resumedPlan).split('\n')[0]).toMatch(
      /\(completed; skipped\)$/,
    );
    await expect(
      readFile(resolve(plan.options.destination, CREATION_STATE_FILE)),
    ).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(readRecovery(plan.options.destination)).rejects.toMatchObject({
      code: 'ENOENT',
    });
    expect(
      JSON.parse(
        await readFile(
          resolve(plan.options.destination, 'package.json'),
          'utf8',
        ),
      ),
    ).toMatchObject({ name: '@acme-tools/source' });
  });

  it('refuses to resume without recorded progress or with a drifted plan', async () => {
    const cwd = await fixture();
    await expect(
      createMegamono({ name: 'Acme Tools', cwd, resume: true }),
    ).rejects.toThrow(/No resumable creation state/);
    const input = {
      name: 'Acme Tools',
      apps: ['api'],
      cwd,
      platform: 'darwin' as const,
      verify: 'none',
    };
    await expect(
      createMegamono(input, async () => {
        throw new Error('scaffold failed');
      }),
    ).rejects.toMatchObject({ exitCode: 1 });
    await expect(
      createMegamono({ name: 'Acme Tools', cwd, resume: true }),
    ).rejects.toThrow(/No step completed/);
    const statePath = resolve(
      cwd,
      'megamono-acme-tools-staging',
      CREATION_STATE_FILE,
    );
    const state = JSON.parse(await readFile(statePath, 'utf8'));
    await writeFile(
      statePath,
      JSON.stringify({
        ...state,
        steps: ['create-nx-workspace', 'something-else'],
        completed: ['create-nx-workspace'],
      }),
    );
    await expect(
      createMegamono({ name: 'Acme Tools', cwd, resume: true }),
    ).rejects.toThrow(/recorded creation plan differs/);
  });

  it('configures Springbar against the committed destination as the last step', async () => {
    const cwd = await fixture();
    const plan = createPlan(
      options(cwd, {
        apps: ['api', 'web'],
        services: ['postgres'],
        serviceRunner: 'springbar',
        verify: 'none',
      }),
    );
    let first = true;
    let configured = false;
    const updatedAfter: string[] = [];
    const runner: CommandRunner = async ({ args, cwd }) => {
      if (configured) {
        updatedAfter.push(`${cwd}: ${args.join(' ')}`);
        throw new Error('The workspace is kept, whatever happens here.');
      }
      if (args.includes('@megamono/plugin:workspace-init')) {
        await writeFile(
          resolve(plan.options.stagingDirectory, 'megamono.json'),
          JSON.stringify({
            version: 1,
            platforms: ['node', 'web'],
            services: {
              runner: 'springbar',
              requirements: { postgres: '17' },
            },
          }),
        );
        return;
      }
      if (first) {
        first = false;
        await mkdir(plan.options.stagingDirectory);
        await writeFile(
          resolve(plan.options.stagingDirectory, 'package.json'),
          '{}',
        );
        await writeFile(
          resolve(plan.options.stagingDirectory, 'megamono.json'),
          JSON.stringify({ version: 1 }),
        );
      }
    };
    await executePlan(plan, runner, async (intent) => {
      expect(
        await readFile(resolve(intent.workspaceRoot, 'megamono.json'), 'utf8'),
      ).toContain('springbar');
      expect(intent.services).toEqual([
        {
          service: 'postgres',
          version: '17',
          dependentApps: ['api'],
        },
      ]);
      configured = true;
      return { configured: true, message: 'configured' };
    });
    // The map names springbar.toml, so it's updated once more.
    expect(updatedAfter).toEqual([
      expect.stringMatching(
        new RegExp(`^${plan.options.destination}: .*run megamono:agents$`),
      ),
    ]);
    expect(plan.springbarResult).toEqual({
      configured: true,
      message: 'configured',
    });
  });

  it.each([true, false])(
    'updates the map before it removes the packages of an install-free workspace, with Springbar set up: %s',
    async (configured) => {
      const cwd = await fixture();
      const plan = createPlan(
        options(cwd, {
          serviceRunner: 'springbar',
          verify: 'none',
          install: false,
        }),
      );
      const { stagingDirectory, destination } = plan.options;
      const packages = resolve(destination, 'node_modules');
      const exists = (path: string) =>
        access(path).then(
          () => true,
          () => false,
        );
      const updated: boolean[] = [];
      let first = true;
      await executePlan(
        plan,
        async ({ args, cwd: directory }) => {
          if (directory === destination && args.includes('megamono:agents'))
            updated.push(await exists(packages));
          if (!first) return;
          first = false;
          await mkdir(resolve(stagingDirectory, 'node_modules'), {
            recursive: true,
          });
          for (const [file, value] of [
            ['package.json', {}],
            ['megamono.json', { version: 1 }],
          ] as const)
            await writeFile(
              resolve(stagingDirectory, file),
              JSON.stringify(value),
            );
        },
        async () => {
          if (!configured) throw new Error('springbar-mcp ENOENT');
          return { configured, message: 'configured' };
        },
      );
      expect(updated).toEqual(configured ? [true] : []);
      expect(await exists(packages)).toBe(false);
      expect(plan.springbarResult?.configured).toBe(configured);
    },
  );

  it('keeps a committed workspace and retry payload when the MCP is unavailable', async () => {
    const cwd = await fixture();
    const plan = createPlan(
      options(cwd, { serviceRunner: 'springbar', verify: 'none' }),
    );
    let first = true;
    await executePlan(
      plan,
      async ({ args }) => {
        if (args.includes('@megamono/plugin:workspace-init')) {
          await writeFile(
            resolve(plan.options.stagingDirectory, 'megamono.json'),
            JSON.stringify({
              version: 1,
              platforms: ['node', 'web'],
              services: { runner: 'springbar', requirements: {} },
            }),
          );
          return;
        }
        if (first) {
          first = false;
          await mkdir(plan.options.stagingDirectory);
          await writeFile(
            resolve(plan.options.stagingDirectory, 'package.json'),
            '{}',
          );
          await writeFile(
            resolve(plan.options.stagingDirectory, 'megamono.json'),
            JSON.stringify({ version: 1 }),
          );
        }
      },
      async () => {
        throw new Error('springbar-mcp ENOENT');
      },
    );
    expect(
      await readFile(
        resolve(plan.options.destination, 'megamono.json'),
        'utf8',
      ),
    ).toContain('springbar');
    expect(plan.springbarResult).toMatchObject({
      configured: false,
      message: expect.stringContaining('springbar-mcp ENOENT'),
      retry: {
        inspect: { tool: 'inspect_candidates' },
        setup: { tool: 'setup_workspace' },
      },
    });
    await expect(readFile(plan.options.stagingDirectory)).rejects.toMatchObject(
      {
        code: 'ENOENT',
      },
    );
  });
});

describe('Apple application creation', () => {
  it('passes a branded Xcode name without changing the default Nx app identity', () => {
    const plan = createPlan(
      options('/workspace', {
        apps: ['apple'],
        applePlatforms: ['ios', 'macos'],
        appleProjectName: ' Indie ',
        verify: 'build',
      }),
    );
    expect(plan.options.appleProjectName).toBe('Indie');
    expect(plan.options.appInstances[0]).toMatchObject({
      name: 'apple',
      directory: 'apps/apple',
    });
    expect(renderPlan(plan)).toContain('--appleProjectName=Indie');
    expect(renderPlan(plan)).toContain('--projects=acme-tools-apple');
  });
  it('keeps the iOS shorthand in the default Apple project and forwards platform choices', () => {
    const plan = createPlan(
      options('/workspace', { apps: ['apple:ios'], packageManager: 'pnpm' }),
    );
    expect(plan.options.appInstances).toEqual([
      {
        type: 'apple',
        name: 'apple',
        directory: 'apps/apple',
        applePlatforms: ['ios'],
      },
    ]);
    const text = renderPlan(plan);
    expect(text).toContain('--applePlatforms=ios');
    expect(text).toContain('--appleTargetLayout=multiplatform');
    expect(text).toContain('--name=apple');
    expect(text).not.toContain('--applePlatforms=macos');
  });
  it.each([
    { apps: ['apple'], applePlatforms: ['ios', 'macos'] },
    { apps: ['apple:ios+macos'] },
  ])('keeps multiple platforms in one apps/apple project: %j', (selection) => {
    const plan = createPlan(
      options('/workspace', { ...selection, verify: 'build' }),
    );
    expect(plan.options.appInstances).toEqual([
      {
        type: 'apple',
        name: 'apple',
        directory: 'apps/apple',
        applePlatforms: ['ios', 'macos'],
      },
    ]);
    expect(
      plan.steps.filter((step) => step.id.startsWith('generate-')),
    ).toHaveLength(1);
    expect(renderPlan(plan)).toContain('--applePlatforms=ios,macos');
    expect(renderPlan(plan)).toContain('--appleTargetLayout=multiplatform');
    expect(renderPlan(plan)).toContain('--projects=acme-tools-apple');
  });
  it('supports named platform sets, multiple Apple apps and explicit global choices', () => {
    const plan = createPlan(
      options('/workspace', {
        apps: ['apple:reader:ios+macos', 'apple:watch:watchos'],
        appleTargetLayout: 'separate',
      }),
    );
    expect(renderPlan(plan)).toContain('--applePlatforms=ios,macos');
    expect(renderPlan(plan)).toContain('--applePlatforms=watchos');
    expect(renderPlan(plan)).toContain('--appleTargetLayout=separate');
    const override = createPlan(
      options('/workspace', {
        apps: ['apple:reader'],
        applePlatforms: ['ipados'],
        appleDeviceFamily: 'ipad',
      }),
    );
    expect(renderPlan(override)).toContain('--applePlatforms=ipados');
    expect(renderPlan(override)).toContain('--appleDeviceFamily=ipad');
  });
  it('preserves the macOS default when no platform choice is supplied', () => {
    const plan = createPlan(options('/workspace', { apps: ['apple'] }));
    expect(renderPlan(plan)).toContain('--applePlatforms=macos');
  });
  it.each([
    { apps: ['apple'], appleProjectName: '' },
    { apps: ['apple'], appleProjectName: '../Indie' },
    { apps: ['apple'], appleProjectName: 'Indie.xcodeproj' },
    { apps: ['web'], appleProjectName: 'Indie' },
    { apps: ['apple'], applePlatforms: ['android'] },
    { apps: ['apple'], applePlatforms: [] },
    { apps: ['apple'], applePlatforms: ['ios', 'ios'] },
    { apps: ['web'], applePlatforms: ['ios'] },
    { apps: ['apple'], appleTargetLayout: 'invented' },
    { apps: ['apple'], applePlatforms: ['macos'], appleDeviceFamily: 'iphone' },
    {
      apps: ['apple'],
      applePlatforms: ['ipados'],
      appleDeviceFamily: 'universal',
    },
    { apps: ['apple:reader:android'] },
  ])(
    'rejects invalid Apple configuration before filesystem work: %j',
    (invalid) => {
      expect(() => options('/workspace', invalid)).toThrow(CreateMegamonoError);
    },
  );
});
