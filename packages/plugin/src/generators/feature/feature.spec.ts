import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  getProjects,
  logger,
  NX_VERSION,
  readJson,
  writeJson,
  type ProjectGraph,
  type Tree,
} from '@nx/devkit';
import { createTreeWithEmptyWorkspace } from '@nx/devkit/testing';
import matter = require('gray-matter');
import { flushChanges } from 'nx/src/generators/tree';
import { collectCheckFindings } from '../../executors/check/check';
import { boundaryConstraints } from '../../lib/boundary-policy';
import { megamonoConfigSchema } from '../../lib/config';
import { validateRepositoryDocs } from '../../lib/docs';
import { featureSpecId } from '../../lib/feature-docs';
import { runRepositoryHealth } from '../../lib/health';
import { projectDocumentPath, type DocsLayout } from '../../lib/docs-layout';
import {
  collectWorkspaceInitHostState,
  isHostedWorkspaceTree,
  type WorkspaceInitHostState,
} from '../../lib/workspace-init-preflight';
import { missingNxPackages } from '../../lib/nx-library-packages';
import { libraryGenerator } from '../library/library';
import { workspaceInitGenerator } from '../workspace-init/workspace-init';
import { featureGenerator } from './feature';
import type { FeatureGeneratorSchema } from './schema';

// Nx's test tree is in memory, and docs validation reads the disk, so it gets a
// copy. The generator reads projects from the tree, as the other specs do.
const { copies } = vi.hoisted(() => ({
  copies: { of: undefined as undefined | (() => string) },
}));
vi.mock('../../lib/docs', async (original) => {
  const actual = await original<typeof import('../../lib/docs')>();
  return {
    ...actual,
    validateRepositoryDocs: (
      root: string,
      ...rest: [Parameters<typeof actual.validateRepositoryDocs>[1]]
    ) =>
      actual.validateRepositoryDocs(
        root === '/virtual' && copies.of ? copies.of() : root,
        ...rest,
      ),
  };
});
vi.mock('../../lib/workspace-init-preflight', async (original) => {
  const actual =
    await original<typeof import('../../lib/workspace-init-preflight')>();
  return {
    ...actual,
    collectWorkspaceInitHostState: vi.fn(actual.collectWorkspaceInitHostState),
    isHostedWorkspaceTree: vi.fn(),
  };
});

vi.mock('../../lib/nx-library-packages', async (original) => {
  const actual =
    await original<typeof import('../../lib/nx-library-packages')>();
  return { ...actual, missingNxPackages: vi.fn(actual.missingNxPackages) };
});

// Nx's own generators read the graph each time, which is slow on a busy machine.
vi.setConfig({ testTimeout: 120_000 });

const roots: string[] = [];
let printed: string[] = [];

beforeEach(() => {
  printed = [];
  vi.useFakeTimers({
    now: new Date('2026-12-22T12:00:00Z'),
    toFake: ['Date'],
  });
  vi.stubEnv('NX_DRY_RUN', '');
  // Check picks the ci profile from this, and that one needs a lockfile.
  vi.stubEnv('CI', '');
  vi.mocked(isHostedWorkspaceTree).mockReturnValue(false);
  vi.spyOn(logger, 'info').mockImplementation((text) => {
    printed.push(String(text));
  });
});

afterEach(() => {
  copies.of = undefined;
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true });
});

/** Every file in the workspace, as the generator would write it. */
function files(tree: Tree): Record<string, string> {
  return Object.fromEntries(
    tree
      .listChanges()
      .filter(({ type }) => type !== 'DELETE')
      .map(({ path, content }) => [path, String(content)]),
  );
}

/** The same workspace in a real folder, for checks that read the disk. */
function onDisk(tree: Tree): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'megamono-feature-')));
  roots.push(root);
  flushChanges(root, tree.listChanges());
  return root;
}

interface Workspace {
  readonly tree: Tree;
  readonly add: (options: FeatureGeneratorSchema) => Promise<void>;
  readonly read: (path: string) => string;
}

const API_TAGS = [
  'type:app',
  'scope:acme',
  'platform:node',
  'visibility:internal',
];

/** A Megamono workspace with an API app. */
async function workspace(
  options: {
    readonly layout?: DocsLayout;
    readonly only?: string;
    readonly prepare?: (tree: Tree) => void;
  } = {},
): Promise<Workspace> {
  const virtual = createTreeWithEmptyWorkspace();
  writeJson(virtual, 'package.json', {
    name: '@acme/source',
    private: true,
    workspaces: ['apps/*', 'libs/*'],
  });
  writeJson(virtual, 'apps/api/project.json', {
    name: 'acme-api',
    projectType: 'application',
    tags: API_TAGS,
  });
  writeJson(virtual, 'apps/api/package.json', {
    name: '@acme/api',
    private: true,
  });
  virtual.write(
    'apps/api/src/app/app.module.ts',
    'export class AppModule {}\n',
  );
  const setup = () =>
    workspaceInitGenerator(virtual, {
      only: options.only ?? 'docs,agents,lint,skills,health,inference',
      defaultScope: 'acme',
      yes: true,
    });
  await setup();
  const config = readJson(virtual, 'megamono.json');
  writeJson(virtual, 'megamono.json', {
    ...config,
    docs: { ...config.docs, layout: options.layout },
  });
  // The rules in AGENTS.md give the docs paths for the layout.
  await setup();
  if (options.layout === undefined) {
    const { docs, ...rest } = readJson(virtual, 'megamono.json');
    delete docs.layout;
    writeJson(virtual, 'megamono.json', { ...rest, docs });
  }
  options.prepare?.(virtual);
  printed = [];
  copies.of = () => onDisk(virtual);
  return {
    tree: virtual,
    add: async (schema) => {
      await featureGenerator(virtual, { skipInstall: true, ...schema });
    },
    read: (path) => virtual.read(path, 'utf8') ?? '',
  };
}

function graphOf(
  { tree }: Workspace,
  edges: readonly (readonly [string, string])[] = [],
): ProjectGraph {
  const projects = [...getProjects(tree)];
  return {
    nodes: Object.fromEntries(
      projects.map(([name, data]) => [
        name,
        {
          name,
          type: data.projectType === 'application' ? 'app' : 'lib',
          data,
        },
      ]),
    ),
    dependencies: Object.fromEntries(
      projects.map(([name]) => [
        name,
        edges
          .filter(([source]) => source === name)
          .map(([source, target]) => ({ source, target, type: 'static' })),
      ]),
    ),
  } as ProjectGraph;
}

/** What `megamono:check` reports as an error, or as out of date in AGENTS.md. */
async function checkErrors(
  repo: Workspace,
  edges?: readonly (readonly [string, string])[],
): Promise<string[]> {
  const { diagnostics } = await collectCheckFindings(
    {},
    { root: onDisk(repo.tree), projectGraph: graphOf(repo, edges) },
  );
  return diagnostics
    .filter(
      ({ severity, code }) =>
        severity === 'error' || code.startsWith('agents-'),
    )
    .map(({ code, message }) => `${code}: ${message}`);
}

/** What `megamono-docs:validate` reports as an error. */
async function docsErrors({ tree, read }: Workspace): Promise<string[]> {
  const { diagnostics } = await validateRepositoryDocs(
    onDisk(tree),
    megamonoConfigSchema.parse(JSON.parse(read('megamono.json'))),
  );
  return diagnostics
    .filter(({ severity }) => severity === 'error')
    .map(({ message }) => message);
}

const PATHS = {
  nested: {
    spec: 'docs/specs/acme-api/00-billing.md',
    plan: 'docs/plans/acme-api/20261222-billing.md',
  },
  flat: {
    spec: 'docs/specs/acme-api-00-billing.md',
    plan: 'docs/plans/acme-api-20261222-billing.md',
  },
} as const;

describe('megamono add feature', () => {
  it('creates the library, its spec and its plan in one change', async () => {
    const repo = await workspace({ layout: 'nested' });
    await repo.add({ name: 'billing', app: 'acme-api' });

    const library = getProjects(repo.tree).get('acme-nest-billing');
    expect(library?.root).toBe('libs/nest-billing');
    expect(library?.tags).toEqual(
      expect.arrayContaining(['type:feature', 'scope:acme', 'platform:node']),
    );
    expect(JSON.parse(repo.read('libs/nest-billing/package.json')).name).toBe(
      '@acme/nest-billing',
    );

    const spec = matter(repo.read(PATHS.nested.spec));
    expect(spec.data).toMatchObject({
      type: 'spec',
      status: 'draft',
      summary: 'Billing',
      projects: ['acme-api', 'acme-nest-billing'],
    });
    const where = spec.content
      .split('## Where the code lives')[1]
      .split('\n## ')[0];
    for (const part of [
      'acme-nest-billing',
      'libs/nest-billing',
      '@acme/nest-billing',
      'acme-api',
    ])
      expect(where).toContain(`\`${part}\``);

    const plan = matter(repo.read(PATHS.nested.plan));
    expect(plan.data).toMatchObject({
      type: 'plan',
      status: 'backlog',
      projects: ['acme-api', 'acme-nest-billing'],
      references: [spec.data.id],
    });
    expect(plan.content.match(/^- \[ \] .*$/gm)).toEqual([
      '- [ ] Build `acme-nest-billing` in `libs/nest-billing`',
      '- [ ] Wire into `acme-api`',
    ]);
    expect(plan.content).toContain(
      "`import { acmeNestBilling } from '@acme/nest-billing';`",
    );
    expect(plan.content).toContain('`apps/api/src/app/app.module.ts`');

    const readme = repo.read('libs/nest-billing/README.md');
    expect(featureSpecId(readme)).toBe(spec.data.id);
    expect(readme).toContain(`- Plan: \`${plan.data.id}\``);
    expect(repo.read('AGENTS.md')).toContain(
      '| acme-nest-billing | libs/nest-billing | feature | node |',
    );
    expect(repo.read('docs/INDEX.md')).toContain(plan.data.id);
    // The app is the person's to change.
    expect(repo.read('apps/api/src/app/app.module.ts')).toBe(
      'export class AppModule {}\n',
    );
  });

  it('prints the plan and writes nothing on a dry run', async () => {
    const repo = await workspace();
    const before = files(repo.tree);
    await repo.add({ name: 'billing', app: 'acme-api', dryRun: true });
    expect(files(repo.tree)).toEqual(before);
    const plan = printed.join('\n');
    expect(plan).toContain('acme-nest-billing in libs/nest-billing');
    expect(plan).toContain(PATHS.nested.spec);
    expect(plan).toContain(PATHS.nested.plan);
    expect(plan).toContain('+ | acme-nest-billing |');
  });

  it("puts the same files in the tree for Nx's dry run to list", async () => {
    const [dry, real] = [await workspace(), await workspace()];
    vi.stubEnv('NX_DRY_RUN', 'true');
    // A dry run needs no branch or clean tree, since Nx writes none of it.
    vi.mocked(isHostedWorkspaceTree).mockReturnValue(true);
    vi.mocked(collectWorkspaceInitHostState).mockRejectedValue(new Error());
    copies.of = () => onDisk(dry.tree);
    await dry.add({ name: 'billing', app: 'acme-api' });
    vi.mocked(isHostedWorkspaceTree).mockReturnValue(false);
    vi.stubEnv('NX_DRY_RUN', '');
    copies.of = () => onDisk(real.tree);
    await real.add({ name: 'billing', app: 'acme-api' });
    expect(files(dry.tree)).toEqual(files(real.tree));
  });

  it("doesn't ask for packages that megamono add installs", async () => {
    const repo = await workspace();
    vi.stubEnv('NX_DRY_RUN', 'true');
    vi.stubEnv('MEGAMONO_INSTALL_PLAN', '["@nx/js","@nx/eslint"]');
    vi.mocked(missingNxPackages).mockReturnValue(['@nx/js', '@nx/eslint']);
    await repo.add({ name: 'billing', app: 'acme-api' });
    const plan = printed.join('\n');
    expect(plan).toContain('acme-nest-billing in libs/nest-billing');
    expect(plan).toContain('The real run installs them first.');
    expect(plan).not.toContain('devDependencies');
  });

  it.each([
    [['@nx/js'], "`@nx/js` isn't", 'stops'],
    [['@nx/eslint'], "`@nx/eslint` isn't", 'can stop'],
    [['@nx/js', '@nx/eslint'], "`@nx/js` and `@nx/eslint` aren't", 'stops'],
  ])(
    "shows the plan on Nx's dry run without %j",
    async (missing, are, stops) => {
      const repo = await workspace();
      const before = files(repo.tree);
      vi.stubEnv('NX_DRY_RUN', 'true');
      vi.mocked(missingNxPackages).mockReturnValue(missing);
      await repo.add({ name: 'billing', app: 'acme-api' });
      // Half of the files would be worse than none.
      expect(files(repo.tree)).toEqual(before);
      const plan = printed.join('\n');
      expect(plan).toContain('acme-nest-billing in libs/nest-billing');
      expect(plan).toContain(PATHS.nested.spec);
      expect(plan).toContain('+ | acme-nest-billing |');
      expect(plan).toContain(`${are} installed`);
      expect(plan).toContain(`the real run ${stops} with an error`);
      const names = missing.map((name) => `\`${name}\``).join(' and ');
      expect(plan).toContain(
        `Add ${names} ${NX_VERSION} to \`devDependencies\``,
      );
    },
  );

  it.each([
    ['nested', 'nested'],
    ['flat', 'flat'],
    [undefined, 'nested'],
  ] as const)(
    'passes the docs and structural checks with docs.layout %s',
    async (layout, expected) => {
      const repo = await workspace({ layout });
      const before = await checkErrors(repo);
      await repo.add({ name: 'billing', app: 'acme-api', with: 'data' });
      expect(Object.keys(files(repo.tree))).toEqual(
        expect.arrayContaining(Object.values(PATHS[expected])),
      );
      expect(await docsErrors(repo)).toEqual([]);
      expect(before).toEqual([]);
      expect(await checkErrors(repo)).toEqual([]);
    },
  );

  it('adds ui and data libraries that the feature may import', async () => {
    const repo = await workspace();
    await repo.add({ name: 'billing', app: 'acme-api', with: 'ui,data' });
    const projects = getProjects(repo.tree);
    const feature = projects.get('acme-nest-billing')?.tags ?? [];
    for (const type of ['ui', 'data']) {
      const tags = projects.get(`acme-nest-billing-${type}`)?.tags ?? [];
      expect(tags).toEqual(
        expect.arrayContaining([`type:${type}`, 'scope:acme', 'platform:node']),
      );
      expect(boundaryConstraints(feature, tags)).toEqual([]);
    }
    expect(matter(repo.read(PATHS.nested.spec)).data.projects).toEqual([
      'acme-api',
      'acme-nest-billing',
      'acme-nest-billing-ui',
      'acme-nest-billing-data',
    ]);
    expect(repo.read(PATHS.nested.plan).match(/^- \[ \] Build/gm)).toHaveLength(
      3,
    );
    expect(
      await checkErrors(repo, [
        ['acme-api', 'acme-nest-billing'],
        ['acme-nest-billing', 'acme-nest-billing-ui'],
        ['acme-nest-billing', 'acme-nest-billing-data'],
      ]),
    ).toEqual([]);
  });

  it('is covered by the dependency rules from the start', async () => {
    const repo = await workspace();
    await repo.add({ name: 'billing', app: 'acme-api' });
    expect(
      (await checkErrors(repo, [['acme-nest-billing', 'acme-api']])).join('\n'),
    ).toContain('module-boundaries');
  });

  // Drift-check and plan-sync are instructions for an agent. These are the facts
  // they're told to read.
  it('leaves drift-check nothing to report, and plan-sync facts to read', async () => {
    const repo = await workspace();
    await repo.add({ name: 'billing', app: 'acme-api' });
    const { data, content } = matter(repo.read(PATHS.nested.spec));
    const projects = getProjects(repo.tree);
    for (const name of data.projects as string[])
      expect(projects.has(name)).toBe(true);
    const rows = [
      ...content.matchAll(/^\| `([^`]+)` *\| `([^`]+)` *\| `([^`]+)` *\|$/gm),
    ];
    expect(rows).toHaveLength(1);
    for (const [, name, root, importPath] of rows) {
      expect(projects.get(name)?.root).toBe(root);
      expect(JSON.parse(repo.read(`${root}/package.json`)).name).toBe(
        importPath,
      );
    }
    const config = megamonoConfigSchema.parse(
      JSON.parse(repo.read('megamono.json')),
    );
    const root = onDisk(repo.tree);
    const { documents } = await validateRepositoryDocs(root, config);
    const health = await runRepositoryHealth({
      workspaceRoot: root,
      graph: graphOf(repo),
      config,
      documents,
    });
    expect(
      health.findings.filter(({ evidence, check }) =>
        `${check} ${evidence.join(' ')}`.includes('00-billing'),
      ),
    ).toEqual([]);

    // The library's starter files, which plan-sync compares with what's there.
    expect(
      Object.keys(files(repo.tree))
        .filter((path) => path.startsWith('libs/nest-billing/src/'))
        .sort(),
    ).toEqual([
      'libs/nest-billing/src/index.spec.ts',
      'libs/nest-billing/src/index.ts',
      'libs/nest-billing/src/lib/acme-nest-billing.ts',
    ]);
    // The import that the plan names is one the library really has.
    expect(repo.read('libs/nest-billing/src/lib/acme-nest-billing.ts')).toMatch(
      /export function acmeNestBilling\(/,
    );
    // Wired up, the app may import it.
    expect(
      await checkErrors(repo, [['acme-api', 'acme-nest-billing']]),
    ).toEqual([]);
  });

  it('writes with --no-docs what megamono add library writes', async () => {
    const library = await workspace();
    const feature = await workspace();
    await feature.add({
      name: 'billing',
      app: 'acme-api',
      with: 'data',
      docs: false,
    });
    for (const [name, type] of [
      ['nest-billing', 'feature'],
      ['nest-billing-data', 'data'],
    ] as const) {
      await libraryGenerator(library.tree, {
        name,
        type,
        scope: 'acme',
        platform: 'node',
        yes: true,
        skipInstall: true,
      });
    }
    expect(files(feature.tree)).toEqual(files(library.tree));
    expect(Object.keys(files(feature.tree)).join('\n')).not.toContain(
      '00-billing',
    );
  });
});

describe('what megamono add feature refuses', () => {
  it('lists everything in the way, and writes nothing', async () => {
    const repo = await workspace();
    await repo.add({ name: 'billing', app: 'acme-api' });
    const before = files(repo.tree);
    const second = repo.add({ name: 'billing', app: 'acme-api', with: 'ui' });
    await expect(second).rejects.toThrow(/Nothing was written/);
    await expect(second).rejects.toThrow(
      /the folder libs\/nest-billing already exists\n/,
    );
    await expect(second).rejects.toThrow(PATHS.nested.plan);
    expect(files(repo.tree)).toEqual(before);
  });

  it.each(['nested', 'flat'] as const)(
    'checks every path and name length first, with layout %s',
    async (layout) => {
      const repo = await workspace({ layout });
      repo.tree.write('libs/nest-billing-ui', 'Not a folder.\n');
      const before = files(repo.tree);
      const title = `Billing ${'x'.repeat(262)}`;
      for (const dryRun of [true, false]) {
        const error = await repo
          .add({ name: 'billing', app: 'acme-api', with: 'ui', title, dryRun })
          .then(
            () => '',
            ({ message }: Error) => message,
          );
        expect(error).toContain('Nothing was written');
        expect(error).toContain(
          "- libs/nest-billing-ui is in the way, and it isn't a folder",
        );
        // The spec and the plan.
        expect(error.match(/the limit is 255/g)).toHaveLength(2);
      }
      await expect(
        repo.add({ name: 'b'.repeat(245), app: 'acme-api', docs: false }),
      ).rejects.toThrow('the limit is 255');
      expect(files(repo.tree)).toEqual(before);
    },
  );

  it("stops for a file where the docs need the project's folder", async () => {
    const repo = await workspace({ layout: 'nested' });
    repo.tree.write('docs/plans/acme-api', 'Not a folder.\n');
    const before = files(repo.tree);
    await expect(
      repo.add({ name: 'billing', app: 'acme-api' }),
    ).rejects.toThrow(
      "docs/plans/acme-api is in the way, and it isn't a folder",
    );
    expect(files(repo.tree)).toEqual(before);
  });

  it("stops for an app whose name the docs can't hold", async () => {
    const repo = await workspace({
      prepare: (tree) =>
        writeJson(tree, 'apps/api/project.json', {
          name: 'acme_api',
          projectType: 'application',
          tags: API_TAGS,
        }),
    });
    const before = files(repo.tree);
    await expect(
      repo.add({ name: 'billing', app: 'acme_api' }),
    ).rejects.toThrow('Rename the project, or add --no-docs');
    expect(files(repo.tree)).toEqual(before);
    await repo.add({ name: 'billing', app: 'acme_api', docs: false });
    expect(getProjects(repo.tree).has('acme-nest-billing')).toBe(true);
  });

  it("stops for a document that has the plan's place", async () => {
    const repo = await workspace();
    await repo.add({ name: 'billing', app: 'acme-api' });
    const before = files(repo.tree);
    await expect(
      repo.add({ name: 'invoices', app: 'acme-api', title: 'Billing' }),
    ).rejects.toThrow(PATHS.nested.plan);
    expect(files(repo.tree)).toEqual(before);
    await repo.add({ name: 'invoices', app: 'acme-api' });
    expect(await docsErrors(repo)).toEqual([]);
  });

  it('stops before writing when the docs already have an error', async () => {
    const repo = await workspace();
    repo.tree.write('docs/specs/acme-api/01-broken.md', '# No front matter\n');
    const before = files(repo.tree);
    await expect(
      repo.add({ name: 'billing', app: 'acme-api' }),
    ).rejects.toThrow(/Fix the docs first.*01-broken\.md/s);
    expect(files(repo.tree)).toEqual(before);
    await repo.add({ name: 'billing', app: 'acme-api', docs: false });
    expect(repo.read('libs/nest-billing/README.md')).not.toContain('Spec:');
  });

  it('stops without the docs module, and works with --no-docs', async () => {
    const repo = await workspace({ only: 'agents,lint' });
    const before = files(repo.tree);
    await expect(
      repo.add({ name: 'billing', app: 'acme-api' }),
    ).rejects.toThrow('megamono add docs');
    expect(files(repo.tree)).toEqual(before);
    await repo.add({ name: 'billing', app: 'acme-api', docs: false });
    expect(getProjects(repo.tree).has('acme-nest-billing')).toBe(true);
  });

  it('needs an app it knows, and names the ones there are', async () => {
    const repo = await workspace();
    const before = files(repo.tree);
    for (const [options, message] of [
      [{}, /Add --app=<project>. The apps here are acme-api\. /],
      [
        { app: 'api' },
        "There's no project called api. The apps here are acme-api.",
      ],
      [{ app: 'megamono' }, "megamono isn't an app."],
      [{ scope: 'acme' }, 'Which app will use this feature?'],
      [{ app: 'acme-api', with: 'util' }, '--with takes ui, data or ui,data'],
      [{ app: 'acme-api', platform: 'web' }, "can't import a web library"],
      [
        { app: 'acme-api', scope: 'shop' },
        "can't import a library in scope:shop",
      ],
    ] as const)
      await expect(repo.add({ name: 'billing', ...options })).rejects.toThrow(
        message,
      );
    await expect(
      repo.add({ name: 'Billing', app: 'acme-api' }),
    ).rejects.toThrow('kebab case');
    expect(files(repo.tree)).toEqual(before);
  });

  it("accepts what megamono add's own install changed, and nothing else", async () => {
    const repo = await workspace();
    vi.mocked(isHostedWorkspaceTree).mockReturnValue(true);
    vi.stubEnv(
      'MEGAMONO_INSTALL_CHANGES',
      JSON.stringify(['package.json', 'pnpm-lock.yaml', 'notes.md']),
    );
    const dirty = (dirtyPaths: string[]) =>
      vi.mocked(collectWorkspaceInitHostState).mockResolvedValue({
        git: {
          available: true,
          clean: false,
          dirtyPaths,
          defaultBranch: 'main',
          branch: 'feat/billing',
        },
      } as unknown as WorkspaceInitHostState);
    dirty(['package.json', 'notes.md']);
    await expect(
      repo.add({ name: 'billing', app: 'acme-api' }),
    ).rejects.toThrow('Commit or stash your changes (notes.md)');
    dirty(['package.json', 'pnpm-lock.yaml']);
    await repo.add({ name: 'billing', app: 'acme-api' });
    expect(files(repo.tree)).toHaveProperty([PATHS.nested.spec]);
  });

  it('needs a branch with nothing uncommitted', async () => {
    const repo = await workspace();
    const before = files(repo.tree);
    vi.mocked(isHostedWorkspaceTree).mockReturnValue(true);
    const git = {
      available: true,
      clean: true,
      defaultBranch: 'main',
      branch: 'main',
    };
    for (const [state, message] of [
      [git, 'must not run on the default branch main'],
      [
        { ...git, branch: 'feat/billing', clean: false },
        'requires a clean working tree',
      ],
    ] as const) {
      vi.mocked(collectWorkspaceInitHostState).mockResolvedValue({
        git: state,
      } as unknown as WorkspaceInitHostState);
      await expect(
        repo.add({ name: 'billing', app: 'acme-api' }),
      ).rejects.toThrow(message);
    }
    expect(files(repo.tree)).toEqual(before);
  });
});

describe('the apps megamono add feature is for', () => {
  it.each(['nested', 'flat'] as const)(
    'names a scoped app as Nx does, with layout %s',
    async (layout) => {
      const repo = await workspace({
        layout,
        prepare: (tree) =>
          writeJson(tree, 'apps/api/project.json', {
            name: '@shopws/shop',
            projectType: 'application',
            tags: API_TAGS,
          }),
      });
      await repo.add({ name: 'billing', app: '@shopws/shop' });
      const { documents } = await validateRepositoryDocs(
        onDisk(repo.tree),
        megamonoConfigSchema.parse(JSON.parse(repo.read('megamono.json'))),
      );
      expect(documents.map(({ data }) => data.id).sort()).toEqual([
        'plan-shopws-shop-20261222-billing',
        'spec-shopws-shop-0000',
      ]);
      const projects = getProjects(repo.tree);
      for (const { data, relativePath } of documents) {
        expect(relativePath).toContain('/shopws-shop');
        expect(data.projects).toEqual(['@shopws/shop', 'acme-nest-billing']);
        for (const name of data.projects) expect(projects.has(name)).toBe(true);
      }
      expect(await docsErrors(repo)).toEqual([]);
    },
  );

  it.each(['nested', 'flat'] as const)(
    'keeps working after the newest spec is retired, with layout %s',
    async (layout) => {
      const repo = await workspace({ layout });
      const at = (type: 'spec' | 'plan', name: string, archived = false) =>
        projectDocumentPath({
          layout,
          type,
          project: 'acme-api',
          name,
          archived,
          docsRoot: 'docs',
        });
      await repo.add({ name: 'billing', app: 'acme-api' });
      const archive = (type: 'spec' | 'plan', name: string, status: string) => {
        repo.tree.write(
          at(type, name, true),
          repo.read(at(type, name)).replace(/^status: .*$/m, status),
        );
        repo.tree.delete(at(type, name));
      };
      archive('spec', '00-billing.md', 'status: "retired"');
      archive(
        'plan',
        '20261222-billing.md',
        'status: "completed"\ncompleted_at: "2026-12-22T12:00:00Z"',
      );
      expect(await docsErrors(repo)).toEqual([]);
      await repo.add({ name: 'refunds', app: 'acme-api' });
      expect(matter(repo.read(at('spec', '01-refunds.md'))).data.id).toBe(
        'spec-acme-api-0001',
      );
      expect(await docsErrors(repo)).toEqual([]);
      // A plan's ID has its date and title, so only the same ones clash.
      await expect(
        repo.add({ name: 'invoices', app: 'acme-api', title: 'Billing' }),
      ).rejects.toThrow(
        `${at('plan', '20261222-billing.md', true)} already has the ID plan-acme-api-20261222-billing`,
      );
    },
  );

  it('takes a scope and a platform instead of an app', async () => {
    const repo = await workspace();
    await repo.add({ name: 'search', scope: 'shared', platform: 'neutral' });
    const { data } = matter(repo.read('docs/specs/shared-search/00-search.md'));
    expect(data.projects).toEqual(['shared-search']);
    expect(await docsErrors(repo)).toEqual([]);
    expect(await checkErrors(repo)).toEqual([]);
  });

  it('asks for the tags an app has not got', async () => {
    const repo = await workspace({
      prepare: (tree) =>
        writeJson(tree, 'apps/api/project.json', {
          name: 'acme-api',
          projectType: 'application',
        }),
    });
    await expect(
      repo.add({ name: 'billing', app: 'acme-api' }),
    ).rejects.toThrow('--scope=<scope>');
    await expect(
      repo.add({ name: 'billing', app: 'acme-api', scope: 'acme' }),
    ).rejects.toThrow('--platform=<');
    await repo.add({
      name: 'billing',
      app: 'acme-api',
      scope: 'acme',
      platform: 'node',
    });
    expect(getProjects(repo.tree).has('acme-nest-billing')).toBe(true);
  });

  it('makes a neutral library for an app that no library shares a platform with', async () => {
    const app = (tree: Tree) =>
      writeJson(tree, 'apps/api/project.json', {
        name: 'acme-api',
        projectType: 'application',
        tags: ['type:app', 'scope:acme', 'platform:extension'],
      });
    const repo = await workspace({ prepare: app });
    await repo.add({ name: 'billing', app: 'acme-api' });
    // No platform tag means it runs anywhere.
    expect(getProjects(repo.tree).get('acme-billing')?.tags).toEqual([
      'scope:acme',
      'type:feature',
    ]);
    const native = await workspace({
      prepare: (tree) => {
        app(tree);
        tree.delete('apps/api/package.json');
      },
    });
    await expect(
      native.add({ name: 'billing', app: 'acme-api' }),
    ).rejects.toThrow("can't import a feature library");
  });

  it('uses the plain name when nestFeatureLibraries is off', async () => {
    const repo = await workspace({
      prepare: (tree) => {
        const config = readJson(tree, 'megamono.json');
        writeJson(tree, 'megamono.json', {
          ...config,
          conventions: { ...config.conventions, nestFeatureLibraries: false },
        });
      },
    });
    await repo.add({ name: 'billing', app: 'acme-api' });
    expect(getProjects(repo.tree).get('acme-billing')?.root).toBe(
      'libs/billing',
    );
  });

  it.each([
    ['npm', '"*"', 'npm install', 'npm exec -- nx sync'],
    [
      'pnpm',
      '"workspace:*"',
      'pnpm install --no-frozen-lockfile',
      'pnpm exec nx sync',
    ],
    ['yarn', '"*"', 'yarn install', 'yarn nx sync'],
    ['bun', '"*"', 'bun install', 'bunx nx sync'],
  ] as const)(
    'names commands that work with %s',
    async (packageManager, version, install, sync) => {
      const repo = await workspace({
        prepare: (tree) => {
          const config = readJson(tree, 'megamono.json');
          writeJson(tree, 'megamono.json', {
            ...config,
            conventions: { ...config.conventions, packageManager },
          });
          writeJson(tree, 'nx.json', {
            ...readJson(tree, 'nx.json'),
            plugins: ['@nx/js/typescript'],
          });
        },
      });
      await repo.add({ name: 'billing', app: 'acme-api' });
      const plan = repo.read(PATHS.nested.plan);
      expect(plan).toContain(`"@acme/nest-billing": ${version}`);
      expect(plan).toContain(`run \`${install}\``);
      expect(plan).toContain(`\`${sync}\``);
    },
  );

  it('keeps the line endings of the files it changes', async () => {
    const repo = await workspace({
      prepare: (tree) => {
        // In this tree every file is new, so Nx formats them all.
        writeJson(tree, '.oxfmtrc.json', { endOfLine: 'crlf' });
        for (const path of ['docs/INDEX.md', 'AGENTS.md'])
          tree.write(
            path,
            (tree.read(path, 'utf8') ?? '').replaceAll('\n', '\r\n'),
          );
      },
    });
    await repo.add({ name: 'billing', app: 'acme-api' });
    for (const path of ['docs/INDEX.md', 'AGENTS.md']) {
      expect(repo.read(path)).toContain('nest-billing');
      expect(repo.read(path)).not.toMatch(/[^\r]\n/);
    }
  });
});
