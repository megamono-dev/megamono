import {
  addProjectConfiguration,
  getProjects,
  logger,
  updateJson,
  type Tree,
} from '@nx/devkit';
import { createTreeWithEmptyWorkspace } from '@nx/devkit/testing';
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  symlinkSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { FsTree, flushChanges } from 'nx/src/generators/tree';
import compatibility from '../../../compatibility.json';
import { appGenerator } from '../../generators/app/app';
import { convertGenerator } from '../../generators/convert/convert';
import { databaseGenerator } from '../../generators/database/database';
import { libraryGenerator } from '../../generators/library/library';
import { workspaceEjectGenerator } from '../../generators/workspace-eject/workspace-eject';
import { workspaceInitGenerator } from '../../generators/workspace-init/workspace-init';
import { readArtifactRegistry } from '../managed-artifacts';
import { readPluginVersion } from '../managed-skills';
import { agentsFreshness } from './freshness';
import {
  changedLines,
  planAgentsMap,
  updatesAgentsMap,
  type PlannedProject,
} from './generator';
import { workspaceFilesInTree } from './tree';

// The real graph is this repository's, even for a tree in a temporary folder.
vi.mock('../resolved-projects', async (original) => ({
  ...(await original<typeof import('../resolved-projects')>()),
  resolvedProjects: async (tree: Tree) => getProjects(tree),
}));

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
      ...Object.fromEntries(
        ['eslint', 'expo', 'js', 'nest', 'next'].map((name) => [
          `@nx/${name}`,
          compatibility.scaffoldPackages['@nx/js'],
        ]),
      ),
      ...Object.fromEntries(
        ['nx-apple', 'nx-cloudflare', 'nx-extension'].map((name) => [
          `@megamono/${name}`,
          readPluginVersion(),
        ]),
      ),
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

  describe("a project's own notes", () => {
    const addCrate = updatesAgentsMap(async (tree: Tree, name: string) => {
      addProjectConfiguration(tree, name, {
        root: `crates/${name}`,
        projectType: 'application',
        tags: ['type:app', 'scope:acme', 'platform:rust'],
        targets: { build: { executor: 'nx:noop' } },
      });
    });

    it('are written in the same run, and linked in the map', async () => {
      const tree = await workspace();
      await addCrate(tree, 'syncd');
      expect(tree.read('crates/syncd/AGENTS.md', 'utf8')).toContain(
        '## Notes for `syncd`',
      );
      expect(tree.read('crates/syncd/CLAUDE.md', 'utf8')).toBe('@AGENTS.md\n');
      expect(agents(tree)).toContain('[Notes](crates/syncd/AGENTS.md)');
      expect(states(tree)).toEqual(['current', 'current']);
    });

    it('are written without a map, and never with "none"', async () => {
      const tree = await workspace();
      await workspaceEjectGenerator(tree, { artifact: 'agents.map' });
      const before = agents(tree);
      await addCrate(tree, 'syncd');
      expect(tree.exists('crates/syncd/AGENTS.md')).toBe(true);
      expect(agents(tree)).toBe(before);

      const none = await workspace();
      updateJson(none, 'megamono.json', (config) => ({
        ...config,
        agents: { projectNotes: 'none' },
      }));
      await addCrate(none, 'syncd');
      expect(none.exists('crates/syncd/AGENTS.md')).toBe(false);
      expect(agents(none)).toContain('crates/syncd');
      expect(agents(none)).not.toContain('[Notes]');
    });

    it("stay when a generator can't see their project", async () => {
      const tree = await workspace();
      await addCrate(tree, 'syncd');
      const note = tree.read('crates/syncd/AGENTS.md', 'utf8');
      tree.delete('crates/syncd/project.json');
      tree.write('crates/syncd/Cargo.toml', '');
      await addCrate(tree, 'other');
      expect(tree.read('crates/syncd/AGENTS.md', 'utf8')).toBe(note);
      expect(tree.exists('crates/other/AGENTS.md')).toBe(true);
      expect(
        readArtifactRegistry(tree).artifacts.filter(({ id }) =>
          id.startsWith('agents.project.'),
        ),
      ).toHaveLength(2);
    });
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

  it
    .skipIf(process.getuid?.() === 0 || process.platform === 'win32')
    .each(['AGENTS.md', '.megamono/artifacts.json'])(
    'leaves the map out when %s is read-only',
    async (file) => {
      const root = mkdtempSync(join(tmpdir(), 'megamono-agents-read-only-'));
      try {
        const source = await workspace();
        const tree = new FsTree(root, false);
        for (const { path, content } of source.listChanges())
          if (content) tree.write(path, content);
        flushChanges(root, tree.listChanges());
        chmodSync(join(root, file), 0o444);
        const run = new FsTree(root, false);
        printed = [];
        // A current map needs no writing, so there's nothing to say.
        await updatesAgentsMap(async (other: Tree) => other.write('a.md', 'x'))(
          new FsTree(root, false),
        );
        expect(printed).toEqual([]);
        // No callback either: there's no point in trying again after the install.
        await expect(addWeb(run)).resolves.toBeUndefined();
        expect(run.listChanges().map(({ path }) => path)).toEqual([
          'apps/web/project.json',
        ]);
        flushChanges(root, run.listChanges());
        expect(printed).toEqual([
          `The repository map in AGENTS.md wasn't updated, because ${file} can't be written. Allow writing, then run the megamono:agents target.`,
        ]);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
  );

  it('leaves the map out when AGENTS.md leads outside', async () => {
    const base = mkdtempSync(join(tmpdir(), 'megamono-agents-linked-'));
    try {
      const root = join(base, 'repo');
      const tree = new FsTree(root, false);
      for (const { path, content } of (await workspace()).listChanges())
        if (content) tree.write(path, content);
      flushChanges(root, tree.listChanges());
      renameSync(join(root, 'AGENTS.md'), join(base, 'AGENTS.md'));
      symlinkSync('../AGENTS.md', join(root, 'AGENTS.md'));
      const run = new FsTree(root, false);
      printed = [];
      await expect(addWeb(run)).resolves.toBeUndefined();
      expect(run.listChanges().map(({ path }) => path)).toEqual([
        'apps/web/project.json',
      ]);
      expect(printed).toEqual([
        "The repository map in AGENTS.md wasn't updated. AGENTS.md is a symbolic link that leads outside the repository, so Megamono doesn't write to it. Replace the link with a copy of what it points to, then run the megamono:agents target.",
      ]);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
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
      const notes = printed
        .filter((text) => text.startsWith('## Project notes'))
        .at(-1);
      const real = await workspace();
      await run(real, false);
      expect(states(real)).toEqual(['current', 'current']);
      expect((notes ?? '').match(/(?<=^- ).+$/gm) ?? []).toEqual(
        readArtifactRegistry(real)
          .artifacts.filter(({ id }) => id.startsWith('agents.project'))
          .map(({ target }) => target)
          .sort(),
      );
      const map = (source: string) =>
        source.slice(source.indexOf('## Repository map')).split('\n');
      const changed = changedLines(map(before), map(agents(real))).filter(
        (line) => line.length > 1,
      );
      return { shown, changed };
    }

    it.each([
      ['web', { styling: 'css-modules' }],
      ['web', { styling: 'chakra' }],
      ['site', { styling: 'chakra' }],
      ['api', {}],
      ['worker', {}],
      ['mobile', {}],
      ['desktop', {}],
      ['apple', {}],
      ['android', { applicationId: 'com.acme.shop' }],
      ['extension', {}],
    ] as const)(
      'for every project of a new %s app, with %o',
      async (type, options) => {
        const { shown, changed } = await both((tree, dryRun) =>
          appGenerator(tree, {
            type,
            name: 'shop',
            scope: 'acme',
            interactive: false,
            skipInstall: true,
            yes: true,
            dryRun,
            ...options,
          }),
        );
        expect(shown.join('\n')).toContain('+ | acme-shop | apps/shop | app');
        expect(shown).toEqual(changed);
      },
      60_000,
    );

    it('for a second app that shares the theme', async () => {
      const chakra = (name: string, dryRun = false) => ({
        type: 'web' as const,
        name,
        scope: 'acme',
        styling: 'chakra' as const,
        interactive: false,
        skipInstall: true,
        yes: true,
        dryRun,
      });
      const tree = await workspace();
      await appGenerator(tree, chakra('one'));
      printed = [];
      await appGenerator(tree, chakra('two', true));
      expect(output()).toContain('+ | acme-two | apps/two |');
      expect(output()).not.toMatch(/^\+ \| acme-theme /m);
    }, 60_000);

    it('for a library', async () => {
      const { shown, changed } = await both((tree, dryRun) =>
        libraryGenerator(tree, {
          name: 'dates,money',
          skipInstall: true,
          yes: !dryRun,
        }),
      );
      expect(shown).toContain('+ | acme-dates | libs/dates | util | — | — |');
      expect(shown).toContain('+ | acme-money | libs/money | util | — | — |');
      expect(shown).toEqual(changed);
    }, 60_000);

    it.each(['docs', 'skills', 'lint', 'docs,skills,lint'])(
      'for workspace-init --only=%s',
      async (only) => {
        const { shown, changed } = await both((tree, dryRun) => {
          // Untagged, so the lint module gives it a scope, and more.
          addProjectConfiguration(tree, 'old', {
            root: 'apps/old',
            projectType: 'application',
          });
          return workspaceInitGenerator(tree, {
            only,
            defaultScope: 'acme',
            defaultPlatform: 'web',
            yes: true,
            dryRun,
          });
        });
        expect(shown.join('\n')).toContain('| old | apps/old | app');
        expect(shown).toEqual(changed);
      },
    );

    it('for a conversion', async () => {
      const { shown, changed } = await both((tree, dryRun) => {
        updateJson(tree, 'package.json', (value) => ({
          ...value,
          name: 'shop',
          scripts: { build: 'vite build', test: 'vitest run' },
          devDependencies: { ...value.devDependencies, vite: '^8.0.0' },
        }));
        tree.write('src/main.ts', 'export const app = true;\n');
        tree.write('vite.config.ts', 'export default {};\n');
        return convertGenerator(
          tree,
          {
            appName: 'shop',
            scope: 'acme',
            interactive: false,
            acceptPlan: true,
            verify: 'none',
            dryRun,
          },
          {
            gitState: {
              available: true,
              clean: true,
              branch: 'convert',
              defaultBranch: 'main',
              baseSha: '0123456789abcdef',
            },
            pluginVersion: readPluginVersion(),
          },
        );
      });
      expect(shown.join('\n')).toContain('+ | shop | apps/shop | app');
      expect(shown).toEqual(changed);
    });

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
