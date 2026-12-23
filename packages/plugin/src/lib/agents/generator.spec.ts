import {
  addProjectConfiguration,
  getProjects,
  logger,
  updateJson,
  type Tree,
} from '@nx/devkit';
import { createTreeWithEmptyWorkspace } from '@nx/devkit/testing';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { appGenerator } from '../../generators/app/app';
import { databaseGenerator } from '../../generators/database/database';
import { libraryGenerator } from '../../generators/library/library';
import { workspaceEjectGenerator } from '../../generators/workspace-eject/workspace-eject';
import { workspaceInitGenerator } from '../../generators/workspace-init/workspace-init';
import { readArtifactRegistry } from '../managed-artifacts';
import { agentsFreshness } from './freshness';
import {
  changedLines,
  planAgentsMap,
  updatesAgentsMap,
  type PlannedProject,
} from './generator';
import { workspaceFilesInTree } from './tree';

const agents = (tree: Tree) => tree.read('AGENTS.md', 'utf8') ?? '';
const WEB: PlannedProject = {
  name: 'acme-web',
  root: 'apps/web',
  projectType: 'application',
  tags: ['type:app', 'scope:acme', 'platform:web', 'visibility:internal'],
};
const WEB_ROW = '| acme-web | apps/web | app (internal) | web | — |';

async function workspace(): Promise<Tree> {
  const tree = createTreeWithEmptyWorkspace();
  updateJson(tree, 'package.json', (value) => ({
    ...value,
    name: '@acme/source',
    packageManager: 'npm@11.4.2',
    // The app and library generators need these before they run.
    devDependencies: {
      '@nx/eslint': '*',
      '@nx/js': '*',
      '@nx/next': '*',
    },
  }));
  await workspaceInitGenerator(tree, {
    only: 'agents',
    defaultScope: 'acme',
    yes: true,
  });
  expect(agents(tree)).toContain('None yet.');
  return tree;
}

const states = (tree: Tree) =>
  agentsFreshness(
    workspaceFilesInTree(tree),
    readArtifactRegistry(tree),
    getProjects(tree),
  ).sections.map(({ state }) => state);

const addWeb = updatesAgentsMap(async (tree: Tree) => {
  const { name, ...project } = WEB;
  addProjectConfiguration(tree, name, project);
});

describe('generators and the repository map', () => {
  let printed: string[];
  beforeEach(() => {
    printed = [];
    for (const level of ['info', 'warn'] as const)
      vi.spyOn(logger, level).mockImplementation((text: unknown) => {
        printed.push(String(text));
      });
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });
  const output = () => printed.join('\n');

  it('updates the map in the same run', async () => {
    const tree = await workspace();
    await addWeb(tree);
    expect(agents(tree)).toContain(WEB_ROW);
    expect(states(tree)).toEqual(['current', 'current']);
  });

  it('prints the change with a dry run', async () => {
    const tree = await workspace();
    vi.stubEnv('NX_DRY_RUN', 'true');
    await addWeb(tree);
    expect(output()).toContain('## Repository map in AGENTS.md');
    expect(output()).toContain('- None yet.');
    expect(output()).toContain(`+ ${WEB_ROW}`);
  });

  it('shows a plan that changes nothing, and writes nothing', async () => {
    const tree = await workspace();
    const before = agents(tree);
    const registry = tree.read('.megamono/artifacts.json', 'utf8');
    await updatesAgentsMap(async () => {
      await planAgentsMap(tree, {
        projects: [WEB],
        settings: { ports: { web: 4200 } },
      });
    })(tree);
    expect(output()).toContain(`+ ${WEB_ROW.replace('—', '4200')}`);
    expect(agents(tree)).toBe(before);
    expect(tree.read('.megamono/artifacts.json', 'utf8')).toBe(registry);
  });

  it('leaves the map alone when the generator fails', async () => {
    const tree = await workspace();
    const before = agents(tree);
    const failing = updatesAgentsMap(async () => {
      await addWeb(tree);
      throw new Error('No.');
    });
    await expect(failing(tree)).rejects.toThrow('No.');
    expect(agents(tree)).toBe(before);
    // The next generator on this tree starts afresh.
    await updatesAgentsMap(async () => tree.write('notes.md', 'x'))(tree);
    expect(agents(tree)).toContain(WEB_ROW);
  });

  it('leaves a stale map alone when the generator changes nothing', async () => {
    const tree = await workspace();
    addProjectConfiguration(tree, 'by-hand', { root: 'libs/by-hand' });
    const before = agents(tree);
    await updatesAgentsMap(async () => undefined)(tree);
    expect(agents(tree)).toBe(before);
  });

  it('keeps a map that was edited by hand, and says how to own it', async () => {
    const tree = await workspace();
    const edited = agents(tree).replace('None yet.', 'Ask Sam first.');
    tree.write('AGENTS.md', edited);
    await addWeb(tree);
    expect(agents(tree)).toBe(edited);
    expect(output()).toContain(
      'workspace-eject --artifact=agents.map. To go back',
    );
  });

  it('says nothing about an ejected map, or without one', async () => {
    const tree = await workspace();
    await workspaceEjectGenerator(tree, { artifact: 'agents.map' });
    const before = agents(tree);
    printed = [];
    await addWeb(tree);
    expect(agents(tree)).toBe(before);

    const bare = createTreeWithEmptyWorkspace();
    await addWeb(bare);
    expect(bare.exists('AGENTS.md')).toBe(false);
    expect(printed).toEqual([]);
  });

  it('keeps the text around the map, and its line endings', async () => {
    const tree = await workspace();
    const crlf = `# Ours\n\n${agents(tree)}\nKept.\n`.replaceAll('\n', '\r\n');
    tree.write('AGENTS.md', crlf);
    await addWeb(tree);
    expect(agents(tree)).toMatch(/^# Ours\r\n/);
    expect(agents(tree)).toMatch(/\r\nKept\.\r\n$/);
    expect(agents(tree)).toContain(`${WEB_ROW}\r\n`);
    expect(agents(tree)).not.toMatch(/[^\r]\n/);
  });

  it('finishes the generator when the map cannot be written', async () => {
    const tree = await workspace();
    const broken = updatesAgentsMap(async () => {
      await addWeb(tree);
      tree.write('megamono.json', '{}');
    });
    await expect(broken(tree)).resolves.toBeUndefined();
    expect(getProjects(tree).has('acme-web')).toBe(true);
    expect(output()).toContain("AGENTS.md wasn't updated");
  });

  describe('a dry run and the real run agree', () => {
    /** Runs a generator both ways, and returns the map lines each adds. */
    async function both(
      run: (tree: Tree, dryRun: boolean) => Promise<unknown>,
    ) {
      const dry = await workspace();
      const before = agents(dry);
      printed = [];
      await run(dry, true);
      expect(agents(dry)).toBe(before);
      const shown = (
        printed.filter((text) => text.startsWith('## Repository map')).at(-1) ??
        ''
      )
        .split('\n')
        .filter((line) => /^[+-] ./.test(line));
      const real = await workspace();
      await run(real, false);
      expect(states(real)).toEqual(['current', 'current']);
      const changed = changedLines(
        before.split('\n'),
        agents(real).split('\n'),
      ).filter((line) => line.length > 1);
      return { shown, changed };
    }

    it('for a web app', async () => {
      const { shown, changed } = await both((tree, dryRun) =>
        appGenerator(tree, {
          type: 'web',
          name: 'web',
          scope: 'acme',
          port: 4200,
          styling: 'css-modules',
          interactive: false,
          skipInstall: true,
          yes: true,
          dryRun,
        }),
      );
      expect(shown).toContain(`+ ${WEB_ROW.replace('—', '4200')}`);
      expect(shown).toEqual(changed);
    }, 60_000);

    it('for a library', async () => {
      const { shown, changed } = await both((tree, dryRun) =>
        libraryGenerator(tree, {
          name: 'dates,money',
          testRunner: 'none',
          skipInstall: true,
          yes: !dryRun,
        }),
      );
      expect(shown).toContain('+ | acme-dates | libs/dates | util | — | — |');
      expect(shown).toContain('+ | acme-money | libs/money | util | — | — |');
      expect(shown).toEqual(changed);
    }, 60_000);

    it('for a database', async () => {
      const { shown, changed } = await both((tree, dryRun) =>
        databaseGenerator(tree, {
          name: 'events',
          adapter: 'drizzle',
          scope: 'acme',
          interactive: false,
          yes: true,
          dryRun,
        }),
      );
      expect(shown.join('\n')).toContain('acme-drizzle-events');
      expect(shown.join('\n')).toContain('`events`');
      expect(shown).toEqual(changed);
    });
  });
});

/**
 * Every generator that isn't wrapped in `updatesAgentsMap`, and why the map
 * stays right without it.
 */
const OTHERS: Readonly<Record<string, string>> = {
  '@megamono/plugin:workspace-init': 'writes both sections itself',
  '@megamono/plugin:docs-init': 'runs workspace-init',
  '@megamono/plugin:tidy': 'its agents-map fix follows every other fix',
  '@megamono/plugin:workspace-eject': 'only changes who owns a file',
  '@megamono/plugin:skill-eject': 'only changes who owns a skill',
  '@megamono/plugin:library-entrypoint': "only changes a project's exports",
  '@megamono/plugin:content-type': 'only adds files to a project',
  '@megamono/plugin:adoption-policy': 'only changes rule settings',
  '@megamono/plugin:playstack-lint': 'only changes the ESLint configuration',
  '@megamono/plugin:docs-spec': 'a new spec is a draft',
  '@megamono/plugin:docs-plan': 'plans are not listed',
  '@megamono/plugin:docs-decision': 'decisions are not listed',
  '@megamono/plugin:docs-research': 'research is not listed',
  '@megamono/plugin:docs-audit': 'audits are not listed',
};

describe('every Megamono generator', () => {
  const packages = resolve(__dirname, '../../../..');
  const generators = readdirSync(packages).flatMap((name) => {
    const root = join(packages, name);
    if (!existsSync(join(root, 'generators.json'))) return [];
    const read = (file: string) =>
      JSON.parse(readFileSync(join(root, file), 'utf8'));
    return Object.entries(
      read('generators.json').generators as Record<
        string,
        { factory?: string; implementation?: string }
      >,
    ).map(([generator, { factory, implementation }]) => ({
      id: `${read('package.json').name}:${generator}`,
      source: join(
        root,
        `${(factory ?? implementation ?? '').replace('./dist/', 'src/')}.ts`,
      ),
    }));
  });

  it('covers every package', () => {
    expect(generators.length).toBeGreaterThan(25);
    expect(
      Object.keys(OTHERS).filter(
        (id) => !generators.some((generator) => generator.id === id),
      ),
    ).toEqual([]);
  });

  it.each(generators)('$id keeps the map current', ({ id, source }) => {
    const text = readFileSync(source, 'utf8');
    const name = /export default (\w+);/.exec(text)?.[1];
    const wrapped =
      /export default updatesAgentsMap\(/.test(text) ||
      new RegExp(`export const ${name} =\\s*updatesAgentsMap\\(`).test(text);
    // Wrap a new generator in `updatesAgentsMap`, or say here why it's fine.
    expect(wrapped, `${id} needs updatesAgentsMap or a reason in OTHERS`).toBe(
      !(id in OTHERS),
    );
  });
});
