import { logger, type ProjectGraph } from '@nx/devkit';
import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { FsTree, flushChanges } from 'nx/src/generators/tree';
import { executeAgentsSync } from '../../executors/agents-sync/agents-sync';
import { collectCheckFindings } from '../../executors/check/check';
import { workspaceEjectGenerator } from '../../generators/workspace-eject/workspace-eject';
import { DEFAULT_MEGAMONO_CONFIG, megamonoConfigSchema } from '../config';
import { runRepositoryHealth } from '../health';
import {
  hashArtifactBytes,
  readArtifactRegistryFromDisk,
  validateManagedArtifactRegistry,
  writeArtifactRegistryToDisk,
} from '../managed-artifacts';
import { readAgentsContext, workspaceFilesOnDisk } from './context';
import { agentsProjectsInGraph } from './freshness';
import { refreshAgentsSections } from './refresh';
import {
  AGENTS_SECTIONS,
  applyAgentsSections,
  renderAgentsSections,
} from './sections';
import { MAP_END, MAP_START, agentsCommand } from './types';

interface TestProject {
  readonly name: string;
  readonly root: string;
  readonly tags?: readonly string[];
  readonly targets?: readonly string[];
}

const MEGAMONO: TestProject = {
  name: 'megamono',
  root: '.megamono',
  tags: ['type:app', 'scope:shared', 'platform:node', 'visibility:internal'],
  targets: ['check', 'tidy', 'agents'],
};
const WEB: TestProject = {
  name: 'acme-web',
  root: 'apps/web',
  tags: [
    'app:web',
    'type:app',
    'scope:acme',
    'platform:web',
    'visibility:internal',
  ],
  targets: ['build', 'lint'],
};
/** What `nx g @nx/js:library` leaves behind: Megamono isn't involved. */
const DATES: TestProject = {
  name: 'dates',
  root: 'libs/dates',
  tags: ['type:util', 'scope:acme'],
  targets: ['lint'],
};
const RUN = 'npm exec -- nx run megamono:agents';

const graphOf = (...projects: readonly TestProject[]) =>
  ({
    nodes: Object.fromEntries(
      projects.map(({ name, root, tags = [], targets = [] }) => [
        name,
        {
          name,
          type: root.startsWith('apps/') ? 'app' : 'lib',
          data: {
            root,
            projectType: root.startsWith('libs/') ? 'library' : 'application',
            tags: [...tags],
            targets: Object.fromEntries(
              targets.map((target) => [target, { executor: 'nx:noop' }]),
            ),
          },
        },
      ]),
    ),
    dependencies: Object.fromEntries(projects.map(({ name }) => [name, []])),
  }) as unknown as ProjectGraph;

describe('keeping AGENTS.md current', () => {
  let root: string;
  let printed: { level: string; text: string }[];
  const path = (file: string) => join(root, file);
  const read = (file: string) => readFileSync(path(file), 'utf8');
  const write = (file: string, content: string) => {
    mkdirSync(dirname(path(file)), { recursive: true });
    writeFileSync(path(file), content);
  };
  const agents = () => read('AGENTS.md');
  const files = () => [agents(), read('.megamono/artifacts.json')];
  const output = () => printed.map(({ text }) => text).join('\n');
  const sync = (graph: ProjectGraph, options = {}) => {
    printed = [];
    return executeAgentsSync(options, { root, projectGraph: graph });
  };
  /** What the check says about the two sections. */
  const check = async (graph: ProjectGraph, options = {}) =>
    (
      await collectCheckFindings(options, { root, projectGraph: graph })
    ).diagnostics.filter(({ path }) => path === 'AGENTS.md');
  const health = async (graph: ProjectGraph) =>
    (
      await runRepositoryHealth({
        workspaceRoot: root,
        graph,
        config: megamonoConfigSchema.parse(JSON.parse(read('megamono.json'))),
        documents: [],
      })
    ).findings.filter(({ evidence }) => evidence[0] === 'AGENTS.md');
  const eject = async (artifact: string) => {
    const tree = new FsTree(root, false);
    await workspaceEjectGenerator(tree, { artifact });
    flushChanges(root, tree.listChanges());
  };

  /** AGENTS.md as workspace-init leaves it for these projects. */
  const adopt = (graph: ProjectGraph) => {
    const context = readAgentsContext(
      workspaceFilesOnDisk(root),
      agentsProjectsInGraph(graph),
    );
    const sections = renderAgentsSections(context);
    write('AGENTS.md', applyAgentsSections('# Ours\n', sections, []).source);
    writeArtifactRegistryToDisk(root, {
      schemaVersion: 1,
      artifacts: sections.map(({ id, body, startDelimiter, endDelimiter }) => ({
        id,
        module: 'agents',
        mode: 'managed-section' as const,
        target: 'AGENTS.md',
        sourceVersion: '0.0.1',
        templateHash: hashArtifactBytes(body),
        installedHash: hashArtifactBytes(body),
        state: 'managed' as const,
        ejectable: true,
        startDelimiter,
        endDelimiter,
      })),
    });
  };

  const before = graphOf(MEGAMONO, WEB);
  const after = graphOf(MEGAMONO, WEB, DATES);

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'megamono-agents-fresh-'));
    printed = [];
    for (const level of ['info', 'warn', 'error'] as const)
      vi.spyOn(logger, level).mockImplementation((text: unknown) => {
        printed.push({ level, text: String(text) });
      });
    vi.stubEnv('CI', '');
    write(
      'package.json',
      JSON.stringify({ name: '@acme/source', packageManager: 'npm@11.4.2' }),
    );
    write('nx.json', '{}');
    write(
      'megamono.json',
      JSON.stringify({
        ...DEFAULT_MEGAMONO_CONFIG,
        adoption: { ...DEFAULT_MEGAMONO_CONFIG.adoption, modules: ['agents'] },
      }),
    );
    mkdirSync(path('.megamono'));
    adopt(before);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  });

  describe('a library that another generator added', () => {
    it('is reported by the check, as an error in CI', async () => {
      expect(await check(before, { ci: true })).toEqual([]);
      expect(await check(after)).toEqual([
        {
          severity: 'warning',
          code: 'agents-map-stale',
          path: 'AGENTS.md',
          message: `The repository map in AGENTS.md is out of date. Run ${RUN}.`,
        },
      ]);
      const error = expect.objectContaining({
        severity: 'error',
        code: 'agents-map-stale',
      });
      expect(await check(after, { ci: true })).toEqual([error]);
      expect(await check(after, { profile: 'release' })).toEqual([error]);
      vi.stubEnv('CI', 'true');
      expect(await check(after)).toEqual([error]);
    });

    it('is reported by health', async () => {
      expect(await health(before)).toEqual([]);
      expect(await health(after)).toEqual([
        expect.objectContaining({
          check: 'spec-drift',
          fingerprint: 'agents-map:stale',
          state: 'agents-map-stale',
          recommendation: `Run ${RUN}.`,
        }),
      ]);
    });

    it('is added by megamono:agents, and then every check passes', async () => {
      await expect(sync(after)).resolves.toEqual({ success: true });
      expect(output()).toContain('Updated the repository map in AGENTS.md.');
      expect(output()).toContain(
        'Nothing to change in the Megamono rules in AGENTS.md.',
      );
      expect(agents()).toMatch(/^# Ours\n/);
      expect(agents()).toContain('| dates | libs/dates | util | — | — |');
      expect(await check(after, { ci: true })).toEqual([]);
      expect(await health(after)).toEqual([]);
      expect(validateManagedArtifactRegistry(root)).toEqual([]);

      const current = files();
      await sync(after);
      expect(files()).toEqual(current);
    });

    it('fails --check, which writes nothing', async () => {
      const current = files();
      await expect(sync(after, { check: true })).resolves.toEqual({
        success: false,
        exitCode: 1,
      });
      expect(printed).toContainEqual({
        level: 'error',
        text: `The repository map in AGENTS.md is out of date. To update it, run ${RUN}.`,
      });
      expect(files()).toEqual(current);
      await expect(sync(before, { check: true })).resolves.toEqual({
        success: true,
      });
    });
  });

  it('reports rules from an older plugin version', async () => {
    const old = '\nOlder rules.\n';
    const [rules] = AGENTS_SECTIONS;
    write(
      'AGENTS.md',
      agents().replace(
        new RegExp(`(${rules.startDelimiter})[^]*(${rules.endDelimiter})`),
        `$1${old}$2`,
      ),
    );
    const registry = readArtifactRegistryFromDisk(root);
    writeArtifactRegistryToDisk(root, {
      ...registry,
      artifacts: registry.artifacts.map((entry) =>
        entry.id === rules.id
          ? { ...entry, installedHash: hashArtifactBytes(old) }
          : entry,
      ),
    });
    expect(await check(before)).toEqual([
      expect.objectContaining({
        severity: 'warning',
        code: 'agents-instructions-outdated',
      }),
    ]);
    expect(await health(before)).toEqual([
      expect.objectContaining({ fingerprint: 'agents-instructions:outdated' }),
    ]);
    await sync(before);
    expect(agents()).not.toContain('Older rules.');
    expect(await check(before)).toEqual([]);
  });

  it('names workspace-init until the workspace has the target', async () => {
    const [finding] = await check(
      graphOf({ ...MEGAMONO, targets: ['check'] }, WEB, DATES),
    );
    expect(finding.message).toContain(agentsCommand('npm exec -- nx', false));
  });

  describe('a map that was edited by hand', () => {
    const edits: readonly [string, (source: string) => string][] = [
      ['new text', (source) => source.replace('| acme-web', '| our-web')],
      ['no end marker', (source) => source.replace(`${MAP_END}\n`, '')],
      ['no markers', (source) => source.split(MAP_START)[0]],
      ['two maps', (source) => `${source}\n${MAP_START}\nx\n${MAP_END}\n`],
    ];
    it.each(edits)('is never changed: %s', async (_, edit) => {
      const edited = edit(agents());
      expect(edited).not.toBe(agents());
      write('AGENTS.md', edited);
      const current = files();
      await expect(sync(after)).resolves.toEqual({ success: true });
      expect(files()).toEqual(current);
      expect(printed).toContainEqual({
        level: 'warn',
        text: expect.stringContaining(
          'npm exec -- nx g @megamono/plugin:workspace-eject --artifact=agents.map',
        ),
      });
      // Ejecting needs both markers, so then it can't be the first step.
      const [line] = printed.filter(({ text }) => text.includes('eject'));
      expect(line.text.includes('Restore the section from Git, with')).toBe(
        edited.split(MAP_START).length !== 2 || !edited.includes(MAP_END),
      );
      await expect(sync(after, { check: true })).resolves.toEqual({
        success: false,
        exitCode: 1,
      });
      expect(files()).toEqual(current);
      // Not also as stale.
      expect((await check(after)).map(({ code }) => code)).toEqual([
        edited.includes(MAP_END) && !edited.endsWith(`x\n${MAP_END}\n`)
          ? 'managed-artifact-modified'
          : 'managed-artifact-missing',
      ]);
    });

    it('keeps text outside the sections that was edited', async () => {
      write('AGENTS.md', agents().replace('# Ours', '# Edited') + '\nMore.\n');
      await sync(after);
      expect(agents()).toMatch(/^# Edited\n/);
      expect(agents()).toMatch(/\nMore\.\n$/);
      expect(agents()).toContain('| dates |');
    });
  });

  it('never mentions a map that was ejected', async () => {
    await eject('agents.map');
    const current = files();
    await expect(sync(after)).resolves.toEqual({ success: true });
    await expect(sync(after, { check: true })).resolves.toEqual({
      success: true,
    });
    expect(output()).not.toMatch(/map/i);
    expect(files()).toEqual(current);
    expect(await check(after, { ci: true })).toEqual([]);
    expect(await health(after)).toEqual([]);
    // The text is the team's now, so they can edit it too.
    write('AGENTS.md', agents().replace('| acme-web', '| our-web'));
    expect(await check(after, { ci: true })).toEqual([]);
  });

  it('is silent in a repository that never adopted the files', async () => {
    rmSync(path('AGENTS.md'));
    writeArtifactRegistryToDisk(root, { schemaVersion: 1, artifacts: [] });
    expect(await check(after, { ci: true })).toEqual([]);
    expect(await health(after)).toEqual([]);
    await expect(sync(after, { check: true })).resolves.toEqual({
      success: true,
    });
    expect(existsSync(path('AGENTS.md'))).toBe(false);
    write('AGENTS.md', '# Ours alone\n');
    expect(await check(after, { ci: true })).toEqual([]);
    await sync(after);
    expect(agents()).toBe('# Ours alone\n');
  });

  it('does not write a deleted AGENTS.md again', async () => {
    rmSync(path('AGENTS.md'));
    await expect(sync(after)).resolves.toEqual({ success: true });
    expect(output()).toContain(
      'There is no AGENTS.md to hold the repository map. Restore',
    );
    await expect(sync(after, { check: true })).resolves.toEqual({
      success: false,
      exitCode: 1,
    });
    expect(existsSync(path('AGENTS.md'))).toBe(false);
    expect((await check(after)).map(({ code }) => code)).toEqual([
      'managed-artifact-missing',
      'managed-artifact-missing',
    ]);
  });

  it('works when AGENTS.md is one that Git ignores', async () => {
    execFileSync('git', ['init', '--quiet'], { cwd: root });
    write('.gitignore', 'AGENTS.md\n');
    expect(await check(after)).toHaveLength(1);
    await sync(after);
    expect(await check(after)).toEqual([]);
  });

  it('keeps a CLAUDE.md that links to AGENTS.md, and the reverse', async () => {
    symlinkSync('AGENTS.md', path('CLAUDE.md'));
    await sync(after);
    expect(lstatSync(path('CLAUDE.md')).isSymbolicLink()).toBe(true);
    expect(read('CLAUDE.md')).toContain('| dates |');

    rmSync(path('CLAUDE.md'));
    renameSync(path('AGENTS.md'), path('CLAUDE.md'));
    symlinkSync('CLAUDE.md', path('AGENTS.md'));
    expect(await check(after)).toEqual([]);
    expect((await check(before)).map(({ code }) => code)).toEqual([
      'agents-map-stale',
    ]);
    await sync(before);
    expect(lstatSync(path('AGENTS.md')).isSymbolicLink()).toBe(true);
    expect(read('CLAUDE.md')).not.toContain('| dates |');
    expect(await check(before)).toEqual([]);
  });

  it.each(['AGENTS.md', '.megamono'])(
    'never writes when %s leads outside, and gives advice that works',
    async (linked) => {
      const outside = mkdtempSync(join(tmpdir(), 'megamono-agents-shared-'));
      try {
        const target = join(outside, linked);
        renameSync(path(linked), target);
        symlinkSync(target, path(linked));
        const current = files();
        const problem = `${linked} is a symbolic link that leads outside the repository`;
        const then = `Replace the link with a copy of what it points to, then run ${RUN}.`;

        const [finding] = await check(after);
        expect(finding.message).toContain(problem);
        expect(finding.message).toContain(then);
        expect(
          (await health(after)).find(
            ({ state }) => state === 'agents-map-stale',
          )?.recommendation,
        ).toContain(then);
        for (const options of [{ check: true }, {}]) {
          await expect(sync(after, options)).resolves.toEqual({
            success: false,
            exitCode: 1,
          });
          expect(output()).toContain(problem);
          expect(output()).toContain(then);
          expect(output()).not.toContain('Updated');
        }
        const warn = vi
          .spyOn(logger, 'warn')
          .mockImplementation(() => undefined);
        await expect(
          refreshAgentsSections(root, async () => after),
        ).resolves.toBe(false);
        expect(warn).toHaveBeenCalledWith(expect.stringContaining(problem));
        expect(files()).toEqual(current);
        // Nothing to write, so nothing to say.
        await expect(sync(before)).resolves.toEqual({ success: true });
        expect(await check(before)).toEqual([]);

        rmSync(path(linked));
        cpSync(target, path(linked), { recursive: true });
        await expect(sync(after)).resolves.toEqual({ success: true });
        expect(await check(after)).toEqual([]);
        expect(agents()).toContain('| dates |');
      } finally {
        rmSync(outside, { recursive: true, force: true });
      }
    },
  );

  it('reads and keeps CRLF line endings', async () => {
    write('AGENTS.md', agents().replaceAll('\n', '\r\n'));
    expect(await check(before)).toEqual([]);
    expect(await check(after)).toHaveLength(1);
    await sync(after);
    expect(agents()).toContain('| dates |');
    expect(agents()).not.toMatch(/[^\r]\n/);
    expect(await check(after)).toEqual([]);
  });

  it.skipIf(process.getuid?.() === 0 || process.platform === 'win32')(
    'changes neither file when it can only write one',
    async () => {
      const current = files();
      chmodSync(path('.megamono/artifacts.json'), 0o444);
      await expect(sync(after)).resolves.toEqual({
        success: false,
        exitCode: 1,
      });
      expect(output()).toContain("Couldn't write AGENTS.md");
      expect(files()).toEqual(current);
    },
  );

  it.each(['megamono.json', '.megamono/artifacts.json'])(
    'refuses to guess when %s is broken',
    async (file) => {
      write(file, '{');
      const current = agents();
      await expect(sync(after)).resolves.toEqual({
        success: false,
        exitCode: 3,
      });
      expect(output()).toContain('agents-sync-preflight');
      expect(agents()).toBe(current);
    },
  );

  it('writes the same bytes whatever the order of projects, tags and targets', async () => {
    const projects = [MEGAMONO, WEB, DATES, { ...WEB, name: 'b', root: 'b' }];
    await sync(graphOf(...projects));
    const first = files();
    await sync(before);
    await sync(
      graphOf(
        ...[...projects].reverse().map((project) => ({
          ...project,
          tags: [...(project.tags ?? [])].reverse(),
          targets: [...(project.targets ?? [])].reverse(),
        })),
      ),
    );
    expect(files()).toEqual(first);
    // Nx versions infer different targets, such as this one.
    const inferred = projects.map((project) => ({
      ...project,
      targets: [...(project.targets ?? []), 'nx-release-publish'],
    }));
    expect(await check(graphOf(...inferred))).toEqual([]);
  });
});
