import { createTreeWithEmptyWorkspace } from '@nx/devkit/testing';
import { prompt } from 'enquirer';
import { vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import {
  chmodSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  addProjectConfiguration,
  formatFiles,
  logger,
  readJson,
  readProjectConfiguration,
  updateProjectConfiguration,
  type Tree,
  updateJson,
} from '@nx/devkit';
import compatibility from '../../../compatibility.json';
import { readPluginVersion } from '../../lib/managed-skills';
import { hashArtifactBytes } from '../../lib/managed-artifacts';
import * as inferenceYalc from '../../lib/inference-yalc';

import { NX_ESLINT_PACKAGES } from '../../lib/eslint-setup';
import { createWorkspaceInitPlan } from '../../lib/workspace-init-plan';
import { workspaceInitGenerator } from './workspace-init';
import { WorkspaceInitGeneratorSchema } from './schema';
import { workspaceEjectGenerator } from '../workspace-eject/workspace-eject';
import Ajv2020 from 'ajv/dist/2020';
import { parse as parseYaml } from 'yaml';
import {
  DEFAULT_MEGAMONO_CONFIG,
  megamonoConfigSchema,
} from '../../lib/config';
import { ESLint } from 'eslint';
import megamonoPlugin from '../../eslint/plugin';

vi.mock('enquirer', () => ({ prompt: vi.fn() }));

describe('workspace-init generator', () => {
  let tree: Tree;
  const options: WorkspaceInitGeneratorSchema = {
    only: 'docs,agents,ci,lint,skills,health,inference',
    packageManager: 'npm',
    yes: true,
  };

  beforeEach(() => {
    tree = createTreeWithEmptyWorkspace();
  });

  it('lets fresh TypeScript 5.7+ workspaces import .ts specifiers', async () => {
    const setup = (tree: Tree, typescript: string) => {
      tree.write(
        'package.json',
        JSON.stringify({
          name: '@acme/source',
          devDependencies: { typescript },
        }),
      );
      tree.write(
        'tsconfig.base.json',
        JSON.stringify({ compilerOptions: { module: 'nodenext' } }),
      );
    };
    setup(tree, '~6.0.3');
    await workspaceInitGenerator(tree, {
      only: 'lint',
      yes: true,
      bootstrap: true,
    });
    expect(readJson(tree, 'tsconfig.base.json').compilerOptions).toEqual({
      module: 'nodenext',
      rewriteRelativeImportExtensions: true,
    });
    for (const [typescript, bootstrap] of [
      ['~5.6.3', true],
      ['~6.0.3', false],
    ] as const) {
      const other = createTreeWithEmptyWorkspace();
      setup(other, typescript);
      await workspaceInitGenerator(other, {
        only: 'lint',
        yes: true,
        bootstrap,
      });
      expect(
        readJson(other, 'tsconfig.base.json').compilerOptions,
      ).not.toHaveProperty('rewriteRelativeImportExtensions');
    }
  });

  it('allows single-extends declaration merging in fresh workspaces only', async () => {
    const root = `import nx from '@nx/eslint-plugin';

export default [
  ...nx.configs['flat/base'],
  ...nx.configs['flat/typescript'],
  ...nx.configs['flat/javascript'],
  {
    ignores: ['**/dist'],
  },
];
`;
    tree.write('eslint.config.mjs', root);
    await workspaceInitGenerator(tree, {
      only: 'lint',
      yes: true,
      bootstrap: true,
    });
    const source = tree.read('eslint.config.mjs', 'utf8') ?? '';
    expect(source).toContain("{ allowInterfaces: 'with-single-extends' }");
    expect(source).toContain('{ allowSingleExtends: true }');
    expect(source.indexOf('allowSingleExtends')).toBeGreaterThan(
      source.indexOf("configs['flat/typescript']"),
    );
    await workspaceInitGenerator(tree, {
      only: 'lint',
      yes: true,
      bootstrap: true,
    });
    expect(tree.read('eslint.config.mjs', 'utf8')).toBe(source);

    const adopted = createTreeWithEmptyWorkspace();
    adopted.write('eslint.config.mjs', root);
    await workspaceInitGenerator(adopted, { only: 'lint', yes: true });
    expect(adopted.read('eslint.config.mjs', 'utf8')).not.toContain(
      'allowSingleExtends',
    );
  });

  it('retains explicit Megamono rule severity when adding lint adoption', async () => {
    tree.write(
      'megamono.json',
      JSON.stringify({
        ...DEFAULT_MEGAMONO_CONFIG,
        conventions: {
          ...DEFAULT_MEGAMONO_CONFIG.conventions,
          rules: { 'module-boundaries': { severity: 'error' } },
        },
        adoption: { ...DEFAULT_MEGAMONO_CONFIG.adoption, modules: ['agents'] },
      }),
    );
    await workspaceInitGenerator(tree, { only: 'lint', yes: true });
    expect(
      readJson(tree, 'megamono.json').conventions.rules['module-boundaries']
        .severity,
    ).toBe('error');
  });

  it.each(['error', 2, ['error', { allow: ['consumer-owned'] }]])(
    'preserves effective consumer boundary severity/options (%j)',
    async (rule) => {
      tree.write(
        'eslint.config.mjs',
        `export default [{ files: ['**/*.ts'], rules: { '@nx/enforce-module-boundaries': ${JSON.stringify(rule)} } }];`,
      );
      for (let run = 0; run < 2; run++) {
        await workspaceInitGenerator(tree, { only: 'lint', yes: true });
        const source = tree.read('eslint.config.mjs', 'utf8') ?? '';
        const config = megamonoConfigSchema.parse(
          readJson(tree, 'megamono.json'),
        );
        const entries = new Function(
          'megamonoPlugin',
          'megamonoConfig',
          source
            .slice(source.indexOf('export default'))
            .replace('export default', 'return'),
        )(megamonoPlugin, config);
        const eslint = new ESLint({
          overrideConfigFile: true,
          overrideConfig: [
            // The repository registers the same plugin as Megamono does.
            {
              plugins: {
                '@nx': createRequire(__filename)('@nx/eslint-plugin'),
              },
            },
            ...entries,
          ],
        });
        const effective = await eslint.calculateConfigForFile('fixture.ts');
        expect(effective.rules['@nx/enforce-module-boundaries']).toEqual(
          Array.isArray(rule) ? [2, rule[1]] : [2],
        );
      }
    },
  );

  it.each(['export default [];\n', 'export default [{ rules: {} }];\n'])(
    'keeps managed ESLint defaults byte-stable across repeated adoption: %s',
    async (source) => {
      tree.write('eslint.config.mjs', source);
      await workspaceInitGenerator(tree, { only: 'lint', yes: true });
      const applied = tree.read('eslint.config.mjs', 'utf8');
      for (let run = 0; run < 3; run++) {
        await workspaceInitGenerator(tree, { only: 'lint', yes: true });
        expect(tree.read('eslint.config.mjs', 'utf8')).toBe(applied);
      }
    },
  );

  it('validates fresh and regenerated configuration against the published schema and runtime', async () => {
    const ajv = new Ajv2020({ strict: false, validateFormats: false });
    const validate = ajv.compile(
      JSON.parse(
        readFileSync(
          join(__dirname, '../../../schemas/megamono.schema.json'),
          'utf8',
        ),
      ),
    );
    for (let run = 0; run < 2; run++) {
      await workspaceInitGenerator(tree, { only: 'lint', yes: true });
      const generated = readJson(tree, 'megamono.json');
      expect(validate(generated), JSON.stringify(validate.errors)).toBe(true);
      const parsed = megamonoConfigSchema.parse(generated);
      expect(parsed.packageSources.profiles.migration.localReferences).toBe(
        'warn',
      );
      expect(parsed.packageSources.profiles.ci.localReferences).toBe('reject');
      expect(parsed.packageSources.profiles.release.localReferences).toBe(
        'reject',
      );
      const invalid = {
        ...generated,
        packageSources: { profiles: { ci: { localReferences: 'typo' } } },
      };
      expect(validate(invalid)).toBe(false);
      expect(megamonoConfigSchema.safeParse(invalid).success).toBe(false);
    }
  });

  it('prints a selected module plan without mutation in dry-run mode', async () => {
    const before = tree
      .listChanges()
      .map(({ path, type, content }) => [
        path,
        type,
        content?.toString('utf8'),
      ]);
    await workspaceInitGenerator(tree, {
      only: 'docs',
      interactive: false,
      dryRun: true,
    });
    expect(
      tree
        .listChanges()
        .map(({ path, type, content }) => [
          path,
          type,
          content?.toString('utf8'),
        ]),
    ).toEqual(before);
  });

  it('creates a separate repository-doc loader beside an existing app loader', async () => {
    tree.write('apps/site/content-collections.ts', 'export default {};\n');
    tree.write(
      'tsconfig.base.json',
      JSON.stringify({
        compilerOptions: {
          paths: {
            'content-collections': ['apps/site/.content-collections/generated'],
          },
        },
      }),
    );
    await workspaceInitGenerator(tree, {
      only: 'docs',
      yes: true,
      bootstrap: true,
      docsLoader: '.megamono/content-collections.ts',
      docsModule: 'megamono-docs',
      docsOutput: '.megamono/content-collections',
    });

    expect(tree.read('apps/site/content-collections.ts', 'utf8')).toBe(
      'export default {};\n',
    );
    expect(tree.exists('.megamono/content-collections.ts')).toBe(true);
    expect(readJson(tree, 'tsconfig.base.json').compilerOptions.paths).toEqual(
      expect.objectContaining({
        'content-collections': ['apps/site/.content-collections/generated'],
        'megamono-docs': ['./.megamono/content-collections/index.js'],
        'megamono-docs/*': ['./.megamono/content-collections/*.js'],
      }),
    );
    expect(
      readProjectConfiguration(tree, 'megamono-docs').targets?.validate,
    ).toMatchObject({
      options: {
        contentConfig: '.megamono/content-collections.ts',
        outputDir: '.megamono/content-collections',
      },
    });
    expect(readJson(tree, 'megamono.json').docs).toMatchObject({
      loader: '.megamono/content-collections.ts',
      module: 'megamono-docs',
      output: '.megamono/content-collections',
      loaderMode: 'create',
    });
    const loader = tree.read('.megamono/content-collections.ts', 'utf8');
    const contract = readJson(tree, 'megamono.json').docs;
    await workspaceInitGenerator(tree, {
      only: 'docs',
      yes: true,
      bootstrap: true,
    });
    expect(readJson(tree, 'megamono.json').docs).toEqual(contract);
    expect(tree.read('.megamono/content-collections.ts', 'utf8')).toBe(loader);
    expect(tree.read('apps/site/content-collections.ts', 'utf8')).toBe(
      'export default {};\n',
    );
    expect(tree.exists('content-collections.ts')).toBe(false);
  });

  it('retains an adopted compatible docs loader as repository-owned', async () => {
    const loader = `const repoDocs = { name: 'repoDocs' };\nconst archivedDocs = { name: 'archivedDocs' };\nexport default { repoDocs, archivedDocs };\n`;
    tree.write('apps/site/content-collections.ts', loader);
    await workspaceInitGenerator(tree, {
      only: 'docs',
      yes: true,
      bootstrap: true,
      docsLoader: 'apps/site/content-collections.ts',
      docsLoaderMode: 'adopt',
    });

    expect(tree.read('apps/site/content-collections.ts', 'utf8')).toBe(loader);
    expect(
      readJson(tree, '.megamono/artifacts.json').artifacts.some(
        (artifact: { id: string }) => artifact.id === 'docs.loader',
      ),
    ).toBe(false);
  });

  it('applies a reviewed documentation map without moving existing records', async () => {
    tree.write('docs/specs/0012-routing.md', '# Routing\n\nStable body.\n');
    tree.write(
      'docs-adoption.json',
      JSON.stringify({
        documents: {
          'docs/specs/0012-routing.md': {
            id: 'spec-workspace-0012',
            type: 'spec',
            status: 'accepted',
            visibility: 'internal',
            projects: ['workspace'],
            topics: [],
            summary: 'Routing contract.',
            date: '2026-08-30',
            supersedes: null,
            references: [],
            external_references: [],
          },
        },
      }),
    );

    await workspaceInitGenerator(tree, {
      only: 'docs',
      docsAdoptionMap: 'docs-adoption.json',
      bootstrap: true,
      yes: true,
    });

    const adopted = tree.read('docs/specs/0012-routing.md', 'utf8');
    expect(adopted).toContain('id: spec-workspace-0012');
    expect(adopted).toContain('# Routing');
    expect(adopted).toContain('Stable body.');
    expect(tree.exists('docs/specs/0012-routing.md')).toBe(true);
  });

  it('rejects incomplete documentation adoption maps before mutation', async () => {
    tree.write('docs/specs/0012-routing.md', '# Routing\n');
    tree.write(
      'docs-adoption.json',
      JSON.stringify({
        documents: {
          'docs/specs/0012-routing.md': {
            id: 'spec-workspace-0012',
            type: 'spec',
          },
        },
      }),
    );
    const before = tree.listChanges();

    await expect(
      workspaceInitGenerator(tree, {
        only: 'docs',
        docsAdoptionMap: 'docs-adoption.json',
        bootstrap: true,
        yes: true,
      }),
    ).rejects.toMatchObject({ diagnosticCode: 'workspace-init-conflict' });
    expect(tree.listChanges()).toEqual(before);
  });

  it('should run successfully', async () => {
    await workspaceInitGenerator(tree, options);
    const config = readProjectConfiguration(tree, 'megamono');
    const docs = readProjectConfiguration(tree, 'megamono-docs');
    expect(config.targets?.check?.executor).toBe('@megamono/plugin:check');
    expect(config.targets?.check?.inputs).toEqual(
      expect.arrayContaining([
        ...[
          'package-lock.json',
          'npm-shrinkwrap.json',
          'pnpm-lock.yaml',
          'yarn.lock',
          'bun.lock',
          'bun.lockb',
          'pnpm-workspace.yaml',
          '.npmrc',
          '.yarnrc.yml',
          'yalc.lock',
        ].map((path) => `{workspaceRoot}/${path}`),
        { env: 'CI' },
      ]),
    );
    expect(config.targets?.import).toMatchObject({
      executor: '@megamono/plugin:import',
      cache: false,
      parallelism: false,
    });
    expect(config.targets?.['verify-runtime']).toEqual({
      executor: '@megamono/plugin:verify-runtime',
      cache: false,
    });
    expect(config.targets?.['verify-dependencies']).toEqual({
      executor: '@megamono/plugin:verify-workspace-dependencies',
      cache: false,
    });
    expect(config.targets?.['verify-container']).toEqual({
      executor: '@megamono/plugin:verify-container',
      cache: false,
    });
    expect(docs.targets?.validate?.executor).toBe(
      '@megamono/plugin:docs-validate',
    );
    expect(docs.targets?.health?.executor).toBe('@megamono/plugin:health');
    expect(
      tree.read('.github/workflows/megamono-health.yml', 'utf8'),
    ).toContain("cron: '17 9 * * 1'");
    expect(
      tree.read('.github/workflows/megamono-health.yml', 'utf8'),
    ).toContain('issues: write');
    expect(
      tree.read('.github/workflows/megamono-health.yml', 'utf8'),
    ).toContain('npm exec nx -- run megamono-docs:health');
    expect(
      tree.read('.github/workflows/megamono-health.yml', 'utf8'),
    ).toContain("require('@megamono/plugin')");
    expect(
      tree.read('.github/workflows/megamono-health.yml', 'utf8'),
    ).not.toMatch(/^\s{2}pull_request:/m);
    const ci = tree.read('.github/workflows/megamono-ci.yml', 'utf8');
    expect(ci).toContain('actions/checkout@v7');
    expect(ci).toContain('fetch-depth: 0');
    expect(ci).toContain('nrwl/nx-set-shas@v5');
    expect(ci).toContain('npm exec nx -- run megamono:check');
    expect(ci).toContain('merge_group:');
    expect(ci).toContain(
      'npm exec nx -- affected -t lint typecheck test build',
    );
    expect(ci).not.toContain('contents: write');
    expect(tree.read('AGENTS.md', 'utf8')).toContain('Affected CI');
    expect(tree.exists('megamono.json')).toBe(true);
    expect(tree.exists('.megamono/artifacts.json')).toBe(true);
    expect(tree.read('eslint.config.mjs', 'utf8')).toContain(
      "from '@megamono/plugin/eslint'",
    );
    expect(tree.read('eslint.config.mjs', 'utf8')).toContain(
      'megamonoPlugin.createConfig(megamonoConfig)',
    );
    expect(tree.exists('content-collections.ts')).toBe(true);
    expect(tree.exists('docs/DESIGN.md')).toBe(true);
    expect(tree.exists('.agents/skills/structure-review/SKILL.md')).toBe(true);
    expect(tree.exists('.megamono/artifacts.json')).toBe(true);
    expect(readJson(tree, '.megamono/artifacts.json').artifacts).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: 'agents.instructions',
          mode: 'managed-section',
          startDelimiter: '<!-- megamono instructions start -->',
          endDelimiter: '<!-- megamono instructions end -->',
        }),
        expect.objectContaining({ id: 'ci.affected', mode: 'managed' }),
        expect.objectContaining({ id: 'config.workspace', mode: 'seeded' }),
        expect.objectContaining({
          id: 'core.gitignore',
          mode: 'managed-section',
        }),
        expect.objectContaining({ id: 'docs.index', mode: 'derived' }),
        expect.objectContaining({ id: 'docs.loader', mode: 'managed' }),
        expect.objectContaining({ id: 'docs.project', mode: 'managed' }),
        expect.objectContaining({
          id: 'docs.structure.archives-plans',
          mode: 'derived',
        }),
        expect.objectContaining({ id: 'health.workflow', mode: 'managed' }),
        expect.objectContaining({
          id: 'lint.eslint-imports',
          mode: 'managed-section',
        }),
        expect.objectContaining({
          id: 'lint.eslint-rules',
          mode: 'managed-section',
        }),
        expect.objectContaining({
          id: 'skill.structure-review',
          mode: 'managed',
        }),
      ]),
    );
    expect(
      tree.read('.agents/skills/structure-review/SKILL.md', 'utf8'),
    ).toContain('name: structure-review');
    expect(tree.read('.gitignore', 'utf8')).toContain('.content-collections/');
    expect(tree.read('.gitignore', 'utf8')).toContain(
      '# megamono ignore entries start',
    );
    expect(tree.read('.gitignore', 'utf8')).toContain('.megamono/graph.json');
    expect(tree.read('.gitignore', 'utf8')).toContain('.nx/apple/');
    expect(tree.read('.gitignore', 'utf8')).toContain('.megamono/health.json');
    expect(tree.read('.prettierignore', 'utf8')).toContain(
      '.megamono/graph.json',
    );
    expect(tree.read('.prettierignore', 'utf8')).toContain(
      '.megamono/health.json',
    );
    expect(readJson(tree, 'tsconfig.base.json').compilerOptions.paths).toEqual({
      'content-collections': ['./.content-collections/index.js'],
      'content-collections/*': ['./.content-collections/*.js'],
    });
  });

  it('records private registry routing without owning authentication', async () => {
    await workspaceInitGenerator(tree, {
      only: 'agents',
      packageRegistries: JSON.stringify({
        '@playstack': 'https://npm.example.test/playstack/',
        '@megamono': 'https://npm.example.test/megamono',
      }),
      yes: true,
    });

    expect(readJson(tree, 'megamono.json').packageSources).toEqual({
      registries: {
        '@megamono': 'https://npm.example.test/megamono',
        '@playstack': 'https://npm.example.test/playstack',
      },
      profiles: {
        development: { localReferences: 'allow', approved: [] },
        migration: { localReferences: 'warn', approved: [] },
        ci: { localReferences: 'reject', approved: [] },
        release: { localReferences: 'reject', approved: [] },
      },
      forbidLocalInCi: true,
    });
    const npmrc = tree.read('.npmrc', 'utf8');
    expect(npmrc).toContain(
      '@megamono:registry=https://npm.example.test/megamono',
    );
    expect(npmrc).not.toMatch(/token|password|authToken/i);
  });

  it('uses inferred pnpm without claiming package.json ownership', async () => {
    await workspaceInitGenerator(tree, {
      only: 'ci,health',
      packageManager: 'pnpm',
      yes: true,
    });

    expect(readJson(tree, 'megamono.json').conventions.packageManager).toBe(
      'pnpm',
    );
    expect(readJson(tree, 'package.json').packageManager).toBeUndefined();
    for (const path of [
      '.github/workflows/megamono-ci.yml',
      '.github/workflows/megamono-health.yml',
    ]) {
      const workflow = tree.read(path, 'utf8') ?? '';
      expect(workflow).toContain('pnpm/action-setup@v4');
      expect(workflow).toContain('cache: pnpm');
      expect(workflow).toContain('pnpm install --frozen-lockfile');
      expect(workflow).toContain('pnpm exec nx');
      expect(workflow).not.toContain('npm ci');
      expect(workflow).not.toContain('- run: npm exec');
    }
    expect(tree.read('.github/workflows/megamono-ci.yml', 'utf8')).toContain(
      'pnpm exec nx run megamono:check',
    );
  });

  it.each([
    [
      'yarn',
      [
        'package-manager-cache: false',
        'corepack --version || npm install --global corepack',
        'corepack enable',
        'yarn install --immutable',
        'yarn nx',
      ],
    ],
    [
      'bun',
      ['oven-sh/setup-bun@v2', 'bun install --frozen-lockfile', 'bunx nx'],
    ],
  ] as const)(
    'renders %s-owned CI without changing package.json ownership',
    async (manager, expected) => {
      await workspaceInitGenerator(tree, {
        only: 'ci,health',
        packageManager: manager,
        yes: true,
      });
      expect(readJson(tree, 'megamono.json').conventions.packageManager).toBe(
        manager,
      );
      expect(readJson(tree, 'package.json').packageManager).toBeUndefined();
      const workflows = [
        tree.read('.github/workflows/megamono-ci.yml', 'utf8') ?? '',
        tree.read('.github/workflows/megamono-health.yml', 'utf8') ?? '',
      ].join('\n');
      for (const fragment of expected) expect(workflows).toContain(fragment);
    },
  );

  it('sets up Yarn without bundled Corepack before running Node 26 workflows', async () => {
    tree.write('.nvmrc', '26.13.1\n');
    await workspaceInitGenerator(tree, {
      only: 'ci,health',
      packageManager: 'yarn',
      yes: true,
    });
    for (const path of [
      '.github/workflows/megamono-ci.yml',
      '.github/workflows/megamono-health.yml',
    ]) {
      const workflow = parseYaml(tree.read(path, 'utf8') ?? '');
      for (const job of Object.values(workflow.jobs) as {
        steps: {
          uses?: string;
          with?: Record<string, unknown>;
          run?: string;
        }[];
      }[]) {
        const setup = job.steps.find(
          (step) => step.uses === 'actions/setup-node@v5',
        );
        expect(setup?.with?.['node-version']).toBe('26.13.1');
        expect(setup?.with?.['package-manager-cache']).toBe(false);
        expect(setup?.with?.cache).toBeUndefined();
        const install = job.steps.findIndex((step) =>
          step.run?.includes('npm install --global corepack'),
        );
        const enable = job.steps.findIndex(
          (step) => step.run === 'corepack enable',
        );
        const yarn = job.steps.findIndex(
          (step) => step.run === 'yarn install --immutable',
        );
        expect(install).toBeGreaterThan(-1);
        expect(enable).toBeGreaterThan(install);
        expect(yarn).toBeGreaterThan(enable);
      }
    }
  });

  it('preserves the Yarn Classic install contract inferred from its lockfile', async () => {
    tree.write('yarn.lock', '# yarn lockfile v1\n');
    await workspaceInitGenerator(tree, {
      only: 'ci',
      packageManager: 'yarn',
      yes: true,
    });

    const workflow =
      tree.read('.github/workflows/megamono-ci.yml', 'utf8') ?? '';
    expect(workflow).toContain('yarn install --frozen-lockfile');
    expect(workflow).not.toContain('yarn install --immutable');
  });

  it('configures package releases and publishes local packages from dist', async () => {
    addProjectConfiguration(tree, 'fixture-kit', {
      root: 'packages/fixture-kit',
      projectType: 'library',
      targets: {
        build: {
          executor: '@nx/js:tsc',
          options: { outputPath: 'dist/packages/fixture-kit' },
        },
      },
    });
    tree.write(
      'packages/fixture-kit/package.json',
      JSON.stringify({ name: '@fixture/kit', version: '0.0.1' }),
    );

    await workspaceInitGenerator(tree, {
      only: 'release',
      packageManager: 'pnpm',
      yes: true,
    });

    expect(readJson(tree, 'nx.json').release).toEqual({
      groups: {
        workspace: {
          projects: ['fixture-kit'],
          projectsRelationship: 'fixed',
          releaseTag: { pattern: 'workspace@{version}' },
        },
      },
    });
    expect(readJson(tree, 'nx.json').namedInputs.sharedGlobals).toContain(
      '{workspaceRoot}/.yalc/**/*',
    );
    expect(readJson(tree, 'package.json').scripts).toMatchObject({
      'megamono:yalc-publish': 'node .megamono/publish-yalc.mjs',
    });
    const publisher = tree.read('.megamono/publish-yalc.mjs', 'utf8') ?? '';
    expect(publisher).toContain('dist/packages/fixture-kit');
    expect(publisher).toContain(
      "await run(yalc, ['publish'], join(root, selected))",
    );
    expect(publisher.indexOf('"build"')).toBeLessThan(
      publisher.indexOf("['publish']"),
    );
    const workflow =
      tree.read('.github/workflows/megamono-release.yml', 'utf8') ?? '';
    expect(workflow).toContain('pnpm exec nx release publish "${flags[@]}"');
    expect(workflow).toContain(
      'pnpm exec nx run-many -t lint test -p fixture-kit',
    );
    expect(tree.read('.gitignore', 'utf8')).toContain('.yalc/');
    expect(tree.read('.gitignore', 'utf8')).toContain('yalc.lock');
    expect(readJson(tree, '.megamono/artifacts.json').artifacts).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: 'release.workflow',
          mode: 'managed',
        }),
        expect.objectContaining({
          id: 'release.yalc-publisher',
          mode: 'managed',
        }),
      ]),
    );
  });

  it('publishes inferred-build packages from the project root that holds their manifest', async () => {
    addProjectConfiguration(tree, 'fixture-mcp', {
      root: 'packages/mcp',
      projectType: 'library',
      targets: {},
    });
    tree.write(
      'packages/mcp/package.json',
      JSON.stringify({ name: '@fixture/mcp', version: '0.0.1' }),
    );

    await workspaceInitGenerator(tree, {
      only: 'release',
      packageManager: 'pnpm',
      yes: true,
    });

    const publisher = tree.read('.megamono/publish-yalc.mjs', 'utf8') ?? '';
    expect(publisher).not.toContain('dist/packages/mcp');
    const root = mkdtempSync(join(tmpdir(), 'megamono-yalc-publisher-'));
    try {
      const bin = join(root, 'bin');
      mkdirSync(join(root, '.megamono'), { recursive: true });
      mkdirSync(join(root, 'packages/mcp/dist'), { recursive: true });
      mkdirSync(bin);
      writeFileSync(join(root, '.megamono/publish-yalc.mjs'), publisher);
      writeFileSync(
        join(root, 'packages/mcp/package.json'),
        JSON.stringify({ name: '@fixture/mcp', main: './dist/index.js' }),
      );
      for (const tool of ['pnpm', 'yalc']) {
        writeFileSync(
          join(bin, tool),
          `#!/bin/sh\necho "${tool} $* @ $(pwd)" >> "${join(root, 'calls.log')}"\n`,
        );
        chmodSync(join(bin, tool), 0o755);
      }
      execFileSync(process.execPath, ['.megamono/publish-yalc.mjs'], {
        cwd: root,
        env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
        stdio: 'pipe',
      });
      const calls = readFileSync(join(root, 'calls.log'), 'utf8');
      expect(calls).toContain('pnpm exec nx run-many -t build -p fixture-mcp');
      expect(calls).toMatch(
        new RegExp(
          `yalc publish @ (?:/private)?${join(root, 'packages/mcp')}\\n`,
        ),
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('matches the representative package, Nx, and Megamono contract snapshot', async () => {
    addProjectConfiguration(tree, 'fixture-kit', {
      root: 'packages/fixture-kit',
      projectType: 'library',
      targets: {
        build: {
          executor: '@nx/js:tsc',
          options: { outputPath: 'dist/packages/fixture-kit' },
        },
      },
    });
    tree.write(
      'packages/fixture-kit/package.json',
      JSON.stringify({ name: '@fixture/kit', version: '0.0.1' }),
    );

    await workspaceInitGenerator(tree, {
      only: 'release',
      packageManager: 'npm',
      yes: true,
    });

    const packageJson = readJson(tree, 'package.json');
    const nxJson = readJson(tree, 'nx.json');
    const megamono = readJson(tree, 'megamono.json');
    expect({
      package: {
        packageManager: packageJson.packageManager,
        yalcPublish: packageJson.scripts['megamono:yalc-publish'],
      },
      nx: {
        sharedGlobals: nxJson.namedInputs.sharedGlobals,
        release: nxJson.release,
      },
      megamono: {
        version: megamono.version,
        packageManager: megamono.conventions.packageManager,
        adoption: megamono.adoption,
      },
    }).toMatchInlineSnapshot(`
      {
        "megamono": {
          "adoption": {
            "inference": {},
            "modules": [
              "release",
            ],
            "ratchets": [],
            "reductions": [],
          },
          "packageManager": "npm",
          "version": 1,
        },
        "nx": {
          "release": {
            "groups": {
              "workspace": {
                "projects": [
                  "fixture-kit",
                ],
                "projectsRelationship": "fixed",
                "releaseTag": {
                  "pattern": "workspace@{version}",
                },
              },
            },
          },
          "sharedGlobals": [
            "{workspaceRoot}/.yalc/**/*",
          ],
        },
        "package": {
          "packageManager": undefined,
          "yalcPublish": "node .megamono/publish-yalc.mjs",
        },
      }
    `);
  });

  describe('generated release workflow', () => {
    const addPublishableKit = (target: Tree) => {
      addProjectConfiguration(target, 'fixture-kit', {
        root: 'packages/fixture-kit',
        projectType: 'library',
        targets: {},
      });
      target.write(
        'packages/fixture-kit/package.json',
        JSON.stringify({ name: '@fixture/kit', version: '0.1.0-next.1' }),
      );
    };
    type Step = {
      name?: string;
      uses?: string;
      if?: string;
      run?: string;
      env?: Record<string, string>;
    };
    const releaseSteps = (target: Tree) => {
      const source =
        target.read('.github/workflows/megamono-release.yml', 'utf8') ?? '';
      const workflow = parseYaml(source) as {
        permissions: Record<string, string>;
        env: Record<string, string>;
        on: {
          workflow_dispatch: {
            inputs: Record<string, { default: unknown; options?: string[] }>;
          };
        };
        jobs: { release: { environment: string; steps: Step[] } };
      };
      return { source, workflow, steps: workflow.jobs.release.steps };
    };

    it.each(['npm', 'pnpm', 'yarn', 'bun'] as const)(
      'publishes with trusted publishing or NPM_TOKEN using %s',
      async (packageManager) => {
        addPublishableKit(tree);
        await workspaceInitGenerator(tree, {
          only: 'release',
          packageManager,
          yes: true,
        });
        const { source, workflow, steps } = releaseSteps(tree);
        const nx = {
          npm: 'npm exec nx --',
          pnpm: 'pnpm exec nx',
          yarn: 'yarn nx',
          bun: 'bunx nx',
        }[packageManager];

        expect(workflow.permissions).toEqual({
          contents: 'write',
          'id-token': 'write',
        });
        expect(workflow.jobs.release.environment).toBe('npm-next');
        expect(workflow.on.workflow_dispatch.inputs.mode).toMatchObject({
          default: 'publish-current',
          options: ['publish-current', 'bump-and-publish'],
        });
        expect(workflow.on.workflow_dispatch.inputs.dry_run.default).toBe(true);
        // Free-text inputs reach scripts only through the environment.
        expect(workflow.env).toMatchObject({
          SPECIFIER: '${{ inputs.specifier }}',
          PREID: '${{ inputs.preid }}',
          DIST_TAG: '${{ inputs.dist_tag }}',
        });
        for (const step of steps) {
          expect(step.run ?? '').not.toContain('${{');
        }
        // setup-node without registry-url leaves the user .npmrc in charge.
        expect(source).not.toContain('registry-url');
        expect(source).not.toContain('NODE_AUTH_TOKEN');

        const index = (predicate: (step: Step) => boolean) => {
          const found = steps.findIndex(predicate);
          expect(found).toBeGreaterThanOrEqual(0);
          return found;
        };
        const identity = index((step) =>
          Boolean(step.run?.includes('git config user.email')),
        );
        const version = index((step) => step.name === 'Version packages');
        const build = index(
          (step) =>
            step.run ===
            `${nx} run-many -t build -p fixture-kit --output-style=static`,
        );
        const push = index((step) =>
          Boolean(step.run?.startsWith('git push --follow-tags')),
        );
        const credentials = index(
          (step) => step.name === 'Configure registry credentials',
        );
        const publish = index((step) => step.name === 'Publish packages');
        expect(identity).toBeLessThan(version);
        expect(version).toBeLessThan(build);
        expect(build).toBeLessThan(push);
        expect(push).toBeLessThan(publish);
        expect(credentials).toBeLessThan(publish);
        expect(steps[version].if).toBe(
          "${{ inputs.mode == 'bump-and-publish' }}",
        );
        expect(steps[version].run).toContain(
          `${nx} release version "$SPECIFIER" --preid "$PREID" "\${flags[@]}"`,
        );
        expect(steps[push].if).toBe(
          "${{ inputs.mode == 'bump-and-publish' && !inputs.dry_run }}",
        );
        expect(steps[publish].run).toContain(
          `${nx} release publish "\${flags[@]}"`,
        );
        expect(steps[credentials].env).toEqual({
          NPM_TOKEN: '${{ secrets.NPM_TOKEN }}',
        });
        expect(steps[credentials].run).toContain(
          '//registry.npmjs.org/:_authToken=$NPM_TOKEN',
        );
        expect(steps[credentials].run).toContain('npm@^11.5.1');
        expect(steps[credentials].run?.includes('YARN_NPM_AUTH_TOKEN')).toBe(
          packageManager === 'yarn',
        );
        expect(steps[credentials].run?.includes('NPM_CONFIG_TOKEN')).toBe(
          packageManager === 'bun',
        );
        for (const step of steps) {
          if (!step.run) continue;
          execFileSync('bash', ['-n'], { input: step.run, stdio: 'pipe' });
        }
      },
    );

    it('runs the release modes against a fake Nx, git and npm', async () => {
      addPublishableKit(tree);
      await workspaceInitGenerator(tree, {
        only: 'release',
        packageManager: 'pnpm',
        yes: true,
      });
      const { steps } = releaseSteps(tree);
      const scripts = Object.fromEntries(
        steps.flatMap((step) =>
          step.name && step.run ? [[step.name, step.run]] : [],
        ),
      );
      const root = mkdtempSync(join(tmpdir(), 'megamono-release-workflow-'));
      try {
        const bin = join(root, 'bin');
        mkdirSync(bin);
        for (const tool of ['pnpm', 'git']) {
          writeFileSync(
            join(bin, tool),
            `#!/bin/sh\nprintf '%s\\n' "${tool} $*" >> "${join(root, 'calls.log')}"\n`,
          );
          chmodSync(join(bin, tool), 0o755);
        }
        writeFileSync(join(bin, 'npm'), '#!/bin/sh\necho 11.6.2\n');
        chmodSync(join(bin, 'npm'), 0o755);
        const run = (
          name: string,
          env: Record<string, string>,
        ): { status: number; log: string; stderr: string } => {
          rmSync(join(root, 'calls.log'), { force: true });
          let status = 0;
          let stderr = '';
          try {
            execFileSync('bash', ['-e', '-c', scripts[name]], {
              cwd: root,
              env: {
                PATH: `${bin}:${process.env.PATH}`,
                HOME: root,
                GITHUB_ENV: join(root, 'github.env'),
                GITHUB_REF_TYPE: 'branch',
                GITHUB_REF_NAME: 'main',
                SPECIFIER: 'prerelease',
                PREID: 'next',
                DIST_TAG: 'next',
                DRY_RUN: 'false',
                ...env,
              },
              stdio: 'pipe',
            });
          } catch (error) {
            const failure = error as { status: number; stderr: Buffer };
            status = failure.status;
            stderr = failure.stderr.toString();
          }
          let log = '';
          try {
            log = readFileSync(join(root, 'calls.log'), 'utf8');
          } catch {
            // Nothing ran.
          }
          return { status, log, stderr };
        };

        // A hostile specifier stays a single argument instead of running.
        const hostile = run('Version packages', {
          SPECIFIER: 'prerelease"; touch pwned; echo "',
        });
        expect(hostile.status).toBe(0);
        expect(hostile.log).toBe(
          'pnpm exec nx release version prerelease"; touch pwned; echo " --preid next --git-commit --git-tag\n',
        );
        expect(run('Version packages', { DRY_RUN: 'true' }).log).toContain(
          '--git-tag --dry-run',
        );
        const detached = run('Version packages', {
          GITHUB_REF_TYPE: 'tag',
          GITHUB_REF_NAME: 'v1.0.0',
        });
        expect(detached.status).toBe(1);
        expect(detached.stderr).toContain('run it from a branch');
        expect(run('Push the release commit and tags', {}).log).toBe(
          'git push --follow-tags origin HEAD:refs/heads/main\n',
        );

        expect(run('Configure registry credentials', {}).status).toBe(0);
        expect(() => readFileSync(join(root, '.npmrc'), 'utf8')).toThrow();
        expect(
          run('Configure registry credentials', { NPM_TOKEN: 'npm_secret' })
            .status,
        ).toBe(0);
        expect(readFileSync(join(root, '.npmrc'), 'utf8')).toBe(
          '//registry.npmjs.org/:_authToken=npm_secret\n',
        );

        expect(run('Publish packages', {}).log).toBe(
          'pnpm exec nx release publish --tag next\n',
        );
        expect(run('Publish packages', { DRY_RUN: 'true' }).log).toBe(
          'pnpm exec nx release publish --tag next --dry-run\n',
        );
        expect(() => readFileSync(join(root, 'pwned'))).toThrow();
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });

    it('upgrades an unmodified next.0 release workflow and leaves an ejected one alone', async () => {
      addPublishableKit(tree);
      await workspaceInitGenerator(tree, {
        only: 'release',
        packageManager: 'pnpm',
        yes: true,
      });
      const current =
        tree.read('.github/workflows/megamono-release.yml', 'utf8') ?? '';
      const previous = current
        .replace('  id-token: write\n', '')
        .replace(/\n {6}- name: Configure registry credentials[\s\S]*$/, '\n');
      const previousHash = hashArtifactBytes(previous);
      const install = (state: 'managed' | 'ejected') => {
        const registry = readJson(tree, '.megamono/artifacts.json');
        registry.artifacts = registry.artifacts.map(
          (artifact: { id: string }) =>
            artifact.id === 'release.workflow'
              ? {
                  ...artifact,
                  sourceVersion: '0.1.0-next.0',
                  templateHash: previousHash,
                  installedHash: previousHash,
                  state,
                }
              : artifact,
        );
        tree.write(
          '.megamono/artifacts.json',
          `${JSON.stringify(registry, null, 2)}\n`,
        );
        tree.write('.github/workflows/megamono-release.yml', previous);
      };
      const entry = () =>
        readJson(tree, '.megamono/artifacts.json').artifacts.find(
          ({ id }: { id: string }) => id === 'release.workflow',
        );

      install('managed');
      await workspaceInitGenerator(tree, {
        only: 'release',
        packageManager: 'pnpm',
        yes: true,
      });
      expect(tree.read('.github/workflows/megamono-release.yml', 'utf8')).toBe(
        current,
      );
      expect(entry()).toMatchObject({
        state: 'managed',
        installedHash: hashArtifactBytes(current),
        templateHash: hashArtifactBytes(current),
      });

      install('ejected');
      await workspaceInitGenerator(tree, {
        only: 'release',
        packageManager: 'pnpm',
        yes: true,
      });
      expect(tree.read('.github/workflows/megamono-release.yml', 'utf8')).toBe(
        previous,
      );
      expect(entry()).toMatchObject({
        state: 'ejected',
        installedHash: previousHash,
      });
    });
  });

  it('defers release artifacts when no publishable libraries exist', async () => {
    await workspaceInitGenerator(tree, {
      only: 'release',
      packageManager: 'npm',
      yes: true,
    });

    expect(tree.exists('.github/workflows/megamono-release.yml')).toBe(false);
    expect(tree.exists('.megamono/publish-yalc.mjs')).toBe(false);
    expect(readJson(tree, 'megamono.json').adoption.reductions).toContainEqual({
      module: 'release',
      capability: 'package-publishing',
      reason: expect.stringContaining('No publishable library'),
    });
  });

  // setup-node takes the runner's cached Node when it matches, and that one can
  // be a version megamono:check rejects.
  it.each([
    ['no pin', {}, undefined, '26', true],
    ['an engines range', {}, '>=22', '>=22', true],
    ['a major in .nvmrc', { '.nvmrc': '24\n' }, undefined, '24', true],
    ['an alias in .nvmrc', { '.nvmrc': 'lts/*\n' }, undefined, 'lts/*', true],
    [
      'a range in .node-version',
      { '.node-version': '^24.0.0\n' },
      undefined,
      '^24.0.0',
      true,
    ],
    ['an exact .nvmrc', { '.nvmrc': '24.24.0\n' }, '>=22', '24.24.0', false],
    [
      'an exact .nvmrc with a v',
      { '.nvmrc': 'v24.24.0\n' },
      undefined,
      'v24.24.0',
      false,
    ],
    [
      'an exact .node-version',
      { '.node-version': '24.24.0\n' },
      undefined,
      '24.24.0',
      false,
    ],
    ['an exact engines.node', {}, '24.24.0', '24.24.0', false],
  ] as const)(
    'asks every generated workflow for the newest matching Node with %s',
    async (_, files, engine, version, latest) => {
      for (const [path, content] of Object.entries(files))
        tree.write(path, content);
      updateJson(tree, 'package.json', (manifest) => ({
        ...manifest,
        ...(engine ? { engines: { node: engine } } : {}),
        devDependencies: { ...manifest.devDependencies, nx: '23.3.1' },
      }));
      addProjectConfiguration(tree, 'core', {
        root: 'packages/core',
        projectType: 'library',
        tags: ['publishable:true'],
      });
      tree.write(
        'packages/core/package.json',
        JSON.stringify({ name: '@acme/core', version: '0.0.0' }),
      );
      await workspaceInitGenerator(tree, {
        only: 'ci,health,release',
        packageManager: 'npm',
        yes: true,
      });
      const setups = tree
        .children('.github/workflows')
        .flatMap((name) =>
          Object.values(
            parseYaml(tree.read(`.github/workflows/${name}`, 'utf8') ?? '')
              .jobs as Record<
              string,
              { steps?: { uses?: string; with?: Record<string, unknown> }[] }
            >,
          ).flatMap((job) =>
            (job.steps ?? [])
              .filter(({ uses }) => uses?.startsWith('actions/setup-node@'))
              .map((step) => ({ name, with: step.with })),
          ),
        );
      expect(new Set(setups.map(({ name }) => name)).size).toBe(3);
      for (const { with: inputs } of setups) {
        expect(inputs?.['node-version']).toBe(version);
        expect(inputs?.['check-latest']).toBe(latest ? true : undefined);
      }
    },
  );

  it('adapts target metadata and CI toolchains for a legacy Nx workspace', async () => {
    tree.write(
      'package.json',
      JSON.stringify({
        packageManager: 'npm@9.8.1',
        engines: { node: '>=18.18 <21' },
        devDependencies: { nx: '17.1.2', typescript: '5.2.2' },
      }),
    );

    await workspaceInitGenerator(tree, {
      only: 'ci',
      packageManager: 'npm',
      yes: true,
    });

    expect(
      readProjectConfiguration(tree, 'megamono').targets?.import,
    ).not.toHaveProperty('parallelism');
    expect(tree.read('.github/workflows/megamono-ci.yml', 'utf8')).toContain(
      "node-version: '>=18.18 <21'",
    );
    expect(readJson(tree, 'package.json').packageManager).toBe('npm@9.8.1');
  });

  it('retains legacy ESLint and records reduced rule wiring', async () => {
    tree.write(
      '.eslintrc.json',
      JSON.stringify({ root: true, extends: ['plugin:@nx/typescript'] }),
    );

    await workspaceInitGenerator(tree, { only: 'lint', yes: true });

    expect(tree.exists('eslint.config.mjs')).toBe(false);
    expect(readJson(tree, 'megamono.json').adoption.reductions).toContainEqual({
      module: 'lint',
      capability: 'eslint-rule-wiring',
      reason: expect.stringContaining('.eslintrc.json'),
    });
    expect(readJson(tree, '.megamono/artifacts.json').artifacts).not.toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: 'lint.eslint-config-file' }),
      ]),
    );
  });

  it('requires explicit module input without an interactive terminal', async () => {
    const changes = tree.listChanges();

    await expect(
      workspaceInitGenerator(tree, { interactive: false }),
    ).rejects.toMatchObject({
      diagnosticCode: 'workspace-init-decision-required',
      exitCode: 4,
      message: expect.stringContaining('--only'),
    });
    expect(tree.listChanges()).toEqual(changes);
  });

  it('writes the same completion summary only when a safe report is requested', async () => {
    await workspaceInitGenerator(tree, {
      only: 'health',
      packageManager: 'npm',
      yes: true,
      report: '.megamono/init-report.md',
    });

    const report = tree.read('.megamono/init-report.md', 'utf8') ?? '';
    expect(report).toContain('# Megamono workspace initialization complete');
    expect(report).toContain('`npm exec nx -- run megamono:health`');

    const invalidTree = createTreeWithEmptyWorkspace();
    const changes = invalidTree.listChanges();
    await expect(
      workspaceInitGenerator(invalidTree, {
        only: 'health',
        yes: true,
        report: '../outside.md',
      }),
    ).rejects.toMatchObject({
      diagnosticCode: 'workspace-init-options',
      exitCode: 2,
    });
    expect(invalidTree.listChanges()).toEqual(changes);
  });

  it('refuses a malformed partial initialization', async () => {
    tree.write('megamono.json', '{}');
    await expect(workspaceInitGenerator(tree, options)).rejects.toThrow(
      'is invalid',
    );
  });

  it('routes unknown configuration versions to migration guidance', async () => {
    tree.write('megamono.json', JSON.stringify({ version: 3 }));
    await expect(workspaceInitGenerator(tree, options)).rejects.toThrow(
      /Unsupported Megamono configuration version 3.*configuration migration/s,
    );
  });

  function planOf(planned: Tree): { dependencies: string[] } {
    return {
      dependencies: createWorkspaceInitPlan(planned, { only: 'lint' })
        .operations.map(({ target }) => target)
        .filter((target) => target.startsWith('package.json#devDependencies.'))
        .map((target) => target.replace('package.json#devDependencies.', ''))
        .filter((name) => NX_ESLINT_PACKAGES.includes(name)),
    };
  }

  it('adds a separator to an existing flat config without a trailing comma', async () => {
    tree.write(
      'eslint.config.mjs',
      `export default [
  {
    files: ['**/*.ts'],
    rules: {},
  }
];
`,
    );

    await workspaceInitGenerator(tree, options);

    const source = tree.read('eslint.config.mjs', 'utf8') ?? '';
    expect(source.indexOf('megamonoPlugin.createConfig')).toBeLessThan(
      source.indexOf('rules: {}'),
    );
  });

  it.each([false, true])(
    'adopts semicolon-free ESLint exports idempotently (trailing comma: %s)',
    async (comma) => {
      tree.write('.prettierrc', JSON.stringify({ semi: false }));
      tree.write(
        'eslint.config.mjs',
        `export\n default /* keep export */ [\n { files: ['**/*.ts'] }${comma ? ',' : ''} // keep entry\n]\nconst unrelated = ['keep me'];\n`,
      );
      await workspaceInitGenerator(tree, { only: 'lint', yes: true });
      const applied = tree.read('eslint.config.mjs', 'utf8') ?? '';
      expect(applied).toContain('// keep entry');
      expect(applied).toContain('/* keep export */');
      expect(
        applied.indexOf('megamonoPlugin.createConfig(megamonoConfig)'),
      ).toBeLessThan(applied.indexOf('const unrelated'));
      await workspaceInitGenerator(tree, { only: 'lint', yes: true });
      expect(tree.read('eslint.config.mjs', 'utf8')).toBe(applied);
    },
  );

  const refusal = (planned: Tree, given: WorkspaceInitGeneratorSchema) =>
    workspaceInitGenerator(planned, given).then(
      () => 'no refusal',
      (reason: Error) => reason.message,
    );

  it('says how to add the rules to a config it cannot edit, in an order that works', async () => {
    tree.write('eslint.config.mjs', 'export default antfu();\n');
    const before = tree.listChanges();
    expect(
      await refusal(tree, {
        only: 'docs,lint,health',
        defaultPlatform: 'web',
        docsRoot: "team's docs",
        yes: true,
        interactive: false,
      }),
    )
      .toBe(`workspace-init-conflict: Megamono can't edit eslint.config.mjs safely, so nothing was changed. To use its lint rules, add them yourself:

1. Set up everything else first, and commit it:

  megamono init --only=docs,health --defaultPlatform=web '--docsRoot=team'\\''s docs' --yes --interactive=false
  git add -A
  git commit -m "Adopt Megamono"

2. In eslint.config.mjs, change \`export default\` to \`const ownConfig =\`.

3. Add these lines at the top of eslint.config.mjs:

import megamonoConfig from './megamono.json' with { type: 'json' };
import megamonoPlugin from '@megamono/plugin/eslint';

4. Add these lines at the end of eslint.config.mjs. Your own rules come last, so they still win:

export default [
  megamonoPlugin.createConfig(megamonoConfig),
  await ownConfig,
].flat();

5. Commit that, then set up lint:

  git add -A
  git commit -m "Add Megamono's lint rules"
  megamono init --only=lint --defaultPlatform=web '--docsRoot=team'\\''s docs' --yes --interactive=false`);
    expect(tree.listChanges()).toEqual(before);
  });

  it.each([
    ['eslint.config.mjs', 'export default defineConfig([])'],
    ['eslint.config.mjs', 'let config = []; export default config'],
    ['eslint.config.mjs', 'export default [].concat([])'],
    ['eslint.config.mts', 'export default [] satisfies unknown[];\n'],
    ['eslint.config.cjs', 'module.exports = {}'],
  ])('leaves an unsupported %s alone: %s', async (path, source) => {
    tree.write(path, source);
    const before = tree.listChanges();
    const message = await refusal(tree, { only: 'lint', yes: true });
    const cjs = path.endsWith('.cjs');
    expect(message).toContain('nothing was changed');
    // Lint can't come first: the lines import megamono.json.
    expect(message).toContain('  megamono init --only=health --yes\n');
    expect(message).toContain(
      cjs ? 'change `module.exports =` to' : 'change `export default` to',
    );
    expect(message).toContain(
      cjs ? "require('@megamono/plugin/eslint')" : 'with { type:',
    );
    expect(message.includes('await')).toBe(!cjs);
    expect(tree.listChanges()).toEqual(before);
  });

  it.each(['', 'export default []; export default [];'])(
    'asks for one default export: %s',
    async (source) => {
      tree.write('eslint.config.mjs', source);
      const before = tree.listChanges();
      const message = await refusal(tree, { only: 'docs,lint', yes: true });
      expect(message).toContain("doesn't have one default export");
      expect(message).toContain('  megamono init --only=docs --yes');
      expect(tree.listChanges()).toEqual(before);
    },
  );

  it('leaves out the first step once megamono.json is there', async () => {
    await workspaceInitGenerator(tree, { only: 'docs', yes: true });
    tree.write('eslint.config.mjs', 'export default antfu();\n');
    const message = await refusal(tree, { only: 'docs,lint', yes: true });
    expect(message).toContain('1. In eslint.config.mjs, change');
    expect(message).not.toContain('--only=docs');
  });

  it.each([
    "import * as nx from '@nx/eslint-plugin';\nexport default [{ plugins: { '@nx': nx } }];\n",
    "export default [...compat.config({ plugins: ['@nx'] })];\n",
  ])('leaves a config whose own @nx plugin would clash: %s', async (source) => {
    tree.write('eslint.config.mjs', source);
    const before = tree.listChanges();
    await expect(
      workspaceInitGenerator(tree, { only: 'lint', yes: true }),
    ).rejects.toThrow('registers the @nx plugin');
    expect(tree.listChanges()).toEqual(before);
  });

  it.each([
    [
      'eslint.config.mjs',
      `import nx from '@nx/eslint-plugin';

const eslintConfig = [
  ...nx.configs['flat/base'],
  // keep this
  { rules: { 'no-console': 'error' } },
];

export default eslintConfig;
`,
    ],
    [
      'eslint.config.cjs',
      `const nx = require('@nx/eslint-plugin');

module.exports = [
  ...nx.configs['flat/base'],
  // keep this
  { rules: { 'no-console': 'error' } },
];
`,
    ],
    [
      'eslint.config.js',
      `import tseslint from 'typescript-eslint';

export default tseslint.config(
  ...tseslint.configs.recommended,
  // keep this
  { rules: { 'no-console': 'error' } },
);
`,
    ],
  ])(
    'wires the %s that exists, first, and changes nothing else',
    async (path, source) => {
      tree.write(path, source);
      await workspaceInitGenerator(tree, { only: 'lint', yes: true });
      const wired = tree.read(path, 'utf8') ?? '';
      const own = wired
        .replace(
          /\/\/ megamono eslint imports start[\s\S]*?imports end\n\n/,
          '',
        )
        .replace(
          /\n? *\/\/ megamono eslint rules start[\s\S]*?rules end\n/,
          '\n',
        );
      expect(own.replace(/\(\n+/g, '(\n').replace(/\[\n+/g, '[\n')).toBe(
        source,
      );
      expect(wired.indexOf('megamonoPlugin.createConfig')).toBeLessThan(
        wired.indexOf('...'),
      );
      expect(wired.includes('require(')).toBe(path.endsWith('.cjs'));
      expect(
        ['js', 'mjs', 'cjs']
          .map((extension) => `eslint.config.${extension}`)
          .filter((file) => tree.exists(file)),
      ).toEqual([path]);
      expect(
        readJson(tree, '.megamono/artifacts.json')
          .artifacts.filter(({ id }: { id: string }) =>
            id.startsWith('lint.eslint-'),
          )
          .map(({ target }: { target: string }) => target),
      ).toEqual([path, path]);
      await workspaceInitGenerator(tree, { only: 'lint', yes: true });
      expect(tree.read(path, 'utf8')).toBe(wired);
    },
  );

  it.each([
    [
      'eslint.config.mts',
      `import megamonoPlugin from '@megamono/plugin/eslint';
import megamonoConfig from './megamono.json' with { type: 'json' };
export default [megamonoPlugin.createConfig(megamonoConfig)];
`,
    ],
    [
      'eslint.config.mjs',
      `import megamono from '@megamono/plugin/eslint';
import config from './megamono.json' with { type: 'json' };
export default antfu({}, megamono.createConfig(config));
`,
    ],
  ])('accepts %s once the lines were added by hand', async (path, source) => {
    tree.write(path, source);
    await workspaceInitGenerator(tree, { only: 'lint', yes: true });
    expect(tree.read(path, 'utf8')).toBe(source);
    expect(tree.exists('eslint.config.mjs')).toBe(path === 'eslint.config.mjs');
  });

  it('gives a repository without ESLint a config that works, and its packages', async () => {
    const existing = createTreeWithEmptyWorkspace();
    for (const target of [tree, existing])
      target.write(
        'package.json',
        JSON.stringify({ devDependencies: { nx: '24.1.1' } }),
      );
    existing.write('eslint.config.mjs', 'export default [];\n');
    // Its own config stays; only the boundary rule's plugin is missing.
    expect(planOf(existing).dependencies).toEqual(['@nx/eslint-plugin']);

    const plan = planOf(tree);
    expect(plan.dependencies).toEqual([
      '@eslint/js',
      '@nx/eslint-plugin',
      'eslint',
      'eslint-config-prettier',
      'typescript-eslint',
    ]);
    await workspaceInitGenerator(tree, { only: 'lint', yes: true });
    const source = tree.read('eslint.config.mjs', 'utf8') ?? '';
    expect(source).toContain("import nx from '@nx/eslint-plugin';");
    expect(source).toContain("...nx.configs['flat/typescript'],");
    const { devDependencies } = readJson(tree, 'package.json');
    expect(Object.keys(devDependencies)).toEqual(
      expect.arrayContaining(plan.dependencies),
    );
  });

  it('preserves modified managed ESLint wiring', async () => {
    await workspaceInitGenerator(tree, { only: 'lint', yes: true });
    const customized = (tree.read('eslint.config.mjs', 'utf8') ?? '').replace(
      'megamonoPlugin.createConfig(megamonoConfig)',
      'megamonoPlugin.createConfig({ ...megamonoConfig })',
    );
    tree.write('eslint.config.mjs', customized);
    await formatFiles(tree);
    const formattedCustomization = tree.read('eslint.config.mjs', 'utf8');

    await workspaceInitGenerator(tree, { only: 'lint', yes: true });

    expect(tree.read('eslint.config.mjs', 'utf8')).toBe(formattedCustomization);
  });

  it('says how to own a section, also when its markers are gone', async () => {
    const init = () =>
      workspaceInitGenerator(tree, {
        only: 'agents',
        packageManager: 'pnpm',
        yes: true,
      });
    await init();
    const eject = (id: string) =>
      `pnpm exec nx g @megamono/plugin:workspace-eject --artifact=${id}.`;
    const sections = [
      ['.gitignore', 'core.gitignore'],
      ['AGENTS.md', 'agents.instructions'],
    ] as const;
    const whole = sections.map(([path]) => tree.read(path, 'utf8') ?? '');
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
    const said = (id: string) =>
      warn.mock.calls
        .map(([text]) => String(text))
        .find((text) => text.includes(eject(id)));
    try {
      for (const lost of [false, true]) {
        for (const [index, [path, id]] of sections.entries()) {
          const { startDelimiter } = readJson(
            tree,
            '.megamono/artifacts.json',
          ).artifacts.find((entry: { id: string }) => entry.id === id);
          tree.write(
            path,
            whole[index].replace(
              startDelimiter,
              lost ? '' : `${startDelimiter}\nOurs`,
            ),
          );
        }
        warn.mockClear();
        await init();
        for (const [, id] of sections) {
          expect(said(id)).toBeDefined();
          expect(said(id)?.includes('Restore the section from Git, with')).toBe(
            lost,
          );
        }
      }
    } finally {
      warn.mockRestore();
    }
  });

  it('updates pristine managed ESLint wiring from its installed hash', async () => {
    await workspaceInitGenerator(tree, { only: 'lint', yes: true });
    const oldBody = '\n  megamonoPlugin.createConfig({ ...megamonoConfig }),\n';
    const oldHash = hashArtifactBytes(oldBody);
    const source = tree.read('eslint.config.mjs', 'utf8') ?? '';
    tree.write(
      'eslint.config.mjs',
      source.replace(
        /(?<=\/\/ megamono eslint rules start)[\s\S]*?(?= {2}\/\/ megamono eslint rules end)/,
        oldBody,
      ),
    );
    const registry = readJson(tree, '.megamono/artifacts.json');
    registry.artifacts = registry.artifacts.map((artifact: { id: string }) =>
      artifact.id === 'lint.eslint-rules'
        ? {
            ...artifact,
            sourceVersion: '0.0.0-old',
            templateHash: oldHash,
            installedHash: oldHash,
          }
        : artifact,
    );
    tree.write('.megamono/artifacts.json', JSON.stringify(registry));

    await workspaceInitGenerator(tree, { only: 'lint', yes: true });

    expect(tree.read('eslint.config.mjs', 'utf8')).toContain(
      'megamonoPlugin.createConfig(megamonoConfig)',
    );
    const updated = readJson(tree, '.megamono/artifacts.json').artifacts.find(
      ({ id }: { id: string }) => id === 'lint.eslint-rules',
    );
    expect(updated.installedHash).not.toBe(oldHash);
    expect(updated.installedHash).toBe(updated.templateHash);
  });

  it.each(['managed', 'modified', 'ejected'] as const)(
    'upgrades old check inputs only with intact ownership (%s)',
    async (ownership) => {
      await workspaceInitGenerator(tree, { only: 'lint', yes: true });
      const project = readProjectConfiguration(tree, 'megamono');
      expect(project.targets?.check?.cache).toBe(false);
      updateProjectConfiguration(tree, 'megamono', {
        ...project,
        targets: {
          ...project.targets,
          check: {
            ...project.targets?.check,
            inputs: ['{workspaceRoot}/package-lock.json', 'customInput'],
            cache: true,
            options: { skipDocs: true },
          },
          'custom-release': {
            executor: 'nx:run-commands',
            options: { command: 'echo reviewed' },
            cache: false,
          },
        },
      });
      await formatFiles(tree);
      const before = tree.read('.megamono/project.json', 'utf8');
      const registry = readJson(tree, '.megamono/artifacts.json');
      registry.artifacts = registry.artifacts.map((artifact: { id: string }) =>
        artifact.id === 'core.project'
          ? {
              ...artifact,
              ...(ownership !== 'modified'
                ? {
                    installedHash: hashArtifactBytes(before ?? ''),
                    templateHash: hashArtifactBytes(before ?? ''),
                  }
                : {}),
              ...(ownership === 'ejected' ? { state: 'ejected' } : {}),
            }
          : artifact,
      );
      tree.write('.megamono/artifacts.json', JSON.stringify(registry));
      await workspaceInitGenerator(tree, { only: 'lint', yes: true });
      const after = readProjectConfiguration(tree, 'megamono');
      expect(after.targets?.['custom-release']).toEqual({
        executor: 'nx:run-commands',
        options: { command: 'echo reviewed' },
        cache: false,
      });
      expect(after.targets?.check?.options).toEqual({ skipDocs: true });
      if (ownership === 'managed') {
        expect(after.targets?.check?.cache).toBe(false);
        expect(after.targets?.check?.inputs).toEqual(
          expect.arrayContaining([
            'customInput',
            '{workspaceRoot}/pnpm-lock.yaml',
            '{workspaceRoot}/npm-shrinkwrap.json',
            { env: 'CI' },
          ]),
        );
        const updated = tree.read('.megamono/project.json', 'utf8');
        await workspaceInitGenerator(tree, { only: 'lint', yes: true });
        expect(tree.read('.megamono/project.json', 'utf8')).toBe(updated);
      } else expect(tree.read('.megamono/project.json', 'utf8')).toBe(before);
    },
  );

  it('does not reclaim ejected ESLint wiring', async () => {
    await workspaceInitGenerator(tree, { only: 'lint', yes: true });
    await workspaceEjectGenerator(tree, { artifact: 'lint.eslint-rules' });
    const customized = (tree.read('eslint.config.mjs', 'utf8') ?? '').replace(
      'megamonoPlugin.createConfig(megamonoConfig)',
      'megamonoPlugin.createConfig({ ...megamonoConfig })',
    );
    tree.write('eslint.config.mjs', customized);
    await formatFiles(tree);
    const formattedCustomization = tree.read('eslint.config.mjs', 'utf8');

    await workspaceInitGenerator(tree, { only: 'lint', yes: true });

    expect(tree.read('eslint.config.mjs', 'utf8')).toBe(formattedCustomization);
    expect(
      readJson(tree, '.megamono/artifacts.json').artifacts.find(
        ({ id }: { id: string }) => id === 'lint.eslint-rules',
      ).state,
    ).toBe('ejected');
  });

  it('refuses unregistered ESLint ownership delimiters before mutation', async () => {
    tree.write(
      'eslint.config.mjs',
      `// megamono eslint imports start
import megamonoConfig from './megamono.json' with { type: 'json' };
import megamonoPlugin from '@megamono/plugin/eslint';
// megamono eslint imports end

export default [];
`,
    );
    const changes = tree.listChanges();

    await expect(
      workspaceInitGenerator(tree, { only: 'lint', yes: true }),
    ).rejects.toMatchObject({
      diagnosticCode: 'workspace-init-conflict',
      exitCode: 3,
    });
    expect(tree.listChanges()).toEqual(changes);
  });

  it('migrates legacy ESLint markers into registered managed sections', async () => {
    tree.write(
      'eslint.config.mjs',
      `// megamono eslint imports
import megamonoConfig from './megamono.json' with { type: 'json' };
import megamonoPlugin from '@megamono/plugin/eslint';

export default [
  // megamono eslint rules
  megamonoPlugin.createConfig(megamonoConfig),
];
`,
    );

    await workspaceInitGenerator(tree, { only: 'lint', yes: true });

    const source = tree.read('eslint.config.mjs', 'utf8') ?? '';
    expect(source).toContain('// megamono eslint imports start');
    expect(source).toContain('// megamono eslint rules end');
    expect(readJson(tree, '.megamono/artifacts.json').artifacts).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: 'lint.eslint-imports' }),
        expect.objectContaining({ id: 'lint.eslint-rules' }),
      ]),
    );
  });

  it('is a no-op when rerun with the same options', async () => {
    await workspaceInitGenerator(tree, options);
    const changesAfterFirstRun = tree.listChanges();
    await workspaceInitGenerator(tree, options);
    expect(tree.listChanges()).toEqual(changesAfterFirstRun);
  });

  it('preserves a modified managed project configuration', async () => {
    await workspaceInitGenerator(tree, options);
    const project = readProjectConfiguration(tree, 'megamono');
    const targets = Object.fromEntries(
      Object.entries(project.targets ?? {}).filter(
        ([name]) => name !== 'import',
      ),
    );
    updateProjectConfiguration(tree, 'megamono', { ...project, targets });

    await workspaceInitGenerator(tree, options);

    expect(readProjectConfiguration(tree, 'megamono').targets?.import).toBe(
      undefined,
    );
  });

  const TIDY = {
    executor: '@megamono/plugin:tidy',
    cache: false,
    parallelism: false,
  };

  it('gives a new workspace the tidy target', async () => {
    await workspaceInitGenerator(tree, options);
    expect(readProjectConfiguration(tree, 'megamono').targets?.tidy).toEqual(
      TIDY,
    );
  });

  it.each([
    ['adds the tidy target to a workspace from before it', undefined, TIDY],
    [
      "keeps a repository's own tidy target",
      { executor: 'nx:noop' },
      { executor: 'nx:noop' },
    ],
  ])('%s', async (_, before, after) => {
    await workspaceInitGenerator(tree, options);
    const path = '.megamono/project.json';
    updateJson(tree, path, (project) => {
      delete project.targets.tidy;
      if (before) project.targets.tidy = before;
      return project;
    });
    const hash = hashArtifactBytes(tree.read(path) ?? '');
    updateJson(tree, '.megamono/artifacts.json', (registry) => {
      const entry = registry.artifacts.find(
        ({ id }: { id: string }) => id === 'core.project',
      );
      entry.templateHash = entry.installedHash = hash;
      return registry;
    });
    await workspaceInitGenerator(tree, options);
    expect(readProjectConfiguration(tree, 'megamono').targets?.tidy).toEqual(
      after,
    );
  });

  it('preserves an edited managed skill on rerun', async () => {
    await workspaceInitGenerator(tree, options);
    const path = '.agents/skills/structure-review/SKILL.md';
    tree.write(path, `${tree.read(path, 'utf8')}Repository customization.\n`);
    const source = tree.read(path, 'utf8');

    await workspaceInitGenerator(tree, options);

    expect(tree.read(path, 'utf8')).toBe(source);
  });

  it('requires a resolution for an evidence-free project and applies it consistently', async () => {
    addProjectConfiguration(tree, 'root-app', {
      root: '.',
      targets: {},
    });
    tree.write(
      '.megamono-adoption.json',
      JSON.stringify({
        projects: { 'root-app': { type: 'app', platform: 'node' } },
      }),
    );
    await workspaceInitGenerator(tree, {
      ...options,
      adoptionMap: '.megamono-adoption.json',
    });
    expect(readProjectConfiguration(tree, 'root-app').tags).toEqual([
      'platform:node',
      'scope:shared',
      'type:app',
      'visibility:internal',
    ]);
    expect(readJson(tree, 'megamono.json').conventions.rules).toEqual(
      expect.objectContaining({
        'module-boundaries': { severity: 'warning' },
        'require-tags': { severity: 'warning' },
      }),
    );
    expect(readJson(tree, 'megamono.json').adoption.ratchets).toContainEqual({
      rule: 'require-tags',
      initialCount: 4,
      targetSeverity: 'error',
    });
  });

  it('keeps fresh bootstrap structural rules at their default severity', async () => {
    addProjectConfiguration(tree, 'web', {
      root: 'apps/web',
      projectType: 'application',
      targets: {},
    });

    await workspaceInitGenerator(tree, {
      only: 'lint',
      yes: true,
      bootstrap: true,
      defaultPlatform: 'web',
    });

    expect(readJson(tree, 'megamono.json').conventions.rules).toEqual({});
    expect(readJson(tree, 'megamono.json').adoption.ratchets).toEqual([]);
  });

  it('adds lint to an explicit v2 config without capturing debt or promoting severity', async () => {
    tree.write(
      'megamono.json',
      JSON.stringify({ ...DEFAULT_MEGAMONO_CONFIG, version: 2 }),
    );
    addProjectConfiguration(tree, 'web', {
      root: 'apps/web',
      projectType: 'application',
      targets: {},
    });
    await workspaceInitGenerator(tree, {
      only: 'lint',
      yes: true,
      defaultPlatform: 'web',
    });
    const config = readJson(tree, 'megamono.json');
    expect(config.version).toBe(2);
    expect(config.adoption.ratchets).toEqual([]);
    expect(config.adoption.warningBaseline).toBeUndefined();
    expect(config.conventions.boundaryAllowances).toBeUndefined();
    expect(config.conventions.rules).toEqual({});
    expect(tree.read('eslint.config.mjs', 'utf8')).toContain(
      'megamonoPlugin.withBoundaryAllowances(',
    );
  });

  it('preserves every reviewed v2 policy and nonstructural ratchet on repeated init', async () => {
    const classification = {
      dependencyKind: 'implicit',
      source: { kind: 'lib', tags: ['scope:shared', 'type:util'] },
      target: { kind: 'lib', tags: ['scope:billing', 'type:ui'] },
    };
    const allowance = {
      source: 'legacy',
      target: 'ui',
      constraint: 'module-boundaries:type-direction',
      classification,
      rationale: 'Reviewed composition edge',
      decision: 'decision-20261105-composition',
    };
    const baseline = {
      identityVersion: 1,
      rules: ['module-boundaries'],
      entries: [
        {
          identity: {
            rule: 'module-boundaries',
            constraint: 'module-boundaries:scope-direction',
            source: 'legacy',
            target: 'ui',
            classification,
          },
          reason: 'Scoped migration debt',
          reviewReference: 'review:27',
          revision: 'a'.repeat(40),
        },
      ],
    };
    const ratchets = [
      { rule: 'no-bare-jsx-strings', initialCount: 7, targetSeverity: 'error' },
    ];
    tree.write(
      'megamono.json',
      JSON.stringify({
        ...DEFAULT_MEGAMONO_CONFIG,
        version: 2,
        conventions: {
          ...DEFAULT_MEGAMONO_CONFIG.conventions,
          boundaryAllowances: [allowance],
          rules: { 'module-boundaries': { severity: 'warning' } },
        },
        adoption: {
          ...DEFAULT_MEGAMONO_CONFIG.adoption,
          warningBaseline: baseline,
          ratchets,
        },
      }),
    );
    addProjectConfiguration(tree, 'legacy', {
      root: 'libs/legacy',
      projectType: 'library',
      tags: classification.source.tags,
      targets: {},
    });
    addProjectConfiguration(tree, 'ui', {
      root: 'libs/ui',
      projectType: 'library',
      tags: classification.target.tags,
      targets: {},
    });
    await workspaceInitGenerator(tree, { only: 'lint', yes: true });
    const first = tree.read('eslint.config.mjs', 'utf8');
    await workspaceInitGenerator(tree, { only: 'lint', yes: true });
    const config = readJson(tree, 'megamono.json');
    expect(config.adoption.ratchets).toEqual(ratchets);
    expect(config.adoption.warningBaseline).toEqual(baseline);
    expect(config.conventions.boundaryAllowances).toEqual([allowance]);
    expect(config.conventions.rules).toEqual({
      'module-boundaries': { severity: 'warning' },
    });
    expect(tree.read('eslint.config.mjs', 'utf8')).toBe(first);
    expect((first?.match(/withBoundaryAllowances/g) ?? []).length).toBe(1);
  });

  it('seeds explicitly selected repository-owned Node pin files', async () => {
    await workspaceInitGenerator(tree, {
      only: 'agents',
      yes: true,
      bootstrap: true,
      toolchainPin: 'both',
      toolchainNode: '22.24.0',
    });

    expect(tree.read('.nvmrc', 'utf8')).toBe('22.24.0\n');
    expect(tree.read('.node-version', 'utf8')).toBe('22.24.0\n');
  });

  it('tags adopted apps with their type only where it is clear', async () => {
    const add = (
      name: string,
      root: string,
      files: Record<string, string>,
      tags: string[] = [],
      projectType: 'application' | 'library' = 'application',
    ) => {
      addProjectConfiguration(tree, name, {
        root,
        projectType,
        tags,
        targets: {},
      });
      for (const [path, content] of Object.entries(files))
        tree.write(`${root}/${path}`, content);
    };
    const next = { 'next.config.js': 'module.exports = {};' };
    add('web', 'apps/web', next);
    add('portal', 'apps/portal', next);
    add('site', 'apps/site', next, ['app:web']);
    add('site-e2e', 'apps/site-e2e', { 'playwright.config.ts': '' });
    add('ui', 'libs/ui', {}, [], 'library');
    const appTags = () =>
      Object.fromEntries(
        ['web', 'portal', 'site', 'site-e2e', 'ui'].map((name) => [
          name,
          (readProjectConfiguration(tree, name).tags ?? []).filter((tag) =>
            tag.startsWith('app:'),
          ),
        ]),
      );
    const info = vi.spyOn(logger, 'info').mockImplementation(() => undefined);
    const adopt = { ...options, defaultPlatform: 'web' } as const;
    try {
      await workspaceInitGenerator(tree, { ...adopt, dryRun: true });
      const planned = info.mock.calls
        .flat()
        .join('\n')
        .split('\n')
        .filter((line) => line.includes('Add missing tags'))
        .filter((line) => line.includes('app:'));
      expect(planned).toHaveLength(1);
      expect(planned[0]).toMatch(/nx-project:web#tags.*\bapp:web\b/);
    } finally {
      info.mockRestore();
    }

    await workspaceInitGenerator(tree, adopt);
    const expected = {
      web: ['app:web'],
      portal: [],
      site: ['app:web'],
      'site-e2e': [],
      ui: [],
    };
    expect(appTags()).toEqual(expected);
    await workspaceInitGenerator(tree, adopt);
    expect(appTags()).toEqual(expected);
  });

  it('emits only the configured platform jobs and toolchains', async () => {
    addProjectConfiguration(tree, 'apple-app', {
      root: 'apps/apple',
      projectType: 'application',
      tags: [
        'platform:apple',
        'scope:product',
        'type:app',
        'visibility:internal',
      ],
      targets: {},
    });
    addProjectConfiguration(tree, 'rust-app', {
      root: 'apps/desktop',
      projectType: 'application',
      tags: [
        'platform:rust',
        'scope:product',
        'type:app',
        'visibility:internal',
      ],
      targets: {},
    });

    await workspaceInitGenerator(tree, options);

    const ci = tree.read('.github/workflows/megamono-ci.yml', 'utf8');
    expect(ci).toContain('runs-on: ubuntu-latest');
    expect(ci).toContain('uses: dtolnay/rust-toolchain@stable');
    expect(ci).toContain('runs-on: macos-latest');
    expect(ci).toContain('xcodebuild -downloadComponent MetalToolchain');
    expect(ci).toContain("--exclude='*,!tag:platform:apple'");
    expect(ci).not.toContain('shivammathur/setup-php');
  });

  it('includes declared inferred platforms when selecting CI toolchains', async () => {
    addProjectConfiguration(tree, 'tooling', {
      root: 'tools',
      projectType: 'library',
      tags: ['platform:node', 'scope:shared', 'type:util'],
    });
    tree.write(
      'apps/desktop/src-tauri/Cargo.toml',
      '[package]\nname = "desktop"\nversion = "0.1.0"\n',
    );

    await workspaceInitGenerator(tree, {
      only: 'ci,inference',
      yes: true,
      bootstrap: true,
      platforms: 'rust',
    });

    expect(readJson(tree, 'megamono.json').platforms).toEqual(['rust']);
    expect(tree.read('.github/workflows/megamono-ci.yml', 'utf8')).toContain(
      'uses: dtolnay/rust-toolchain@stable',
    );
  });

  it('includes a Linux JDK/SDK build job for Android-only workspaces', async () => {
    addProjectConfiguration(tree, 'reader', {
      root: 'apps/android',
      projectType: 'application',
      tags: [
        'platform:android',
        'scope:product',
        'type:app',
        'visibility:internal',
      ],
      targets: {},
    });
    await workspaceInitGenerator(tree, {
      only: 'ci',
      yes: true,
      bootstrap: true,
      defaultPlatform: 'android',
    });
    const workflow = tree.read('.github/workflows/megamono-ci.yml', 'utf8');
    expect(workflow).toContain('runs-on: ubuntu-latest');
    expect(workflow).toContain('actions/setup-java@v5');
    expect(workflow).toContain(
      'android-actions/setup-android@v3\n        with:\n          packages: platform-tools',
    );
    expect(workflow).toContain('java-version: 17');
    expect(workflow).toContain(
      'sdkmanager "platforms;android-36" "build-tools;35.0.0"',
    );
    expect(workflow).not.toContain('runs-on: macos-latest');
  });

  it('adopts independent module subsets without emitting unselected surfaces', async () => {
    await workspaceInitGenerator(tree, {
      only: 'agents,skills',
      yes: true,
    });

    expect(tree.exists('megamono.json')).toBe(true);
    expect(
      readProjectConfiguration(tree, 'megamono').targets?.check,
    ).toBeDefined();
    expect(tree.exists('AGENTS.md')).toBe(true);
    expect(tree.read('AGENTS.md', 'utf8')).toContain('docs/DESIGN.md');
    expect(tree.read('AGENTS.md', 'utf8')).not.toContain('docs/INDEX.md');
    expect(tree.exists('CLAUDE.md')).toBe(true);
    expect(tree.exists('docs/DESIGN.md')).toBe(true);
    expect(tree.exists('.agents/skills/structure-review/SKILL.md')).toBe(true);
    expect(tree.exists('content-collections.ts')).toBe(false);
    expect(tree.exists('docs/project.json')).toBe(false);
    expect(tree.exists('eslint.config.mjs')).toBe(false);
    expect(tree.exists('.github/workflows/megamono-ci.yml')).toBe(false);
    expect(tree.exists('.github/workflows/megamono-health.yml')).toBe(false);
    expect(readJson(tree, 'megamono.json').adoption.modules).toEqual([
      'agents',
      'skills',
    ]);
  });

  it('does not invoke documentation targets from CI when docs are not adopted', async () => {
    await workspaceInitGenerator(tree, {
      only: 'ci',
      ciMode: 'standalone',
      yes: true,
    });

    const ci = tree.read('.github/workflows/megamono-ci.yml', 'utf8') ?? '';
    expect(ci).toContain('affected -t lint typecheck test build');
    expect(ci).not.toContain('megamono-docs:validate');
  });

  it('keeps health useful without docs and records its reductions', async () => {
    await workspaceInitGenerator(tree, {
      only: 'health',
      packageManager: 'npm',
      yes: true,
    });

    expect(
      readProjectConfiguration(tree, 'megamono').targets?.health?.executor,
    ).toBe('@megamono/plugin:health');
    expect(
      tree.read('.github/workflows/megamono-health.yml', 'utf8'),
    ).toContain('npm exec nx -- run megamono:health');
    expect(tree.exists('content-collections.ts')).toBe(false);
    expect(readJson(tree, 'megamono.json').adoption.reductions).toEqual([
      {
        module: 'health',
        capability: 'spec-drift',
        reason: 'The docs module is not selected.',
      },
      {
        module: 'health',
        capability: 'stale-plans',
        reason: 'The docs module is not selected.',
      },
    ]);
  });

  it('always preserves an existing general-purpose CI workflow', async () => {
    const repositoryCi = 'name: Repository CI\njobs: {}\n';
    tree.write('.github/workflows/ci.yml', repositoryCi);

    await workspaceInitGenerator(tree, { only: 'ci', yes: true });

    expect(tree.read('.github/workflows/ci.yml', 'utf8')).toBe(repositoryCi);
    expect(tree.read('.github/workflows/megamono-ci.yml', 'utf8')).toContain(
      'nrwl/nx-set-shas@v5',
    );
  });

  it('adopts equivalent mature CI without adding a duplicate workflow', async () => {
    const repositoryCi =
      'jobs:\n  verify:\n    steps:\n      - run: pnpm exec nx run-many -t lint test build\n';
    tree.write('.github/workflows/repository-ci.yml', repositoryCi);

    await workspaceInitGenerator(tree, { only: 'ci', yes: true });

    expect(tree.read('.github/workflows/repository-ci.yml', 'utf8')).toBe(
      repositoryCi,
    );
    expect(tree.exists('.github/workflows/megamono-ci.yml')).toBe(false);
  });

  it('can add a bounded reusable workflow beside repository-owned CI', async () => {
    tree.write(
      '.github/workflows/repository-ci.yml',
      'jobs:\n  verify:\n    steps:\n      - run: pnpm exec nx run-many -t lint test build\n',
    );

    await workspaceInitGenerator(tree, {
      only: 'ci',
      ciMode: 'reusable',
      yes: true,
    });

    const workflow = tree.read(
      '.github/workflows/megamono-ci-reusable.yml',
      'utf8',
    );
    expect(workflow).toContain('workflow_call:');
    expect(workflow).not.toContain('pull_request:');
    expect(workflow).not.toContain('branches: [main]');
  });

  it('refuses an occupied managed path before mutating the tree', async () => {
    tree.write('.github/workflows/megamono-ci.yml', 'repository workflow\n');
    const changes = tree.listChanges();

    await expect(
      workspaceInitGenerator(tree, { only: 'ci', yes: true }),
    ).rejects.toMatchObject({
      diagnosticCode: 'workspace-init-conflict',
      exitCode: 3,
    });
    expect(tree.listChanges()).toEqual(changes);
  });

  it('adds modules on a later run without requiring prior unselected modules', async () => {
    await workspaceInitGenerator(tree, { only: 'agents', yes: true });
    await workspaceInitGenerator(tree, { only: 'docs', yes: true });

    expect(tree.exists('AGENTS.md')).toBe(true);
    expect(tree.exists('content-collections.ts')).toBe(true);
    expect(readJson(tree, 'megamono.json').adoption.modules).toEqual([
      'docs',
      'agents',
    ]);
  });

  it('does not reclaim an ejected managed workflow on rerun', async () => {
    await workspaceInitGenerator(tree, { only: 'ci', yes: true });
    const registry = readJson(tree, '.megamono/artifacts.json');
    registry.artifacts = registry.artifacts.map(
      (artifact: { id: string; state: string }) =>
        artifact.id === 'ci.affected'
          ? { ...artifact, state: 'ejected' }
          : artifact,
    );
    tree.write(
      '.megamono/artifacts.json',
      `${JSON.stringify(registry, null, 2)}\n`,
    );
    tree.write(
      '.github/workflows/megamono-ci.yml',
      'repository-owned workflow\n',
    );

    await workspaceInitGenerator(tree, { only: 'ci', yes: true });

    expect(tree.read('.github/workflows/megamono-ci.yml', 'utf8')).toBe(
      'repository-owned workflow\n',
    );
    expect(
      readJson(tree, '.megamono/artifacts.json').artifacts.find(
        ({ id }: { id: string }) => id === 'ci.affected',
      ).state,
    ).toBe('ejected');
  });

  it('updates a pristine managed workflow from its recorded installed hash', async () => {
    await workspaceInitGenerator(tree, { only: 'ci', yes: true });
    const oldTemplate = 'name: Old Megamono CI\n';
    const oldHash = hashArtifactBytes(oldTemplate);
    const registry = readJson(tree, '.megamono/artifacts.json');
    registry.artifacts = registry.artifacts.map((artifact: { id: string }) =>
      artifact.id === 'ci.affected'
        ? {
            ...artifact,
            templateHash: oldHash,
            installedHash: oldHash,
            sourceVersion: '0.0.0-old',
          }
        : artifact,
    );
    tree.write('.megamono/artifacts.json', JSON.stringify(registry));
    tree.write('.github/workflows/megamono-ci.yml', oldTemplate);

    await workspaceInitGenerator(tree, { only: 'ci', yes: true });

    expect(tree.read('.github/workflows/megamono-ci.yml', 'utf8')).toContain(
      'nrwl/nx-set-shas@v5',
    );
    const updated = readJson(tree, '.megamono/artifacts.json').artifacts.find(
      ({ id }: { id: string }) => id === 'ci.affected',
    );
    expect(updated.installedHash).not.toBe(oldHash);
    expect(updated.installedHash).toBe(updated.templateHash);
  });

  it('preserves a modified managed workflow during an upgrade', async () => {
    await workspaceInitGenerator(tree, { only: 'ci', yes: true });
    const customized = `${tree.read('.github/workflows/megamono-ci.yml', 'utf8')}# repository customization\n`;
    tree.write('.github/workflows/megamono-ci.yml', customized);

    await workspaceInitGenerator(tree, { only: 'ci', yes: true });

    expect(tree.read('.github/workflows/megamono-ci.yml', 'utf8')).toBe(
      customized,
    );
  });

  /** Run with a terminal that can answer questions. */
  async function atTerminal(run: () => Promise<unknown>): Promise<void> {
    const streams = [process.stdin, process.stdout] as { isTTY?: boolean }[];
    const before = streams.map((stream) =>
      Object.getOwnPropertyDescriptor(stream, 'isTTY'),
    );
    for (const stream of streams)
      Object.defineProperty(stream, 'isTTY', {
        configurable: true,
        value: true,
      });
    try {
      await run();
    } finally {
      streams.forEach((stream, index) => {
        const descriptor = before[index];
        if (descriptor) Object.defineProperty(stream, 'isTTY', descriptor);
        else delete stream.isTTY;
      });
    }
  }

  it('recreates a missing managed artifact after guided confirmation', async () => {
    await workspaceInitGenerator(tree, { only: 'docs', yes: true });
    tree.delete('content-collections.ts');
    vi.mocked(prompt).mockResolvedValueOnce({ confirmed: true });
    await atTerminal(() => workspaceInitGenerator(tree, { only: 'docs' }));
    expect(tree.exists('content-collections.ts')).toBe(true);
  });

  describe('without a root tsconfig', () => {
    beforeEach(() => {
      tree.delete('tsconfig.base.json');
      tree.delete('tsconfig.json');
      vi.mocked(prompt).mockReset();
    });

    it.each([
      ['nothing but Nx', {}],
      [
        'only JavaScript',
        {
          'index.js': 'module.exports = 1;\n',
          'jsconfig.json': '{ "compilerOptions": { "checkJs": true } }\n',
        },
      ],
      [
        'no JavaScript',
        { 'go.mod': 'module acme\n', 'cmd/main.go': 'package main\n' },
      ],
      [
        'a TypeScript project of its own',
        { 'apps/web/tsconfig.json': '{ "compilerOptions": {} }\n' },
      ],
    ])('adopts every part in a repo with %s', async (_, files) => {
      for (const [path, content] of Object.entries(files))
        tree.write(path, content);
      const mapping = createWorkspaceInitPlan(tree, options).operations.filter(
        ({ target }) => target.includes('tsconfig'),
      );
      expect(mapping.map(({ action }) => action)).toEqual(['skip', 'skip']);

      await workspaceInitGenerator(tree, options);

      expect(
        readProjectConfiguration(tree, 'megamono-docs').targets?.index,
      ).toBeDefined();
      // Nothing changes how the repo's own code is checked.
      expect(tree.exists('tsconfig.base.json')).toBe(false);
      expect(tree.exists('tsconfig.json')).toBe(false);
      for (const [path, content] of Object.entries(files))
        expect(tree.read(path, 'utf8')).toBe(content);
    });

    it('adds the mapping to the root tsconfig that a repo has', async () => {
      tree.write('tsconfig.json', '{\n  // Ours\n  "include": ["src"],\n}\n');
      expect(
        createWorkspaceInitPlan(tree, options).operations.map(
          ({ target, action }) => [target, action],
        ),
      ).toContainEqual([
        'tsconfig.json#compilerOptions.paths.content-collections',
        'modify',
      ]);
      await workspaceInitGenerator(tree, options);
      expect(readJson(tree, 'tsconfig.json')).toMatchObject({
        include: ['src'],
        compilerOptions: {
          paths: {
            'content-collections': ['./.content-collections/index.js'],
          },
        },
      });
    });

    it.each([
      [
        '{ "compilerOptions": ',
        "tsconfig.json isn't valid JSON. Fix it first.",
      ],
      [
        '{ /* Ours */ "compilerOptions": { "paths": { "content-collections": ["./x.js"] } } }',
        'tsconfig.json already defines content-collections as ["./x.js"]',
      ],
    ])('refuses %s before it asks', async (source, message) => {
      tree.write('tsconfig.json', source);
      await atTerminal(() =>
        expect(workspaceInitGenerator(tree, { only: 'docs' })).rejects.toThrow(
          message,
        ),
      );
      expect(prompt).not.toHaveBeenCalled();
    });
  });

  it('finds a problem that the plan has no check for before it asks', async () => {
    vi.mocked(prompt).mockReset();
    // Only the step that writes the settings reads this option.
    const broken = { only: 'docs', ports: '{ "web": 99999999 }' };
    const before = tree.listChanges().map(({ path }) => path);
    await atTerminal(() =>
      expect(workspaceInitGenerator(tree, broken)).rejects.toThrow(/port/i),
    );
    expect(prompt).not.toHaveBeenCalled();
    await expect(
      workspaceInitGenerator(tree, { ...broken, dryRun: true }),
    ).rejects.toThrow(/port/i);
    expect(tree.listChanges().map(({ path }) => path)).toEqual(before);
  });

  it('updates only a pristine managed docs project', async () => {
    await workspaceInitGenerator(tree, { only: 'docs', yes: true });
    const oldProject = `${JSON.stringify({
      name: 'megamono-docs',
      root: 'docs',
      projectType: 'library',
      targets: {},
    })}\n`;
    const oldHash = hashArtifactBytes(oldProject);
    const registry = readJson(tree, '.megamono/artifacts.json');
    registry.artifacts = registry.artifacts.map((artifact: { id: string }) =>
      artifact.id === 'docs.project'
        ? {
            ...artifact,
            templateHash: oldHash,
            installedHash: oldHash,
            sourceVersion: '0.0.0-old',
          }
        : artifact,
    );
    tree.write('.megamono/artifacts.json', JSON.stringify(registry));
    tree.write('docs/project.json', oldProject);

    await workspaceInitGenerator(tree, { only: 'docs', yes: true });

    expect(readProjectConfiguration(tree, 'megamono-docs').targets).toEqual(
      expect.objectContaining({
        validate: expect.objectContaining({
          executor: '@megamono/plugin:docs-validate',
        }),
      }),
    );
    const updated = readJson(tree, '.megamono/artifacts.json').artifacts.find(
      ({ id }: { id: string }) => id === 'docs.project',
    );
    expect(updated.installedHash).not.toBe(oldHash);
    expect(updated.installedHash).toBe(updated.templateHash);
  });

  it('preserves a modified managed docs project', async () => {
    await workspaceInitGenerator(tree, { only: 'docs', yes: true });
    const customized = {
      ...readProjectConfiguration(tree, 'megamono-docs'),
      targets: {
        ...readProjectConfiguration(tree, 'megamono-docs').targets,
        custom: { executor: 'nx:noop' },
      },
    };
    updateProjectConfiguration(tree, 'megamono-docs', customized);
    await formatFiles(tree);
    const customizedSource = tree.read('docs/project.json', 'utf8');

    await workspaceInitGenerator(tree, { only: 'docs', yes: true });

    expect(tree.read('docs/project.json', 'utf8')).toBe(customizedSource);
  });

  it('updates only a pristine managed AGENTS section', async () => {
    tree.write('AGENTS.md', '# Repository-owned instructions\n');
    await workspaceInitGenerator(tree, { only: 'agents', yes: true });
    const oldBody = '\n## Old managed instructions\n';
    const oldHash = hashArtifactBytes(oldBody);
    const agents = tree.read('AGENTS.md', 'utf8') ?? '';
    tree.write(
      'AGENTS.md',
      agents.replace(
        /<!-- megamono instructions start -->[\s\S]*<!-- megamono instructions end -->/,
        `<!-- megamono instructions start -->${oldBody}<!-- megamono instructions end -->`,
      ),
    );
    const registry = readJson(tree, '.megamono/artifacts.json');
    registry.artifacts = registry.artifacts.map((artifact: { id: string }) =>
      artifact.id === 'agents.instructions'
        ? {
            ...artifact,
            templateHash: oldHash,
            installedHash: oldHash,
            sourceVersion: '0.0.0-old',
          }
        : artifact,
    );
    tree.write('.megamono/artifacts.json', JSON.stringify(registry));

    await workspaceInitGenerator(tree, { only: 'agents', yes: true });

    const updated = tree.read('AGENTS.md', 'utf8') ?? '';
    expect(updated).toContain('# Repository-owned instructions');
    expect(updated).toContain('## Working in this repository');
    expect(updated).not.toContain('## Old managed instructions');
  });

  it('preserves a modified managed AGENTS section', async () => {
    await workspaceInitGenerator(tree, { only: 'agents', yes: true });
    const customized = (tree.read('AGENTS.md', 'utf8') ?? '').replace(
      '## Working in this repository',
      '## How we work here',
    );
    expect(customized).toContain('## How we work here');
    tree.write('AGENTS.md', customized);

    await workspaceInitGenerator(tree, { only: 'agents', yes: true });

    expect(tree.read('AGENTS.md', 'utf8')).toBe(customized);
  });

  it('updates ignore entries without claiming surrounding content', async () => {
    tree.write('.gitignore', 'repository-cache/\n');
    await workspaceInitGenerator(tree, { only: 'ci', yes: true });
    await workspaceInitGenerator(tree, { only: 'health', yes: true });

    const source = tree.read('.gitignore', 'utf8') ?? '';
    expect(source).toContain('repository-cache/');
    expect(source).toContain('.megamono/health.json');
    expect(source.match(/# megamono ignore entries start/g)).toHaveLength(1);
  });

  describe('adding one module to an adopted workspace', () => {
    const everyModule =
      'docs,agents,ci,release,lint,skills,health,inference' as const;
    const managedFiles = [
      '.gitignore',
      '.prettierignore',
      '.github/workflows/megamono-ci.yml',
      '.github/workflows/megamono-health.yml',
      '.megamono/project.json',
      'docs/project.json',
      'megamono.json',
      'nx.json',
    ];
    const snapshot = () =>
      Object.fromEntries(
        managedFiles.map((path) => [path, tree.read(path, 'utf8')]),
      );

    beforeEach(async () => {
      addProjectConfiguration(tree, 'kit', {
        root: 'packages/kit',
        projectType: 'library',
        tags: ['platform:node', 'scope:acme', 'type:util'],
      });
      tree.write(
        'packages/kit/package.json',
        JSON.stringify({ name: '@acme/kit', version: '0.0.1' }),
      );
      tree.write('crates/tool/Cargo.toml', '[package]\nname = "tool"\n');
      tree.write('apps/mac/Package.swift', '// swift-tools-version: 6.2\n');
      await workspaceInitGenerator(tree, {
        only: everyModule,
        defaultScope: 'acme',
        yes: true,
      });
    });

    it.each(everyModule.split(','))(
      'keeps what the other modules wrote when adding %s',
      async (module) => {
        const before = snapshot();
        for (const entry of [
          '.content-collections/',
          '.megamono/health.json',
          '.yalc/',
          'yalc.lock',
        ])
          expect(before['.gitignore']).toContain(`${entry}\n`);
        expect(before['.github/workflows/megamono-ci.yml']).toContain(
          'dtolnay/rust-toolchain@stable',
        );
        expect(before['.github/workflows/megamono-ci.yml']).toContain(
          'runs-on: macos-latest',
        );

        for (let run = 0; run < 2; run += 1) {
          await workspaceInitGenerator(tree, {
            only: module,
            defaultScope: 'acme',
            yes: true,
          });
          expect(snapshot()).toEqual(before);
        }
      },
    );

    it('restores entries an earlier run dropped from an unmodified section', async () => {
      const complete = tree.read('.gitignore', 'utf8') ?? '';
      const dropped = complete
        .replace('.content-collections/\n', '')
        .replace('.megamono/health.json\n', '');
      tree.write('.gitignore', dropped);
      const start = '# megamono ignore entries start';
      const section = dropped.slice(
        dropped.indexOf(start) + start.length,
        dropped.indexOf('# megamono ignore entries end'),
      );
      const registry = readJson(tree, '.megamono/artifacts.json');
      registry.artifacts.find(
        ({ id }: { id: string }) => id === 'core.gitignore',
      ).installedHash = hashArtifactBytes(section);
      tree.write('.megamono/artifacts.json', JSON.stringify(registry));

      await workspaceInitGenerator(tree, { only: 'inference', yes: true });

      expect(tree.read('.gitignore', 'utf8')).toBe(complete);
    });

    it('updates an ignore section in a CRLF checkout, and keeps its line endings', async () => {
      const complete = tree.read('.gitignore', 'utf8') ?? '';
      const [before, rest] = complete.split('# megamono ignore entries start');
      const [section, after] = rest.split('# megamono ignore entries end');
      const older = section.replace('.megamono/health.json\n', '');
      expect(older).not.toBe(section);
      const registry = readJson(tree, '.megamono/artifacts.json');
      const entry = registry.artifacts.find(
        ({ id }: { id: string }) => id === 'core.gitignore',
      );
      const { installedHash } = entry;
      entry.installedHash = hashArtifactBytes(older);
      tree.write('.megamono/artifacts.json', JSON.stringify(registry));
      const crlf = (text: string) => text.replaceAll('\n', '\r\n');
      tree.write(
        '.gitignore',
        crlf(
          `${before}# megamono ignore entries start${older}# megamono ignore entries end${after}`,
        ),
      );

      await workspaceInitGenerator(tree, { only: 'inference', yes: true });

      expect(tree.read('.gitignore', 'utf8')).toBe(crlf(complete));
      expect(
        readJson(tree, '.megamono/artifacts.json').artifacts.find(
          ({ id }: { id: string }) => id === 'core.gitignore',
        ).installedHash,
      ).toBe(installedHash);
    });

    it('leaves an ignore section the repository edited alone', async () => {
      const edited = (tree.read('.gitignore', 'utf8') ?? '')
        .replace('.megamono/health.json\n', '')
        .replace('.nx/apple/\n', '.nx/apple/\nlocal-cache/\n');
      tree.write('.gitignore', edited);

      await workspaceInitGenerator(tree, { only: 'inference', yes: true });

      expect(tree.read('.gitignore', 'utf8')).toBe(edited);
    });

    it('drops a recorded inferred platform once its manifests are gone', async () => {
      tree.delete('apps/mac/Package.swift');
      await workspaceInitGenerator(tree, { only: 'ci', yes: true });
      const { platforms } = readJson(tree, 'megamono.json');
      expect(platforms).toContain('rust');
      expect(platforms).not.toContain('apple');
    });
  });

  it('formats Git-free bootstrap sources without modifying Yalc bytes or lockfiles', async () => {
    tree.write('.prettierignore', 'repository-cache/\n');
    await workspaceInitGenerator(tree, { only: 'ci', yes: true });
    const ignore = tree.read('.prettierignore', 'utf8') ?? '';
    expect(ignore).toContain('repository-cache/');
    expect(ignore).toContain('.yalc/');
    // Formatting policy must not decide whether a repository commits Yalc bytes.
    expect(tree.read('.gitignore', 'utf8')).not.toContain('.yalc/');
    await workspaceInitGenerator(tree, { only: 'ci', yes: true });
    expect(tree.read('.prettierignore', 'utf8')).toBe(ignore);

    const root = mkdtempSync(join(tmpdir(), 'megamono-bootstrap-format-'));
    const nxRoot = dirname(require.resolve('nx/package.json'));
    const nxBin = (
      JSON.parse(readFileSync(join(nxRoot, 'package.json'), 'utf8')) as {
        bin: { nx: string };
      }
    ).bin.nx;
    const untouched = [
      '.yalc/@megamono/plugin/package.json',
      '.yalc/@megamono/plugin/dist/index.js',
      '.yalc/@megamono/plugin/README.md',
      'yalc.lock',
      'pnpm-lock.yaml',
      'package-lock.json',
      'npm-shrinkwrap.json',
      'yarn.lock',
      'bun.lock',
      'bun.lockb',
      'repository-cache/fixture.json',
    ];
    try {
      writeFileSync(join(root, 'nx.json'), '{}');
      writeFileSync(
        join(root, 'package.json'),
        '{"name":"format-fixture","private":true}',
      );
      writeFileSync(join(root, '.prettierignore'), ignore);
      writeFileSync(join(root, '.prettierrc'), '{}');
      writeFileSync(join(root, 'source.ts'), 'export const value={a:1,b:2}');
      // Resolve the existing tools without installing or copying dependencies.
      mkdirSync(join(root, 'node_modules'));
      symlinkSync(nxRoot, join(root, 'node_modules/nx'), 'dir');
      symlinkSync(
        dirname(require.resolve('prettier/package.json')),
        join(root, 'node_modules/prettier'),
        'dir',
      );
      for (const file of untouched) {
        mkdirSync(dirname(join(root, file)), { recursive: true });
        writeFileSync(join(root, file), '{"keep":"exact bytes"}');
      }
      const output = execFileSync(
        process.execPath,
        [join(nxRoot, nxBin), 'format:write', '--all'],
        {
          cwd: root,
          encoding: 'utf8',
          env: {
            ...process.env,
            NX_DAEMON: 'false',
            NX_ISOLATE_PLUGINS: 'false',
            NX_WORKSPACE_DATA_DIRECTORY: join(root, '.nx/workspace-data'),
          },
          timeout: 30_000,
          stdio: ['ignore', 'pipe', 'pipe'],
        },
      );
      expect(output).not.toContain('git diff');
      expect(output).not.toContain('Defaulting to all files');
      expect(readFileSync(join(root, 'source.ts'), 'utf8')).toContain(
        'export const value = {',
      );
      for (const file of untouched)
        expect(readFileSync(join(root, file), 'utf8')).toBe(
          '{"keep":"exact bytes"}',
        );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('registers only detected supported inference plugins and manifests', async () => {
    tree.write('apps/apple/Package.swift', '// swift-tools-version: 6.2\n');
    tree.write('crates/tool/Cargo.toml', '[package]\nname = "tool"\n');
    tree.write('apps/worker/wrangler.jsonc', '{"name":"worker"}\n');
    tree.write('render.yaml', 'services: []\n');
    tree.write('services/go/go.mod', 'module example.com/service\n');

    await workspaceInitGenerator(tree, { only: 'inference', yes: true });

    expect(readJson(tree, 'nx.json').plugins).toEqual([
      '@megamono/nx-apple',
      '@megamono/nx-cargo',
      '@megamono/nx-cloudflare',
      '@megamono/nx-render',
    ]);
    expect(readJson(tree, 'package.json').devDependencies).toMatchObject({
      '@megamono/nx-apple':
        compatibility.scaffoldPackages['@megamono/nx-apple'],
      '@megamono/nx-cargo':
        compatibility.scaffoldPackages['@megamono/nx-cargo'],
      '@megamono/nx-cloudflare':
        compatibility.scaffoldPackages['@megamono/nx-cloudflare'],
      '@megamono/nx-render':
        compatibility.scaffoldPackages['@megamono/nx-render'],
    });
    expect(readJson(tree, 'megamono.json').adoption.inference).toEqual({
      apple: {
        plugin: '@megamono/nx-apple',
        manifests: ['apps/apple/Package.swift'],
      },
      cargo: {
        plugin: '@megamono/nx-cargo',
        manifests: ['crates/tool/Cargo.toml'],
      },
      cloudflare: {
        plugin: '@megamono/nx-cloudflare',
        manifests: ['apps/worker/wrangler.jsonc'],
      },
      render: {
        plugin: '@megamono/nx-render',
        manifests: ['render.yaml'],
      },
    });
    expect(readJson(tree, 'megamono.json').platforms).toEqual([
      'apple',
      'rust',
      'worker',
    ]);
    expect(JSON.stringify(readJson(tree, 'nx.json'))).not.toContain('go.mod');
  });

  it('gives every inference plugin it registers the default scope', async () => {
    tree.write('apps/apple/Package.swift', '// swift-tools-version: 6.2\n');
    tree.write('crates/tool/Cargo.toml', '[package]\nname = "tool"\n');
    tree.write('apps/worker/wrangler.jsonc', '{"name":"worker"}\n');
    tree.write('apps/clipper/wxt.config.ts', 'export default {};\n');
    tree.write('render.yaml', 'services: []\n');

    await workspaceInitGenerator(tree, {
      only: 'inference',
      defaultScope: 'acme',
      yes: true,
    });

    const { plugins } = readJson(tree, 'nx.json');
    expect(plugins).toHaveLength(5);
    expect(plugins).toEqual(
      expect.arrayContaining(
        ['apple', 'cargo', 'cloudflare', 'extension', 'render'].map((name) => ({
          plugin: `@megamono/nx-${name}`,
          options: { scope: 'acme' },
        })),
      ),
    );

    await workspaceInitGenerator(tree, {
      only: 'inference',
      defaultScope: 'acme',
      yes: true,
    });
    expect(readJson(tree, 'nx.json').plugins).toEqual(plugins);
  });

  it('keeps the options of a plugin that is already registered', async () => {
    addProjectConfiguration(tree, 'api', {
      root: 'apps/api',
      projectType: 'application',
      targets: { build: { executor: 'nx:noop' } },
    });
    tree.write('crates/tool/Cargo.toml', '[package]\nname = "tool"\n');
    tree.write(
      'render.yaml',
      'services:\n  - type: web\n    name: acme-api\n    buildCommand: nx build api\n',
    );
    const nx = readJson(tree, 'nx.json');
    const cargo = {
      plugin: '@megamono/nx-cargo',
      options: { scope: 'tools' },
    };
    tree.write(
      'nx.json',
      JSON.stringify({
        ...nx,
        plugins: [
          cargo,
          {
            plugin: '@megamono/nx-render',
            exclude: ['examples/**'],
            options: { scope: 'web', buildTargetName: false },
          },
        ],
      }),
    );

    await workspaceInitGenerator(tree, {
      only: 'inference',
      defaultScope: 'acme',
      yes: true,
      renderServiceProjects: '{"acme-api":{"project":"api","root":"apps/api"}}',
    });

    expect(readJson(tree, 'nx.json').plugins).toEqual([
      cargo,
      {
        plugin: '@megamono/nx-render',
        exclude: ['examples/**'],
        options: {
          scope: 'web',
          buildTargetName: false,
          serviceProjects: { 'acme-api': { project: 'api', root: 'apps/api' } },
        },
      },
    ]);
  });

  describe('--defaultScope with plugins that are already registered', () => {
    const run = async (
      plugins: readonly unknown[],
      overrides: Partial<WorkspaceInitGeneratorSchema> = {},
    ) => {
      tree.write('crates/tool/Cargo.toml', '[package]\nname = "tool"\n');
      tree.write(
        'nx.json',
        JSON.stringify({ ...readJson(tree, 'nx.json'), plugins }),
      );
      const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
      try {
        await workspaceInitGenerator(tree, {
          only: 'inference',
          defaultScope: 'acme',
          yes: true,
          ...overrides,
        });
        return warn.mock.calls
          .map(([message]) => String(message))
          .filter((message) => message.includes('--defaultScope'));
      } finally {
        warn.mockRestore();
      }
    };
    const message = (plugin: string, entry: unknown) =>
      `--defaultScope=acme wasn't applied to ${plugin}, because nx.json already registers it. To use this scope, replace its entry in "plugins" in nx.json with:\n${JSON.stringify(entry, null, 2)}`;

    it.each([
      'apple',
      'cargo',
      'cloudflare',
      'extension',
      'laravel',
      'nativephp',
      'render',
    ])('shows the entry to write for a plain nx-%s entry', async (name) => {
      const plugin = `@megamono/nx-${name}`;
      expect(await run([plugin, '@megamono/nx-cargo'])).toContain(
        message(plugin, { plugin, options: { scope: 'acme' } }),
      );
    });

    it.each([false, true])(
      'leaves nx.json unchanged (dry run: %s)',
      async (dryRun) => {
        const plugins = [
          '@nx/js/typescript',
          '@megamono/nx-cargo',
          {
            plugin: '@megamono/nx-apple',
            exclude: ['examples/**'],
            options: { scope: 'mobile', testTargetName: 'check' },
          },
        ];
        const messages = await run(plugins, { dryRun });
        expect(messages).toEqual([
          message('@megamono/nx-cargo', {
            plugin: '@megamono/nx-cargo',
            options: { scope: 'acme' },
          }),
          message('@megamono/nx-apple', {
            plugin: '@megamono/nx-apple',
            exclude: ['examples/**'],
            options: { scope: 'acme', testTargetName: 'check' },
          }),
        ]);
        expect(readJson(tree, 'nx.json').plugins).toEqual(plugins);
      },
    );

    it('includes a Render service map from the same run', async () => {
      addProjectConfiguration(tree, 'api', {
        root: 'apps/api',
        projectType: 'application',
      });
      tree.write(
        'render.yaml',
        'services:\n  - type: web\n    name: acme-api\n',
      );
      const serviceProjects = {
        'acme-api': { project: 'api', root: 'apps/api' },
      };
      expect(
        await run(
          [
            '@megamono/nx-render',
            { plugin: '@megamono/nx-cargo', options: { scope: 'acme' } },
          ],
          { renderServiceProjects: JSON.stringify(serviceProjects) },
        ),
      ).toEqual([
        message('@megamono/nx-render', {
          plugin: '@megamono/nx-render',
          options: { serviceProjects, scope: 'acme' },
        }),
      ]);
    });

    it.each([
      ['no flag', ['@megamono/nx-cargo'], { defaultScope: undefined }],
      // Nx passes the schema default when the flag is left out.
      ['the default scope', ['@megamono/nx-cargo'], { defaultScope: 'shared' }],
      [
        'a matching scope',
        [{ plugin: '@megamono/nx-cargo', options: { scope: 'acme' } }],
        {},
      ],
      ['a plugin this run registers', [], {}],
      ['a run without inference', ['@megamono/nx-cargo'], { only: 'agents' }],
    ] as const)('says nothing for %s', async (_, plugins, overrides) => {
      expect(await run(plugins, overrides)).toEqual([]);
    });
  });

  it('registers a reviewed root-level Render service mapping', async () => {
    addProjectConfiguration(tree, 'api', {
      root: 'apps/api',
      projectType: 'application',
      targets: { build: { executor: 'nx:noop' } },
    });
    tree.write(
      'render.yaml',
      [
        'services:',
        '  - type: web',
        '    name: fontstack-api',
        '    buildCommand: pnpm exec nx build api',
        '',
      ].join('\n'),
    );

    await workspaceInitGenerator(tree, {
      only: 'inference',
      yes: true,
      renderServiceProjects:
        '{"fontstack-api":{"project":"api","root":"apps/api"}}',
    });

    expect(readJson(tree, 'nx.json').plugins).toContainEqual({
      plugin: '@megamono/nx-render',
      options: {
        serviceProjects: {
          'fontstack-api': { project: 'api', root: 'apps/api' },
        },
      },
    });
  });

  it('retains core adoption and records inference reductions on Nx 17', async () => {
    tree.write(
      'package.json',
      JSON.stringify({
        packageManager: 'npm@9.8.1',
        engines: { node: '>=18.18 <21' },
        devDependencies: { nx: '17.1.2', typescript: '5.2.2' },
      }),
    );
    tree.write('apps/apple/Package.swift', '// swift-tools-version: 5.9\n');
    tree.write('crates/tool/Cargo.toml', '[package]\nname = "tool"\n');
    tree.write('apps/worker/wrangler.jsonc', '{"name":"worker"}\n');

    await workspaceInitGenerator(tree, { only: 'inference', yes: true });

    expect(readJson(tree, 'nx.json').plugins ?? []).toEqual([]);
    expect(readJson(tree, 'package.json').devDependencies).not.toHaveProperty(
      '@megamono/nx-apple',
    );
    expect(readJson(tree, 'megamono.json').adoption.inference).toEqual({});
    expect(readJson(tree, 'megamono.json').adoption.reductions).toEqual([
      expect.objectContaining({ capability: 'apple-plugin' }),
      expect.objectContaining({ capability: 'cargo-plugin' }),
      expect.objectContaining({ capability: 'cloudflare-plugin' }),
    ]);
  });

  it('preserves an exact yalc-backed inference dependency', async () => {
    tree.write('apps/worker/wrangler.jsonc', '{"name":"worker"}\n');
    const packageJson = readJson(tree, 'package.json');
    packageJson.devDependencies = {
      ...packageJson.devDependencies,
      '@megamono/nx-cloudflare': 'file:.yalc/@megamono/nx-cloudflare',
    };
    tree.write('package.json', JSON.stringify(packageJson));
    tree.write(
      '.yalc/@megamono/nx-cloudflare/package.json',
      JSON.stringify({
        name: '@megamono/nx-cloudflare',
        version: compatibility.scaffoldPackages['@megamono/nx-cloudflare'],
      }),
    );

    await workspaceInitGenerator(tree, { only: 'inference', yes: true });

    expect(readJson(tree, 'package.json').devDependencies).toMatchObject({
      '@megamono/nx-cloudflare': 'file:.yalc/@megamono/nx-cloudflare',
    });
  });

  it('selects extension inference and carries Yalc selection through dry-run and approved writes', async () => {
    tree.write(
      'apps/extension/manifest.chrome.json',
      '{"manifest_version":3,"name":"extension","version":"1"}',
    );
    tree.write('apps/worker/wrangler.jsonc', '{"name":"worker"}');
    const install = vi.fn(async () => undefined);
    const plan = vi.spyOn(inferenceYalc, 'planInferenceYalc').mockReturnValue({
      packages: [
        '@megamono/nx-cloudflare@0.0.1',
        '@megamono/nx-extension@0.0.1',
      ],
      dependencies: {
        '@megamono/nx-cloudflare': 'file:.yalc/@megamono/nx-cloudflare',
        '@megamono/nx-extension': 'file:.yalc/@megamono/nx-extension',
      },
      install,
    });
    try {
      const options = {
        only: 'inference',
        localPackages: 'yalc' as const,
        yes: true,
      };
      const before = tree.listChanges();
      await workspaceInitGenerator(tree, { ...options, dryRun: true });
      expect(tree.listChanges()).toEqual(before);
      expect(install).not.toHaveBeenCalled();
      await workspaceInitGenerator(tree, options);
      expect(plan).toHaveBeenCalledWith(
        expect.arrayContaining([
          '@megamono/nx-extension',
          '@megamono/nx-cloudflare',
        ]),
        readPluginVersion(),
        '/virtual',
      );
      expect(readJson(tree, 'nx.json').plugins).toContain(
        '@megamono/nx-extension',
      );
      expect(
        readJson(tree, 'megamono.json').adoption.inference.extension.manifests,
      ).toEqual(['apps/extension/manifest.chrome.json']);
      expect(readJson(tree, 'package.json').devDependencies).toMatchObject({
        '@megamono/nx-extension': 'file:.yalc/@megamono/nx-extension',
        '@megamono/nx-cloudflare': 'file:.yalc/@megamono/nx-cloudflare',
      });
      expect(install).not.toHaveBeenCalled();
    } finally {
      plan.mockRestore();
    }
  });

  it('records calling-scaffolder platform and service decisions', async () => {
    await workspaceInitGenerator(tree, {
      only: 'docs,agents,ci,lint,skills,health,inference',
      yes: true,
      platforms: 'web,node',
      ports: '{"api":43016,"web":43018}',
      serviceRunner: 'springbar',
      serviceRequirements: '{"postgres":"17"}',
    });

    expect(readJson(tree, 'megamono.json')).toMatchObject({
      platforms: ['node', 'web'],
      ports: { api: 43016, web: 43018 },
      services: {
        runner: 'springbar',
        requirements: { postgres: '17' },
      },
    });
  });
});
