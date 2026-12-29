import {
  addProjectConfiguration,
  logger,
  readJson,
  updateJson,
  type Tree,
} from '@nx/devkit';
import { createTreeWithEmptyWorkspace } from '@nx/devkit/testing';
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { flushChanges, FsTree } from 'nx/src/generators/tree';
import { workspaceEjectGenerator } from '../../generators/workspace-eject/workspace-eject';
import { workspaceInitGenerator } from '../../generators/workspace-init/workspace-init';
import {
  extractManagedSection,
  installedArtifactHash,
  readArtifactRegistry,
  upsertArtifactEntry,
  writeArtifactRegistry,
} from '../../lib/managed-artifacts';
import { readPluginVersion } from '../../lib/managed-skills';
import { findRenamedNativePhpPackage } from '../../lib/renamed-packages';
import { RUNTIME_POLICY } from '../../lib/workspace-runtime';
import update from './update-prerelease-workspace';

// Nx reads the graph of the folder it runs in, which is this repository.
vi.mock('@nx/devkit', async (load) => ({
  ...(await load<typeof import('@nx/devkit')>()),
  createProjectGraphAsync: async () => ({ nodes: {}, dependencies: {} }),
}));

// What a repository needs around it before workspace-init runs has its own tests.
vi.mock('../../lib/workspace-init-preflight', async (load) => ({
  ...(await load<typeof import('../../lib/workspace-init-preflight')>()),
  assertWorkspaceInitPreflight: () => [],
  assessWorkspaceInitHostReadiness: () => undefined,
  collectWorkspaceInitHostState: async () => ({}),
}));

const PACKAGE = join(__dirname, '../../..');
const EVERY_MODULE = 'docs,agents,ci,release,lint,skills,health,inference';
const CI = '.github/workflows/megamono-ci.yml';
const HEALTH = '.github/workflows/megamono-health.yml';
const SECURE_24 = RUNTIME_POLICY.node.lines['24'].minimumSecure;

const text = (tree: Tree, path: string) => tree.read(path, 'utf8') ?? '';
const artifact = (tree: Tree, id: string) =>
  readArtifactRegistry(tree).artifacts.find((entry) => entry.id === id);
/** Every file, to compare two states of a tree. */
function files(tree: Tree, directory = '.'): Record<string, string> {
  return Object.assign(
    {},
    ...tree.children(directory).map((child) => {
      const path = directory === '.' ? child : `${directory}/${child}`;
      return tree.isFile(path)
        ? { [path]: text(tree, path) }
        : files(tree, path);
    }),
  );
}

/** Change a managed file the way an earlier version would have written it. */
function age(tree: Tree, id: string, change: (source: string) => string): void {
  const entry = artifact(tree, id);
  if (!entry) throw new Error(`${id} isn't registered`);
  const path = entry.files ? `${entry.target}/SKILL.md` : entry.target;
  const before = text(tree, path);
  tree.write(path, change(before));
  expect(text(tree, path)).not.toBe(before);
  const installedHash = installedArtifactHash(entry, (file) => tree.read(file));
  if (!installedHash) throw new Error(`${id} has no content`);
  writeArtifactRegistry(
    tree,
    upsertArtifactEntry(readArtifactRegistry(tree), {
      ...entry,
      sourceVersion: '0.1.0-next.1',
      templateHash: installedHash,
      installedHash,
    }),
  );
}

async function prerelease(only = EVERY_MODULE): Promise<Tree> {
  const tree = createTreeWithEmptyWorkspace();
  addProjectConfiguration(tree, 'web', {
    root: 'apps/web',
    projectType: 'application',
    tags: ['visibility:internal', 'type:app', 'scope:acme', 'platform:web'],
    targets: { test: { executor: 'nx:noop' } },
  });
  tree.write('apps/web/index.ts', '');
  tree.write('.nvmrc', '24.22.1\n');
  updateJson(tree, 'package.json', (manifest) => ({
    ...manifest,
    devDependencies: {
      ...manifest.devDependencies,
      '@megamono/plugin': '0.1.0',
    },
    engines: { node: '>=24 <25' },
  }));
  await workspaceInitGenerator(tree, { only, yes: true, interactive: false });
  return tree;
}

/** What 0.1.0-next.1 left out: the tidy target, the map and the new rules. */
function makeOld(tree: Tree): void {
  const remove = (target: string) => (source: string) => {
    const project = JSON.parse(source);
    delete project.targets[target];
    return `${JSON.stringify(project, null, 2)}\n`;
  };
  age(tree, 'core.project', remove('tidy'));
  age(tree, 'core.gitignore', (source) => source.replace('.nx/apple/\n', ''));
  if (artifact(tree, 'docs.project'))
    age(tree, 'docs.project', remove('relayout'));
  if (artifact(tree, 'agents.map')) {
    tree.write(
      'AGENTS.md',
      text(tree, 'AGENTS.md').replace(
        /\n*<!-- megamono map start -->[\s\S]*<!-- megamono map end -->\n/,
        '\n',
      ),
    );
    writeArtifactRegistry(tree, {
      ...readArtifactRegistry(tree),
      artifacts: readArtifactRegistry(tree).artifacts.filter(
        ({ id }) => id !== 'agents.map',
      ),
    });
    age(tree, 'agents.instructions', (source) =>
      source.replace(
        /(instructions start -->)[\s\S]*(<!-- megamono instructions end)/,
        '$1\n\n## Affected CI\n\nOld rules.\n\n$2',
      ),
    );
  }
}

describe('the migration from an earlier 0.1.0 prerelease', () => {
  let warnings: string[];
  let notes: string[];
  beforeEach(() => {
    warnings = [];
    notes = [];
    jestLike(logger, 'info', (message) => notes.push(message));
    jestLike(logger, 'warn', (message) => warnings.push(message));
  });
  afterEach(() => vi.restoreAllMocks());
  const jestLike = (
    target: typeof logger,
    method: 'info' | 'warn',
    implementation: (message: string) => unknown,
  ) => vi.spyOn(target, method).mockImplementation(implementation as never);

  it('brings managed files up to date, and a second run changes nothing', async () => {
    const tree = await prerelease();
    const project = text(tree, 'apps/web/project.json');
    const config = text(tree, 'megamono.json');
    makeOld(tree);
    age(tree, 'skill.drift-check', (source) => `${source}\nOld.\n`);
    tree.write('AGENTS.md', `# Ours\n\n${text(tree, 'AGENTS.md')}\nMore.\n`);
    warnings = [];

    await update(tree);

    expect(warnings).toEqual([]);
    expect(readJson(tree, '.megamono/project.json').targets.tidy).toBeDefined();
    expect(readJson(tree, 'docs/project.json').targets.relayout).toBeDefined();
    expect(text(tree, '.gitignore')).toContain('.nx/apple/');
    expect(text(tree, '.agents/skills/drift-check/SKILL.md')).not.toContain(
      'Old.',
    );
    const agents = text(tree, 'AGENTS.md');
    expect(agents).toMatch(/^# Ours\n/);
    expect(agents).toContain('More.');
    expect(agents).not.toContain('Old rules.');
    expect(agents).toMatch(/\| web \| apps\/web \|/);
    // The workflows take their Node version from the pin.
    expect(text(tree, '.nvmrc')).toBe(`${SECURE_24}\n`);
    expect(text(tree, CI)).toContain(`node-version: ${SECURE_24}`);
    expect(readJson(tree, 'package.json').engines.node).toBe('>=24');
    for (const entry of readArtifactRegistry(tree).artifacts)
      if (entry.mode !== 'seeded' && entry.id !== 'agents.skills-projection')
        expect([entry.id, entry.installedHash]).toEqual([
          entry.id,
          installedArtifactHash(entry, (path) => tree.read(path)),
        ]);
    // The repository's own settings and tags aren't touched.
    expect(text(tree, 'megamono.json')).toBe(config);
    expect(text(tree, 'apps/web/project.json')).toBe(project);

    const after = files(tree);
    await update(tree);
    expect(files(tree)).toEqual(after);
  });

  it('leaves edited files and sections alone, and says what to do', async () => {
    const tree = await prerelease();
    makeOld(tree);
    const edit = (path: string, change: (source: string) => string) => {
      tree.write(path, change(text(tree, path)));
      return text(tree, path);
    };
    const health = edit(HEALTH, (source) => `# Ours\n${source}`);
    const skill = edit(
      '.agents/skills/plan-sync/SKILL.md',
      (source) => `${source}\nOurs.\n`,
    );
    const core = edit('.megamono/project.json', (source) => `${source}\n`);
    edit('.gitignore', (source) =>
      source.replace('.megamono/graph.json', '$&\nours'),
    );
    const ignored = text(tree, '.gitignore');
    edit('AGENTS.md', (source) => source.replace('Old rules.', 'Our rules.'));
    warnings = [];

    await update(tree);

    expect(text(tree, HEALTH)).toBe(health);
    expect(text(tree, '.agents/skills/plan-sync/SKILL.md')).toBe(skill);
    expect(text(tree, '.megamono/project.json')).toBe(core);
    expect(text(tree, '.gitignore')).toBe(ignored);
    expect(text(tree, 'AGENTS.md')).toContain('Our rules.');
    expect(text(tree, 'AGENTS.md')).toContain('megamono map start');
    // Files nobody edited still move on.
    expect(text(tree, CI)).toContain(`node-version: ${SECURE_24}`);
    expect(warnings).toHaveLength(5);
    for (const id of [
      'health.workflow',
      'skill.plan-sync',
      'core.gitignore',
      'agents.instructions',
    ])
      expect(
        warnings.filter((message) =>
          message.includes(
            `nx g @megamono/plugin:workspace-eject --artifact=${id}.`,
          ),
        ),
      ).toHaveLength(1);
    // This one can't be ejected.
    expect(
      warnings.find((message) => message.includes('.megamono/project.json')),
    ).not.toContain('workspace-eject');
  });

  it('adds notes for a project that needs them, unless someone deleted them', async () => {
    const tree = await prerelease();
    makeOld(tree);
    addProjectConfiguration(tree, 'syncd', {
      root: 'crates/syncd',
      projectType: 'application',
      tags: ['type:app', 'scope:acme', 'platform:rust'],
      targets: { build: { executor: 'nx:noop' } },
    });
    tree.write('crates/syncd/AGENTS.md', '# Syncd\n');
    warnings = [];
    await update(tree);
    expect(warnings).toEqual([]);
    expect(text(tree, 'crates/syncd/AGENTS.md')).toMatch(
      /^# Syncd\n[^]*## Notes for `syncd`/,
    );
    expect(text(tree, 'AGENTS.md')).toContain(
      '[Notes](crates/syncd/AGENTS.md)',
    );
    const after = files(tree);
    await update(tree);
    expect(files(tree)).toEqual(after);

    tree.delete('crates/syncd/AGENTS.md');
    await update(tree);
    expect(tree.exists('crates/syncd/AGENTS.md')).toBe(false);
    expect(warnings).toEqual([
      expect.stringContaining('crates/syncd/AGENTS.md'),
    ]);
  });

  it('leaves ejected and deleted files alone', async () => {
    const tree = await prerelease();
    makeOld(tree);
    for (const id of ['ci.affected', 'agents.instructions'])
      await workspaceEjectGenerator(tree, { artifact: id });
    const workflow = text(tree, CI);
    tree.delete(HEALTH);
    warnings = [];

    await update(tree);

    expect(text(tree, CI)).toBe(workflow);
    expect(text(tree, 'AGENTS.md')).toContain('Old rules.');
    expect(artifact(tree, 'ci.affected')?.state).toBe('ejected');
    expect(tree.exists(HEALTH)).toBe(false);
    // One line for every file that's gone, with commands that work.
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain(HEALTH);
    expect(warnings[0]).toContain('health.workflow');
    await workspaceEjectGenerator(tree, { artifact: 'health.workflow' });
    warnings = [];
    await update(tree);
    expect(tree.exists(HEALTH)).toBe(false);
    expect(warnings).toEqual([]);
  });

  describe('typecheck in CI', () => {
    const without = (source: string) =>
      source.replaceAll('lint typecheck test build', 'lint test build');
    const aboutCi = () => notes.filter((note) => note.startsWith('CI '));

    it('adds it to a workflow that nobody edited, and says so once', async () => {
      const tree = await prerelease();
      age(tree, 'ci.affected', without);
      await update(tree);
      expect(text(tree, CI)).toContain('affected -t lint typecheck test build');
      expect(aboutCi()).toEqual([
        `CI now runs \`typecheck\` too, in \`${CI}\`, so it can fail where it passed before. If this upgrade also names type changes for your tests or your theme, make those first. Then run \`npm exec -- nx run-many -t typecheck\` before you push.`,
      ]);
      notes = [];
      await update(tree);
      expect(aboutCi()).toEqual([]);
    });

    it('names the line in an edited workflow, and leaves it alone', async () => {
      const tree = await prerelease();
      age(tree, 'ci.affected', without);
      const edited = `# Ours\n${text(tree, CI)}`;
      tree.write(CI, edited);
      await update(tree);
      expect(text(tree, CI)).toBe(edited);
      const line =
        edited.split('\n').findIndex((row) => row.includes('lint test build')) +
        1;
      expect(aboutCi()).toEqual([
        expect.stringContaining(
          `On line ${line} of \`${CI}\`, change \`-t lint test build\` to \`-t lint typecheck test build\`.`,
        ),
      ]);
    });

    it.each([
      [
        'nx affected -t lint test build --parallel=3',
        '-t lint test build',
        '-t lint typecheck test build',
      ],
      [
        'pnpm exec nx run-many --parallel=2 --targets=build,test,lint',
        '--targets=build,test,lint',
        '--targets=build,test,lint,typecheck',
      ],
      [
        'npm exec nx -- affected --target=lint,test,e2e,build',
        '--target=lint,test,e2e,build',
        '--target=lint,typecheck,test,e2e,build',
      ],
    ])("reads a repository's own workflow with %s", async (run, from, to) => {
      const own = '.github/workflows/checks.yaml';
      const tree = await prerelease();
      await workspaceEjectGenerator(tree, { artifact: 'ci.affected' });
      tree.delete(CI);
      const source = `jobs:\n  checks:\n    steps:\n      - run: ${run}\n`;
      tree.write(own, source);
      await update(tree);
      expect(text(tree, own)).toBe(source);
      expect(aboutCi()).toEqual([
        expect.stringContaining(
          `On line 4 of \`${own}\`, change \`${from}\` to \`${to}\`.`,
        ),
      ]);
    });

    it('says nothing when another workflow runs it, or for other commands', async () => {
      const own = '.github/workflows/checks.yml';
      const tree = await prerelease();
      await workspaceEjectGenerator(tree, { artifact: 'ci.affected' });
      tree.write(CI, without(text(tree, CI)));
      tree.write(
        own,
        'jobs: { types: { steps: [{ run: npm run typecheck }] } }\n',
      );
      await update(tree);
      expect(aboutCi()).toEqual([]);

      tree.delete(CI);
      tree.write(own, '      - run: npx nx run-many -t lint test\n');
      await update(tree);
      expect(aboutCi()).toEqual([]);
    });

    it('says nothing in a repository without the ci part', async () => {
      const tree = await prerelease('agents');
      tree.write(
        '.github/workflows/checks.yml',
        '      - run: npx nx affected -t lint test build\n',
      );
      await update(tree);
      expect(aboutCi()).toEqual([]);
    });
  });

  it('gives advice that works when the markers of a section are gone', async () => {
    const tree = await prerelease();
    const whole = {
      'AGENTS.md': text(tree, 'AGENTS.md'),
      '.gitignore': text(tree, '.gitignore'),
    };
    for (const path of ['AGENTS.md', '.gitignore'] as const)
      tree.write(
        path,
        whole[path].replace(
          /.*(?:instructions|megamono).* (?:start|end).*\n/gi,
          '',
        ),
      );
    warnings = [];
    await update(tree);
    for (const [path, id] of [
      ['AGENTS.md', 'agents.instructions'],
      ['.gitignore', 'core.gitignore'],
    ] as const) {
      const message = warnings.find((line) => line.includes(`=${id}.`)) ?? '';
      const entry = artifact(tree, id);
      // Ejecting alone would fail, so the message starts with the markers.
      await expect(
        workspaceEjectGenerator(tree, { artifact: id }),
      ).rejects.toThrow('exact delimiters');
      expect(message).toMatch(/restore/i);
      // The other section of the same file can still change.
      expect(message).toContain('leaves that section alone');
      expect(message).toContain(entry?.startDelimiter);
      expect(message).toContain(entry?.endDelimiter);
      tree.write(
        path,
        `${entry?.startDelimiter}\nOurs\n${entry?.endDelimiter}\n`,
      );
      await workspaceEjectGenerator(tree, { artifact: id });
      expect(artifact(tree, id)?.state).toBe('ejected');
    }
  });

  it('adds nothing for modules the repository never adopted', async () => {
    for (const only of ['agents', 'health', 'inference', 'skills']) {
      const tree = await prerelease(only);
      makeOld(tree);
      const before = Object.keys(files(tree));
      warnings = [];
      await update(tree);
      expect(warnings).toEqual([]);
      expect(Object.keys(files(tree))).toEqual(before);
      expect(text(tree, '.gitignore')).toContain('.nx/apple/');
    }
  });

  it('keeps a reusable CI workflow reusable', async () => {
    const tree = createTreeWithEmptyWorkspace();
    tree.write('.nvmrc', '24.22.1\n');
    await workspaceInitGenerator(tree, {
      only: 'ci',
      ciMode: 'reusable',
      yes: true,
    });
    await update(tree);
    const path = '.github/workflows/megamono-ci-reusable.yml';
    expect(text(tree, path)).toContain('workflow_call');
    expect(text(tree, path)).toContain(`node-version: ${SECURE_24}`);
    expect(tree.exists(CI)).toBe(false);
  });

  it('keeps the Node major in workflows of a repository without a pin', async () => {
    const tree = await prerelease('ci,health');
    tree.delete('.nvmrc');
    updateJson(tree, 'package.json', (manifest) => ({
      ...manifest,
      engines: undefined,
    }));
    for (const [id, version] of [
      ['ci.affected', '24'],
      ['health.workflow', '24'],
    ])
      age(tree, id, (source) =>
        source.replaceAll(/node-version: .*/g, `node-version: '${version}'`),
      );
    await update(tree);
    expect(text(tree, CI)).toContain("node-version: '24'");
    expect(text(tree, CI)).toContain('check-latest: true');
    expect(tree.exists('.node-version')).toBe(false);

    // Node 20 gets no more security fixes, and the check fails on it in CI.
    age(tree, 'ci.affected', (source) =>
      source.replaceAll("node-version: '24'", "node-version: '20'"),
    );
    age(tree, 'health.workflow', (source) =>
      source.replaceAll("node-version: '24'", "node-version: '20'"),
    );
    await update(tree);
    expect(text(tree, CI)).not.toContain("node-version: '20'");
  });

  it("doesn't overwrite a file where a skill gets a new one", async () => {
    const tree = await prerelease('skills');
    const skill = '.agents/skills/docs-placement';
    const added = `${skill}/references/layouts.md`;
    const entry = artifact(tree, 'skill.docs-placement');
    if (!entry?.files) throw new Error('no skill');
    const listed = {
      ...entry,
      files: entry.files.filter((file) => !added.endsWith(file)),
    };
    tree.write(added, 'Ours\n');
    writeArtifactRegistry(
      tree,
      upsertArtifactEntry(readArtifactRegistry(tree), {
        ...listed,
        installedHash:
          installedArtifactHash(listed, (path) => tree.read(path)) ?? '',
      }),
    );
    warnings = [];
    await update(tree);
    expect(text(tree, added)).toBe('Ours\n');
    expect(warnings.join()).toContain(added);
  });

  it('changes only the Node versions that are safe to change', async () => {
    const node = async (
      declared: Record<string, string>,
      manifest: Record<string, unknown> = {},
    ) => {
      const tree = createTreeWithEmptyWorkspace();
      for (const [path, source] of Object.entries(declared))
        tree.write(path, source);
      updateJson(tree, 'package.json', (value) => ({ ...value, ...manifest }));
      warnings = [];
      await update(tree);
      return tree;
    };
    // The owner's own range stays.
    let tree = await node(
      { '.nvmrc': 'v24.22.1 # team\n' },
      { engines: { node: '>=22 <25', npm: '>=11' } },
    );
    expect(readJson(tree, 'package.json').engines).toEqual({
      node: '>=22 <25',
      npm: '>=11',
    });
    expect(text(tree, '.nvmrc')).toBe(`${SECURE_24} # team\n`);

    // Another major is the owner's decision.
    tree = await node({ '.nvmrc': '20.11.0\n' });
    expect(text(tree, '.nvmrc')).toBe('20.11.0\n');
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(/^\.nvmrc pins Node 20\.11\.0/);

    tree = await node(
      {
        '.tool-versions': 'python 24.22.1\nnodejs 24.22.1\n',
        'mise.toml': '[tools]\npython = "24.22.1"\nnode = "24.22.1"\n',
      },
      { volta: { node: '24.22.1', npm: '11.21.1' } },
    );
    expect(text(tree, '.tool-versions')).toBe(
      `python 24.22.1\nnodejs ${SECURE_24}\n`,
    );
    expect(text(tree, 'mise.toml')).toBe(
      `[tools]\npython = "24.22.1"\nnode = "${SECURE_24}"\n`,
    );
    expect(readJson(tree, 'package.json').volta).toEqual({
      node: SECURE_24,
      npm: '11.21.1',
    });

    // A secure pin and a major alone need nothing.
    for (const pin of [`${SECURE_24}\n`, '24\n', 'lts/*\n']) {
      tree = await node({ '.nvmrc': pin });
      expect(text(tree, '.nvmrc')).toBe(pin);
      expect(warnings).toEqual([]);
    }
  });

  it('renames the NativePHP package, or says the same as doctor', async () => {
    const from = '@megamono/nx-phpnative';
    const to = '@megamono/nx-nativephp';
    const repository = (
      manifest: Record<string, unknown>,
      plugins: unknown[],
    ) => {
      const tree = createTreeWithEmptyWorkspace();
      tree.write('package.json', JSON.stringify(manifest));
      tree.write('nx.json', JSON.stringify({ plugins }));
      return tree;
    };
    let tree = repository(
      {
        devDependencies: {
          '@megamono/plugin': '0.1.0',
          [from]: '0.1.0-next.1',
          zod: '1',
        },
      },
      ['@megamono/nx-laravel', { plugin: from, options: { scope: 'acme' } }],
    );
    await update(tree);
    expect(readJson(tree, 'package.json').devDependencies).toEqual({
      '@megamono/plugin': '0.1.0',
      [to]: '0.1.0',
      zod: '1',
    });
    expect(readJson(tree, 'nx.json').plugins).toEqual([
      '@megamono/nx-laravel',
      { plugin: to, options: { scope: 'acme' } },
    ]);
    expect(warnings).toEqual([]);
    expect(logger.info).toHaveBeenCalledWith(
      `${from} was renamed to ${to}. Updated package.json and nx.json.`,
    );

    // What a person has to finish, in the words doctor uses.
    tree = repository(
      { devDependencies: { [from]: '0.1.0-next.1', [to]: '0.1.0' } },
      [from, to],
    );
    await update(tree);
    expect(readJson(tree, 'package.json').devDependencies).toEqual({
      [to]: '0.1.0',
    });
    expect(readJson(tree, 'nx.json').plugins).toEqual([from, to]);
    expect(warnings).toEqual([findRenamedNativePhpPackage(tree)?.message]);
    expect(warnings[0]).toContain('by hand');
  });

  it('renames the defaults that nx.json has for the NativePHP generators', async () => {
    const from = '@megamono/nx-phpnative';
    const to = '@megamono/nx-nativephp';
    const run = async (nx: unknown) => {
      const tree = createTreeWithEmptyWorkspace();
      tree.write('package.json', JSON.stringify({ devDependencies: {} }));
      tree.write('nx.json', JSON.stringify(nx));
      warnings = [];
      await update(tree);
      return { tree, nx: readJson(tree, 'nx.json') };
    };
    const defaults = { platform: 'mobile' };
    for (const plugins of [[from], [to], []]) {
      const { nx } = await run({
        plugins,
        generators: {
          [`${from}:application`]: defaults,
          [from]: { application: defaults },
        },
      });
      expect(nx.plugins).toEqual(plugins.length ? [to] : []);
      expect(nx.generators).toEqual({
        [`${to}:application`]: defaults,
        [to]: { application: defaults },
      });
      expect(warnings).toEqual([]);
    }
    // Both names have defaults, so a person has to choose.
    const { tree, nx } = await run({
      plugins: [from],
      generators: {
        [`${from}:application`]: defaults,
        [`${to}:application`]: { platform: 'desktop' },
      },
    });
    expect(nx.plugins).toEqual([to]);
    expect(nx.generators[`${to}:application`]).toEqual({ platform: 'desktop' });
    expect(warnings).toEqual([findRenamedNativePhpPackage(tree)?.message]);
    expect(warnings[0]).toContain(`${from}:application`);
  });

  it.each([
    ['0.1.0', '0.1.0'],
    ['^0.1.0', '^0.1.0'],
    ['catalog:', undefined],
    ['catalog:tools', undefined],
    ['workspace:*', undefined],
    ['npm:@acme/plugin@0.1.0', undefined],
    ['file:.yalc/@megamono/plugin', undefined],
    ['latest', undefined],
  ])(
    'gives the renamed package a version that installs, next to %s',
    async (declared, copied) => {
      const tree = createTreeWithEmptyWorkspace();
      tree.write(
        'package.json',
        JSON.stringify({
          devDependencies: {
            '@megamono/plugin': declared,
            '@megamono/nx-phpnative': '0.1.0-next.1',
          },
        }),
      );
      await update(tree);
      expect(
        readJson(tree, 'package.json').devDependencies[
          '@megamono/nx-nativephp'
        ],
      ).toBe(copied ?? readPluginVersion());
    },
  );

  it("replaces next.0's package ranges, but not the owner's", async () => {
    const tree = await prerelease('docs');
    const ranges = (core: string, zod: string) =>
      updateJson(tree, 'package.json', (manifest) => ({
        ...manifest,
        devDependencies: {
          ...manifest.devDependencies,
          '@content-collections/core': core,
          zod,
        },
      }));
    const current = readJson(tree, 'package.json').devDependencies;
    makeOld(tree);
    ranges('0.15.2', '>=4.1 <5');
    warnings = [];
    await update(tree);
    expect(readJson(tree, 'package.json').devDependencies).toEqual(current);
    expect(warnings).toEqual([]);

    ranges('0.14.0', current.zod);
    await update(tree);
    expect(
      readJson(tree, 'package.json').devDependencies[
        '@content-collections/core'
      ],
    ).toBe('0.14.0');
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(/couldn't update its docs files/);
  });

  it('does nothing without Megamono, and stops at settings it cannot read', async () => {
    const tree = createTreeWithEmptyWorkspace();
    const before = files(tree);
    await update(tree);
    expect(files(tree)).toEqual(before);
    expect(warnings).toEqual([]);

    tree.write('megamono.json', '{');
    await update(tree);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(/couldn't read megamono\.json/);
  });

  it('keeps CRLF line endings', async () => {
    const tree = await prerelease('health');
    makeOld(tree);
    for (const path of ['.gitignore', HEALTH])
      tree.write(path, text(tree, path).replaceAll('\n', '\r\n'));
    warnings = [];
    await update(tree);
    expect(warnings).toEqual([]);
    expect(text(tree, '.gitignore')).toContain('.nx/apple/\r\n');
    expect(text(tree, HEALTH)).toContain(`node-version: ${SECURE_24}\r\n`);
    expect(
      extractManagedSection(
        text(tree, '.gitignore'),
        artifact(tree, 'core.gitignore')?.startDelimiter ?? '',
        artifact(tree, 'core.gitignore')?.endDelimiter ?? '',
      ),
    ).not.toMatch(/[^\r]\n/);
  });
});

describe('links in a repository on disk', () => {
  let base: string;
  let root: string;
  let shared: string;
  let warnings: string[];
  beforeEach(async () => {
    base = realpathSync(mkdtempSync(join(tmpdir(), 'megamono-links-')));
    root = join(base, 'repo');
    shared = join(base, 'shared');
    mkdirSync(shared);
    vi.spyOn(logger, 'info').mockImplementation(() => undefined);
    vi.spyOn(logger, 'warn').mockImplementation(((message: string) =>
      warnings.push(message)) as never);
    const tree = await prerelease('agents,health,skills');
    makeOld(tree);
    age(tree, 'skill.drift-check', (source) => `${source}\nOld.\n`);
    for (const [path, content] of Object.entries(files(tree))) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), content);
    }
    warnings = [];
  });
  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(base, { recursive: true, force: true });
  });
  const link = (path: string, target = join(shared, path)) => {
    mkdirSync(dirname(target), { recursive: true });
    renameSync(join(root, path), target);
    symlinkSync(target, join(root, path));
  };
  const onDisk = (folder: string): Record<string, string> =>
    Object.fromEntries(
      readdirSync(folder, { recursive: true, withFileTypes: true })
        .filter((entry) => entry.isFile())
        .map((entry) => join(entry.parentPath, entry.name))
        .map((path) => [path, readFileSync(path, 'utf8')]),
    );
  const migrate = async () => {
    const tree = new FsTree(root, false);
    await update(tree);
    flushChanges(root, tree.listChanges());
  };

  it.each([
    ['a file', ['AGENTS.md', HEALTH, '.nvmrc', '.gitignore']],
    [
      'a skill',
      ['.agents/skills/docs-placement', '.agents/skills/drift-check'],
    ],
    ['a parent folder', ['.agents', '.github']],
    ['the registry', ['.megamono']],
    ['the manifests', ['package.json', 'nx.json']],
  ])('leaves %s that leads outside alone', async (_, paths) => {
    if (paths.includes('nx.json')) {
      const manifest = JSON.parse(
        readFileSync(join(root, 'package.json'), 'utf8'),
      );
      manifest.devDependencies['@megamono/nx-phpnative'] = '0.1.0-next.1';
      writeFileSync(join(root, 'package.json'), JSON.stringify(manifest));
      writeFileSync(
        join(root, 'nx.json'),
        JSON.stringify({ plugins: ['@megamono/nx-phpnative'] }),
      );
    }
    for (const path of paths) link(path);
    const before = onDisk(shared);
    await migrate();
    expect(onDisk(shared)).toEqual(before);
    for (const path of paths)
      expect(warnings.filter((line) => line.includes(path))).not.toEqual([]);
    // The rest still moves on, unless the registry itself is out of reach.
    if (!paths.includes('.megamono') && !paths.includes('.gitignore'))
      expect(readFileSync(join(root, '.gitignore'), 'utf8')).toContain(
        '.nx/apple/',
      );
  });

  it("doesn't create a new skill in a linked folder", async () => {
    // As if this version were the first with the skill.
    const tree = new FsTree(root, false);
    updateJson(tree, '.megamono/artifacts.json', (registry) => ({
      ...registry,
      artifacts: registry.artifacts.filter(
        ({ id }: { id: string }) => id !== 'skill.drift-check',
      ),
    }));
    tree.delete('.agents/skills/drift-check');
    flushChanges(root, tree.listChanges());
    link('.agents/skills');
    const before = onDisk(shared);
    await migrate();
    expect(onDisk(shared)).toEqual(before);
    expect(warnings.join()).toContain('.agents/skills is a symbolic link');
  });

  it('leaves a link to another file in the repository alone too', async () => {
    link('AGENTS.md', join(root, 'docs/agents.md'));
    const before = readFileSync(join(root, 'docs/agents.md'), 'utf8');
    await migrate();
    expect(readFileSync(join(root, 'docs/agents.md'), 'utf8')).toBe(before);
    expect(warnings.join()).toContain('AGENTS.md');
    // The advice: a real file instead of the link, then the migrations again.
    rmSync(join(root, 'AGENTS.md'));
    cpSync(join(root, 'docs/agents.md'), join(root, 'AGENTS.md'));
    warnings = [];
    await migrate();
    expect(warnings).toEqual([]);
    expect(readFileSync(join(root, 'AGENTS.md'), 'utf8')).toContain(
      'megamono map start',
    );
  });

  it("leaves an AGENTS.md that isn't UTF-8 alone", async () => {
    const bytes = Buffer.concat([
      readFileSync(join(root, 'AGENTS.md')),
      Buffer.from('R\xe9sum\xe9\n', 'latin1'),
    ]);
    writeFileSync(join(root, 'AGENTS.md'), bytes);
    await migrate();
    expect(readFileSync(join(root, 'AGENTS.md'))).toEqual(bytes);
    expect(warnings.join()).toContain("AGENTS.md isn't UTF-8");
  });

  it('updates a version file that another one links to', async () => {
    rmSync(join(root, '.nvmrc'), { force: true });
    writeFileSync(join(root, '.node-version'), '24.1.0\n');
    symlinkSync('.node-version', join(root, '.nvmrc'));
    await migrate();
    expect(readFileSync(join(root, '.nvmrc'), 'utf8')).not.toBe('24.1.0\n');
    expect(lstatSync(join(root, '.nvmrc')).isSymbolicLink()).toBe(true);
    expect(warnings).toEqual([]);
  });

  it.each([
    ['AGENTS.md', 'agents'],
    [HEALTH, 'health'],
    ['.agents/skills', 'skills'],
    ['.claude', 'skills'],
  ])('stops workspace-init when %s leads outside', async (path, only) => {
    await migrate();
    if (path === '.claude') {
      mkdirSync(join(shared, path));
      symlinkSync(join(shared, path), join(root, path));
    } else {
      const target = join(root, path);
      const old =
        path === '.agents/skills' ? `${path}/drift-check/SKILL.md` : path;
      // Old, so that workspace-init has something to write.
      const tree = new FsTree(root, false);
      const id = { agents: 'agents.map', health: 'health.workflow' }[only];
      age(tree, id ?? 'skill.drift-check', (source) =>
        path === 'AGENTS.md'
          ? source.replace('<!-- megamono map end -->', 'Old.\n$&')
          : `${source}\nOld.\n`,
      );
      flushChanges(root, tree.listChanges());
      expect(existsSync(join(root, old))).toBe(true);
      link(path);
      expect(existsSync(target)).toBe(true);
    }
    const before = onDisk(base);
    const tree = new FsTree(root, false);
    const failure = await workspaceInitGenerator(tree, {
      only,
      yes: true,
      interactive: false,
    }).then(
      () => '',
      (error: Error) => error.message,
    );
    expect(failure).toMatch(/Nothing was changed, .* outside the repository: /);
    // Every run refreshes AGENTS.md, whichever module is chosen.
    expect(failure.includes('leave it out of --only')).toBe(
      path !== 'AGENTS.md',
    );
    expect(onDisk(base)).toEqual(before);
  });

  it.each(['AGENTS.md', '.claude'])(
    'lets workspace-init run when it has nothing to write behind %s',
    async (path) => {
      const only = path === '.claude' ? 'skills' : 'health';
      const init = async () => {
        const tree = new FsTree(root, false);
        await workspaceInitGenerator(tree, {
          only,
          yes: true,
          interactive: false,
        });
        flushChanges(root, tree.listChanges());
      };
      await migrate();
      // The link that the first run makes once the files are on disk.
      mkdirSync(join(root, '.claude'));
      symlinkSync('../.agents/skills', join(root, '.claude/skills'));
      await init();
      link(path);
      rmSync(join(root, HEALTH));
      const before = onDisk(shared);
      await init();
      expect(onDisk(shared)).toEqual(before);
      expect(existsSync(join(root, HEALTH))).toBe(only === 'health');
    },
  );

  it("isn't slowed down by a folder that links to its own parent", async () => {
    mkdirSync(join(root, 'libs/a/b'), { recursive: true });
    for (const name of ['one', 'two', 'three'])
      symlinkSync(join(root, 'libs'), join(root, 'libs/a/b', name));
    const reads = vi.spyOn(FsTree.prototype, 'children');
    await migrate();
    expect(reads.mock.calls.length).toBeLessThan(2000);
  }, 20_000);
});

describe('migrations.json', () => {
  const read = (path: string) =>
    JSON.parse(readFileSync(join(PACKAGE, path), 'utf8'));
  const manifest = read('package.json');

  it('is published, and each migration has its implementation', () => {
    expect(manifest['nx-migrations'].migrations).toBe('./migrations.json');
    expect(manifest.files).toContain('migrations.json');
    for (const { implementation } of Object.values(
      read('migrations.json').generators as Record<
        string,
        { implementation: string }
      >,
    ))
      expect(
        existsSync(
          join(PACKAGE, `${implementation.replace('./dist/', 'src/')}.ts`),
        ),
      ).toBe(true);
  });

  it('moves every Megamono package a repository can install', () => {
    const packages = readdirSync(join(PACKAGE, '..'))
      .filter((name) => existsSync(join(PACKAGE, '..', name, 'package.json')))
      .map((name) => read(`../${name}/package.json`))
      .filter(({ private: hidden }) => !hidden)
      .map(({ name }) => name as string)
      .filter((name) => name.startsWith('@megamono/') && name !== manifest.name)
      .sort();
    expect(manifest['nx-migrations'].packageGroup).toEqual(packages);
  });
});
