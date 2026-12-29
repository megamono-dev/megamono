import {
  addProjectConfiguration,
  getProjects,
  logger,
  readJson,
  updateJson,
  type Tree,
} from '@nx/devkit';
import { createTreeWithEmptyWorkspace } from '@nx/devkit/testing';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import compatibility from '../../../compatibility.json';
import { hashArtifactBytes } from '../../lib/managed-artifacts';
import {
  PACKAGE_MANAGERS,
  packageManagerAdapter,
  type PackageManager,
} from '../../lib/package-manager';
import { workspaceEjectGenerator } from '../workspace-eject/workspace-eject';
import { workspaceInitGenerator } from './workspace-init';

const EVERY_MODULE = 'docs,agents,ci,release,lint,skills,health,inference';
// Outside src, because the build copies Markdown from there into the package.
const SNAPSHOTS = '../../../tests/agents-sections';
/** What the app and library generators load, so the map offers all of them. */
const GENERATOR_PACKAGES = Object.fromEntries(
  [
    '@nx/eslint',
    '@nx/expo',
    '@nx/js',
    '@nx/nest',
    '@nx/next',
    '@megamono/nx-apple',
    '@megamono/nx-cloudflare',
    '@megamono/nx-extension',
  ].map((name) => [
    name,
    (compatibility.scaffoldPackages as Record<string, string>)[name],
  ]),
);
const { generators } = JSON.parse(
  readFileSync(join(__dirname, '../../../generators.json'), 'utf8'),
) as { generators: Record<string, unknown> };
const OLD_AFFECTED_CI =
  '\n## Affected CI\n\nCI checks out full history and runs `nrwl/nx-set-shas@v5` before `nx affected`. Preserve that base/head convention when changing workflows so pull requests, merge queues, and default-branch runs compute the correct project set.\n';

const agents = (tree: Tree) => tree.read('AGENTS.md', 'utf8') ?? '';
const artifact = (tree: Tree, id: string) =>
  readJson(tree, '.megamono/artifacts.json').artifacts.find(
    (entry: { id: string }) => entry.id === id,
  );

/** A small product: three apps with their e2e projects, and three libraries. */
function acme(): Tree {
  const tree = createTreeWithEmptyWorkspace();
  const target = { executor: 'nx:noop' };
  for (const [name, type, platform, visibility] of [
    ['web', 'app', 'web', 'internal'],
    ['site', 'app', 'web', 'public'],
    ['api', 'app', 'node', 'internal'],
  ]) {
    addProjectConfiguration(tree, `acme-${name}`, {
      root: `apps/${name}`,
      projectType: 'application',
      tags: [
        `type:${type}`,
        'scope:acme',
        `platform:${platform}`,
        `visibility:${visibility}`,
      ],
      targets: { build: target, lint: target, test: target },
    });
    addProjectConfiguration(tree, `acme-${name}-e2e`, {
      root: `apps/${name}-e2e`,
      projectType: 'application',
      tags: ['type:app', 'scope:acme', `platform:${platform}`, 'role:e2e'],
      targets: { e2e: target },
    });
  }
  for (const [name, root, tags] of [
    ['shared-ui', 'libs/ui', 'type:ui scope:shared platform:web'],
    [
      'acme-nest-accounts',
      'libs/nest-accounts',
      'type:feature scope:acme platform:node',
    ],
    [
      'acme-prisma-primary',
      'libs/prisma/primary',
      'type:data scope:acme platform:node',
    ],
  ])
    addProjectConfiguration(tree, name, {
      root,
      projectType: 'library',
      tags: tags.split(' '),
      targets: { typecheck: target, lint: target },
    });
  tree.write('springbar.toml', '');
  return tree;
}

const init = (tree: Tree, only: string) =>
  workspaceInitGenerator(tree, { only, defaultScope: 'acme', yes: true });

async function initAcme(packageManager: PackageManager = 'npm') {
  const tree = acme();
  updateJson(tree, 'package.json', (manifest) => ({
    ...manifest,
    packageManager: `${packageManager}@${compatibility.packageManagers[packageManager]}`,
    devDependencies: { ...manifest.devDependencies, ...GENERATOR_PACKAGES },
  }));
  await workspaceInitGenerator(tree, {
    only: EVERY_MODULE,
    defaultScope: 'acme',
    ports: '{"web":4200,"site":4201,"api":3000}',
    serviceRunner: 'springbar',
    serviceRequirements: '{"postgres":"17"}',
    yes: true,
  });
  updateJson(tree, 'megamono.json', (config) => ({
    ...config,
    databases: {
      primary: { adapter: 'prisma', project: 'acme-prisma-primary' },
    },
  }));
  tree.write(
    'docs/INDEX.md',
    [
      '# Repository documentation index',
      '',
      '| ID | Type | Status | Visibility | Projects | Topics | Summary |',
      '| --- | --- | --- | --- | --- | --- | --- |',
      '| [`spec-acme-api-0001`](a.md) | spec | accepted | internal | acme-api | docs | One |',
      '',
    ].join('\n'),
  );
  await init(tree, 'agents');
  return tree;
}

/** Every command in AGENTS.md, checked against what the workspace has. */
function assertCommandsExist(tree: Tree): void {
  const projects = getProjects(tree);
  const commands = [
    ...agents(tree).matchAll(/`([^`]*\bnx (?:run|g|affected|show) [^`]*)`/g),
  ].map(([, command]) => command.replace(/^.*?\bnx /, '').split(' '));
  expect(commands.length).toBeGreaterThan(3);
  for (const [verb, subject, ...rest] of commands) {
    if (verb === 'run') {
      const [project, target] = subject.split(':');
      expect(
        Object.keys(projects.get(project)?.targets ?? {}),
        subject,
      ).toContain(target);
    }
    if (verb === 'affected')
      for (const target of rest)
        expect(
          [...projects.values()].some(({ targets }) => targets?.[target]),
          target,
        ).toBe(true);
    if (verb === 'g') {
      const name = subject.replace('@megamono/plugin:', '');
      const kinds = ['spec', 'decision', 'plan', 'research', 'audit'];
      for (const generator of name.includes('<kind>')
        ? kinds.map((kind) => name.replace('<kind>', kind))
        : [name]) {
        expect(Object.keys(generators)).toContain(generator);
        const { properties } = JSON.parse(
          readFileSync(join(__dirname, '..', generator, 'schema.json'), 'utf8'),
        );
        for (const flag of rest)
          expect(Object.keys(properties), generator).toContain(
            flag.replace(/^--/, '').split('=')[0],
          );
      }
    }
  }
}

describe('the AGENTS.md sections workspace-init writes', () => {
  it.each(PACKAGE_MANAGERS)(
    'matches the %s snapshot, and a second run changes nothing',
    async (packageManager) => {
      const tree = await initAcme(packageManager);
      const first = agents(tree);
      await expect(first).toMatchFileSnapshot(
        `${SNAPSHOTS}/AGENTS.${packageManager}.md`,
      );
      assertCommandsExist(tree);
      const { agentNx } = packageManagerAdapter(packageManager);
      expect(first).toContain(`\`${agentNx} run megamono:check\``);

      const registry = tree.read('.megamono/artifacts.json', 'utf8');
      await init(tree, 'agents');
      expect(agents(tree)).toBe(first);
      expect(tree.read('.megamono/artifacts.json', 'utf8')).toBe(registry);
    },
  );

  it('discloses no machine path, date or service version', async () => {
    const source = agents(await initAcme());
    expect(source).not.toContain(process.cwd());
    expect(source).not.toMatch(/\d{4}-\d{2}-\d{2}|\/Users\/|\/home\/|"17"/);
  });

  it.each([41, 200])(
    'shows %i projects by scope, in under 8 KB',
    async (count) => {
      const tree = createTreeWithEmptyWorkspace();
      const types = ['feature', 'ui', 'data', 'util'];
      for (let index = 0; index < count; index += 1)
        addProjectConfiguration(tree, `library-${index}`, {
          root: `libs/library-${index}`,
          projectType: 'library',
          tags: [
            `type:${types[index % types.length]}`,
            `scope:product-${index % 9}`,
          ],
          targets: { lint: { executor: 'nx:noop' } },
        });
      await init(tree, 'agents');

      const source = agents(tree);
      const map = source.slice(
        source.indexOf('<!-- megamono map start -->'),
        source.indexOf('<!-- megamono map end -->') +
          '<!-- megamono map end -->'.length,
      );
      expect(Buffer.byteLength(map)).toBeLessThan(8192);
      expect(map).toContain('| Scope | Projects | By type |');
      expect(map).toContain('--projects="tag:scope:<scope>"');
      expect(map).not.toContain('library-');
    },
  );

  it('omits the docs and lint parts for an agents,skills-only adoption', async () => {
    const tree = acme();
    await init(tree, 'agents,skills');
    await expect(agents(tree)).toMatchFileSnapshot(
      `${SNAPSHOTS}/AGENTS.agents-skills.md`,
    );
    assertCommandsExist(tree);
    expect(agents(tree)).not.toMatch(
      /INDEX\.md|megamono-docs|plugin:docs-|\| Specs|Rules the checks|Affected CI/,
    );
    expect(agents(tree)).toContain('| structure-review |');
  });

  it('adds a module’s rules when that module is adopted later', async () => {
    const tree = acme();
    tree.write('AGENTS.md', '# Ours\n');
    await init(tree, 'agents');
    expect(agents(tree)).not.toContain('### Affected CI');

    await init(tree, 'ci');
    expect(agents(tree)).toContain('### Affected CI');
    await init(tree, 'docs');
    expect(agents(tree)).toContain('### Documents');
    // Modules from earlier runs are still there.
    expect(agents(tree)).toContain('### Affected CI');
    expect(agents(tree)).toMatch(/^# Ours\n/);
  });

  it('writes no sections before agents is adopted', async () => {
    const tree = acme();
    tree.write('AGENTS.md', '# Ours\n');
    await init(tree, 'ci');
    expect(agents(tree)).toBe('# Ours\n');
  });

  it('adds a project to the map on the next run', async () => {
    const tree = await initAcme();
    addProjectConfiguration(tree, 'acme-billing', {
      root: 'libs/billing',
      projectType: 'library',
      tags: ['type:feature', 'scope:acme'],
    });
    await init(tree, 'agents');
    expect(agents(tree)).toContain(
      '| acme-billing | libs/billing | feature | — | — | — |',
    );
  });

  it('upgrades a workspace that has the Affected CI-only section', async () => {
    const tree = await initAcme();
    // Unusual spacing shows whether anything reformats the repository's text.
    const ours = '# Ours\n\n*  a   list\n\n';
    tree.write(
      'AGENTS.md',
      `${ours}<!-- megamono instructions start -->${OLD_AFFECTED_CI}<!-- megamono instructions end -->\n\nAnd a note.\n`,
    );
    const hash = hashArtifactBytes(OLD_AFFECTED_CI);
    updateJson(tree, '.megamono/artifacts.json', (registry) => ({
      ...registry,
      artifacts: registry.artifacts.flatMap((entry: { id: string }) =>
        entry.id === 'agents.map'
          ? []
          : entry.id === 'agents.instructions'
            ? [{ ...entry, installedHash: hash, templateHash: hash }]
            : [entry],
      ),
    }));

    await init(tree, 'agents');

    const source = agents(tree);
    expect(source.startsWith(ours)).toBe(true);
    expect(source.endsWith('<!-- megamono map end -->\n\nAnd a note.\n')).toBe(
      true,
    );
    expect(source).toContain(
      '<!-- megamono instructions end -->\n\n<!-- megamono map start -->',
    );
    expect(source).toContain('## Working in this repository');
    expect(source).not.toContain('\n## Affected CI');
    expect(artifact(tree, 'agents.map')).toMatchObject({
      mode: 'managed-section',
      module: 'agents',
      state: 'managed',
      target: 'AGENTS.md',
      ejectable: true,
    });
  });

  describe("a project's own notes", () => {
    const NOTE = 'crates/syncd/AGENTS.md';
    const withCrate = () => {
      const tree = acme();
      addProjectConfiguration(tree, 'syncd', {
        root: 'crates/syncd',
        projectType: 'application',
        tags: ['type:app', 'scope:acme', 'platform:rust'],
        targets: { build: { executor: 'nx:noop' } },
      });
      return tree;
    };

    it('come with agents, and only for a project that needs them', async () => {
      const tree = withCrate();
      tree.write(NOTE, '# Syncd\n');
      await init(tree, 'agents');
      expect(tree.read(NOTE, 'utf8')).toMatch(
        /^# Syncd\n[^]*## Notes for `syncd`/,
      );
      expect(tree.read('crates/syncd/CLAUDE.md', 'utf8')).toBe('@AGENTS.md\n');
      expect(agents(tree)).toContain(`[Notes](${NOTE})`);
      expect(artifact(tree, 'agents.project.syncd').target).toBe(NOTE);
      expect(tree.exists('apps/web/AGENTS.md')).toBe(false);
      const before = tree.read('.megamono/artifacts.json', 'utf8');
      await init(tree, 'agents');
      expect(tree.read('.megamono/artifacts.json', 'utf8')).toBe(before);
    });

    it('come back when agents is set up again, but not for another module', async () => {
      const tree = withCrate();
      await init(tree, 'agents');
      const note = tree.read(NOTE, 'utf8');
      tree.delete(NOTE);
      await init(tree, 'ci');
      expect(tree.exists(NOTE)).toBe(false);
      await init(tree, 'agents');
      expect(tree.read(NOTE, 'utf8')).toBe(note);
    });

    it('stay as they are once someone edited them', async () => {
      const tree = withCrate();
      await init(tree, 'agents');
      const edited = tree
        .read(NOTE, 'utf8')
        ?.replace('Rust app', 'Our Rust app');
      tree.write(NOTE, edited ?? '');
      const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
      await init(tree, 'agents');
      expect(tree.read(NOTE, 'utf8')).toBe(edited);
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining('--artifact=agents.project.syncd'),
      );
      warn.mockRestore();
    });
  });

  it('keeps a hand-edited map, and still updates the rules', async () => {
    const tree = acme();
    await init(tree, 'agents');
    const { installedHash } = artifact(tree, 'agents.map');
    tree.write(
      'AGENTS.md',
      agents(tree).replace('### Projects', '### Our projects'),
    );

    await init(tree, 'ci');

    expect(agents(tree)).toContain('### Our projects');
    expect(agents(tree)).toContain('### Affected CI');
    // The old hash stays, so the check keeps reporting the edit.
    expect(artifact(tree, 'agents.map').installedHash).toBe(installedHash);
  });

  it('keeps updating a CRLF checkout, and records the same hashes', async () => {
    const tree = acme();
    await init(tree, 'agents');
    const { installedHash } = artifact(tree, 'agents.map');
    tree.write('AGENTS.md', agents(tree).replaceAll('\n', '\r\n'));

    await init(tree, 'ci');

    expect(agents(tree)).toContain('### Affected CI\r\n');
    expect(agents(tree)).not.toMatch(/[^\r]\n/);
    expect(artifact(tree, 'agents.map').installedHash).toBe(installedHash);
  });

  it("stops at an AGENTS.md that isn't UTF-8, instead of damaging it", async () => {
    const tree = acme();
    const latin1 = Buffer.from('R\xe9sum\xe9 rules\n', 'latin1');
    tree.write('AGENTS.md', latin1);
    await expect(init(tree, 'agents')).rejects.toThrow(
      "Nothing was changed. AGENTS.md isn't UTF-8",
    );
    expect(tree.read('AGENTS.md')).toEqual(latin1);
    // Without agents, Megamono has nothing in the file.
    const other = acme();
    other.write('AGENTS.md', latin1);
    await init(other, 'ci');
    expect(other.read('AGENTS.md')).toEqual(latin1);
  });

  it('never rewrites an ejected map', async () => {
    const tree = acme();
    await init(tree, 'agents');
    await workspaceEjectGenerator(tree, { artifact: 'agents.map' });
    const ejected = agents(tree);
    expect(ejected).not.toContain('megamono map start');
    expect(ejected).toContain('megamono instructions start');

    await init(tree, 'agents');
    expect(agents(tree)).toBe(ejected);
  });
});
