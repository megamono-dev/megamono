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
import {
  DEFAULT_MEGAMONO_CONFIG,
  megamonoConfigSchema,
  type ProjectNotesSetting,
} from '../config';
import { runRepositoryHealth } from '../health';
import {
  hashManagedText,
  readArtifactRegistryFromDisk,
  validateManagedArtifactRegistry,
  writeArtifactRegistryToDisk,
} from '../managed-artifacts';
import {
  PROJECT_NOTES_METADATA_KEY,
  type ProjectNotesMetadata,
} from '../project-notes';
import { readAgentsContext, workspaceFilesOnDisk } from './context';
import { agentsProjectsInGraph } from './freshness';
import { NOTE_MARKERS, POINTER_CONTENT, noteSlugs } from './notes';
import { applyAgentsSections, renderAgentsSections } from './sections';

interface TestProject {
  readonly name: string;
  readonly root: string;
  readonly tags?: readonly string[];
  /** Each target, with the description that its plugin gives it. */
  readonly targets?: Readonly<Record<string, string>>;
  readonly notes?: unknown;
}

const MEGAMONO: TestProject = {
  name: 'megamono',
  root: '.megamono',
  tags: ['type:app', 'scope:shared', 'platform:node'],
  targets: { check: '', tidy: '', agents: '' },
};
/** A web library, which needs no notes. */
const UI: TestProject = {
  name: 'acme-ui',
  root: 'libs/ui',
  tags: ['type:ui', 'scope:acme', 'platform:web'],
  targets: { build: 'Build the library.' },
};

const notes = (
  what: string,
  from: string,
  tools: readonly string[],
  generated: ProjectNotesMetadata['generated'],
): ProjectNotesMetadata => ({
  schemaVersion: 1,
  found: [{ what, from }],
  tools: [...tools],
  generated: [...generated],
  graph: [{ path: from, why: 'its paths make edges' }],
});
const APPLE: TestProject = {
  name: 'studio',
  root: 'apps/studio',
  tags: ['type:app', 'scope:acme', 'platform:apple'],
  targets: { build: 'Build with Xcode.', test: 'Test with Xcode.' },
  notes: notes(
    'Xcode app',
    'Studio.xcodeproj',
    ['xcodebuild'],
    [{ path: 'Studio.xcodeproj/project.pbxproj', why: 'Xcode writes it' }],
  ),
};
const CARGO: TestProject = {
  name: 'syncd',
  root: 'crates/syncd',
  tags: ['type:app', 'scope:acme', 'platform:rust'],
  targets: { clippy: 'Lint with Clippy.', build: 'Build the crate.' },
  notes: notes(
    'Rust app',
    'Cargo.toml',
    ['cargo'],
    [{ path: '../../Cargo.lock', why: 'Cargo writes it' }],
  ),
};
const WORKER: TestProject = {
  name: '@acme/edge',
  root: 'apps/edge',
  tags: ['type:app', 'scope:acme', 'platform:worker'],
  targets: { typegen: 'Write the types.', deploy: 'Deploy the Worker.' },
  notes: notes(
    'Cloudflare Worker',
    'wrangler.jsonc',
    ['wrangler'],
    [{ path: 'worker-configuration.d.ts', why: 'Wrangler writes it' }],
  ),
};
const RUN = 'npm exec -- nx run megamono:agents';

const graphOf = (...projects: readonly TestProject[]) =>
  ({
    nodes: Object.fromEntries(
      projects.map(({ name, root, tags = [], targets = {}, notes }) => [
        name,
        {
          name,
          type: 'app',
          data: {
            root,
            projectType: root.startsWith('libs/') ? 'library' : 'application',
            tags: [...tags],
            targets: Object.fromEntries(
              Object.entries(targets).map(([target, description]) => [
                target,
                {
                  executor: 'nx:noop',
                  ...(description ? { metadata: { description } } : {}),
                },
              ]),
            ),
            ...(notes
              ? { metadata: { [PROJECT_NOTES_METADATA_KEY]: notes } }
              : {}),
          },
        },
      ]),
    ),
    dependencies: Object.fromEntries(projects.map(({ name }) => [name, []])),
  }) as unknown as ProjectGraph;

const NOTE = 'crates/syncd/AGENTS.md';
const POINTER = 'crates/syncd/CLAUDE.md';

describe('notes for the projects whose tools need them', () => {
  let root: string;
  let printed: { level: string; text: string }[];
  const path = (file: string) => join(root, file);
  const read = (file: string) => readFileSync(path(file), 'utf8');
  const has = (file: string) => existsSync(path(file));
  const write = (file: string, content: string) => {
    mkdirSync(dirname(path(file)), { recursive: true });
    writeFileSync(path(file), content);
  };
  const output = () => printed.map(({ text }) => text).join('\n');
  const sync = (projects: readonly TestProject[], options = {}) => {
    printed = [];
    return executeAgentsSync(options, {
      root,
      projectGraph: graphOf(MEGAMONO, ...projects),
    });
  };
  const FAILED = { success: false, exitCode: 1 };
  /** Codes that the check reports about the agents files. */
  const check = async (projects: readonly TestProject[], options = {}) =>
    (
      await collectCheckFindings(options, {
        root,
        projectGraph: graphOf(MEGAMONO, ...projects),
      })
    ).diagnostics.filter(({ code }) =>
      /^(agents|managed-artifact)-/.test(code),
    );
  const health = async (projects: readonly TestProject[]) =>
    (
      await runRepositoryHealth({
        workspaceRoot: root,
        graph: graphOf(MEGAMONO, ...projects),
        config: megamonoConfigSchema.parse(JSON.parse(read('megamono.json'))),
        documents: [],
      })
    ).findings.filter(({ fingerprint }) => /agents/.test(fingerprint));
  const setting = (projectNotes?: ProjectNotesSetting) =>
    write(
      'megamono.json',
      JSON.stringify({
        ...DEFAULT_MEGAMONO_CONFIG,
        adoption: { ...DEFAULT_MEGAMONO_CONFIG.adoption, modules: ['agents'] },
        ...(projectNotes ? { agents: { projectNotes } } : {}),
      }),
    );
  const entries = () =>
    readArtifactRegistryFromDisk(root)
      .artifacts.filter(({ id }) => id.startsWith('agents.project'))
      .map(({ id, target }) => [id, target]);
  const everything = () =>
    execFileSync('find', ['.', '-type', 'f'], { cwd: root, encoding: 'utf8' })
      .split('\n')
      .filter(Boolean)
      .sort()
      .map((file) => [file, read(file)]);
  const eject = async (artifact: string) => {
    const tree = new FsTree(root, false);
    await workspaceEjectGenerator(tree, { artifact });
    flushChanges(root, tree.listChanges());
  };

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'megamono-notes-'));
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
    setting();
    mkdirSync(path('.megamono'));
    write('apps/studio/Studio.xcodeproj/project.pbxproj', '');
    write('crates/syncd/Cargo.toml', '');
    write('apps/edge/wrangler.jsonc', '{}');
    write('libs/ui/package.json', '{}');
    const sections = renderAgentsSections(
      readAgentsContext(
        workspaceFilesOnDisk(root),
        agentsProjectsInGraph(graphOf(MEGAMONO, UI)),
      ),
    );
    write('AGENTS.md', applyAgentsSections('# Ours\n', sections, []).source);
    writeArtifactRegistryToDisk(root, {
      schemaVersion: 1,
      artifacts: sections.map(({ id, body, startDelimiter, endDelimiter }) => ({
        id,
        module: 'agents',
        mode: 'managed-section' as const,
        target: 'AGENTS.md',
        sourceVersion: '0.0.1',
        templateHash: hashManagedText(body),
        installedHash: hashManagedText(body),
        state: 'managed' as const,
        ejectable: true,
        startDelimiter,
        endDelimiter,
      })),
    });
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  });

  it('writes one for Apple, Cargo and Cloudflare, and none for a web library', async () => {
    await expect(sync([APPLE, CARGO, WORKER, UI])).resolves.toEqual({
      success: true,
    });
    expect(output()).toContain(
      'Updated the project notes: apps/edge/AGENTS.md, apps/edge/CLAUDE.md, apps/studio/AGENTS.md and 3 more.',
    );
    for (const { root: folder, name, targets = {}, notes } of [
      APPLE,
      CARGO,
      WORKER,
    ]) {
      const note = read(`${folder}/AGENTS.md`);
      const { found, generated } = notes as ProjectNotesMetadata;
      const [{ what, from }] = found;
      expect(note).toContain(`## Notes for \`${name}\``);
      expect(note).toContain(`${what} discovered from \`${from}\`.`);
      for (const [target, description] of Object.entries(targets))
        expect(note).toContain(`- \`${target}\`: ${description.slice(0, -1)}`);
      expect(note).toContain(`- \`${generated[0].path}\`: `);
      expect(read(`${folder}/CLAUDE.md`)).toBe(POINTER_CONTENT);
    }
    expect(has('libs/ui/AGENTS.md')).toBe(false);
    expect(has('libs/ui/CLAUDE.md')).toBe(false);
    expect(entries()).toEqual([
      ['agents.project-pointer.acme-edge', 'apps/edge/CLAUDE.md'],
      ['agents.project-pointer.studio', 'apps/studio/CLAUDE.md'],
      ['agents.project-pointer.syncd', 'crates/syncd/CLAUDE.md'],
      ['agents.project.acme-edge', 'apps/edge/AGENTS.md'],
      ['agents.project.studio', 'apps/studio/AGENTS.md'],
      ['agents.project.syncd', 'crates/syncd/AGENTS.md'],
    ]);
    expect(validateManagedArtifactRegistry(root)).toEqual([]);
    const written = everything();
    await sync([UI, WORKER, CARGO, APPLE]);
    expect(everything()).toEqual(written);
    expect(output()).toContain('Nothing to change in the project notes.');
  });

  it('says what a crate needs, in full', async () => {
    await sync([CARGO]);
    expect(read(NOTE)).toMatchInlineSnapshot(`
      "<!-- megamono project start -->
      <!-- prettier-ignore-start -->

      ## Notes for \`syncd\`

      Rust app discovered from \`Cargo.toml\`.

      Generated by Megamono. The rules and the repository map are in the \`AGENTS.md\` at the root. Paths below start in this folder. After changing the project by hand, run \`npm exec -- nx run megamono:agents\`. Text outside this section is yours.

      ### Run it through Nx

      Use these targets instead of running \`cargo\` yourself: \`npm exec -- nx run syncd:<target>\`.

      - \`build\`: Build the crate
      - \`clippy\`: Lint with Clippy

      ### Don't hand-edit

      - \`../../Cargo.lock\`: Cargo writes it

      ### What changes the project graph

      - \`Cargo.toml\`: its paths make edges

      After changing one of these, run \`npm exec -- nx run megamono:check\`.

      <!-- prettier-ignore-end -->
      <!-- megamono project end -->
      "
    `);
  });

  it('links each note in the root map, and has no column without notes', async () => {
    await sync([UI]);
    expect(read('AGENTS.md')).not.toContain('Notes |');
    await sync([UI, CARGO, WORKER]);
    const rows = read('AGENTS.md')
      .split('\n')
      .filter((line) => line.startsWith('| '));
    expect(rows[0]).toMatch(/\| Notes \|$/);
    expect(rows.find((row) => row.includes('syncd'))).toContain(
      `[Notes](${NOTE})`,
    );
    expect(rows.find((row) => row.includes('acme/edge'))).toContain(
      '[Notes](apps/edge/AGENTS.md)',
    );
    expect(rows.find((row) => row.includes('acme-ui'))).not.toContain('Notes');
    await eject('agents.project.syncd');
    await sync([UI, CARGO, WORKER]);
    expect(read('AGENTS.md')).toContain(`[Notes](${NOTE})`);
  });

  describe('agents.projectNotes', () => {
    it('gives every project a note with "all"', async () => {
      setting('all');
      await sync([CARGO, UI]);
      expect(read('libs/ui/AGENTS.md')).toContain('Library for `web`.');
      expect(read('libs/ui/AGENTS.md')).not.toContain("Don't hand-edit");
      expect(read('libs/ui/AGENTS.md')).not.toContain('Paths below');
      expect(has('.megamono/AGENTS.md')).toBe(false);
    });

    it('removes what nobody edited with "none", and only that', async () => {
      write('apps/edge/AGENTS.md', '# Edge\n\nOurs.\n');
      await sync([APPLE, CARGO, WORKER]);
      write(NOTE, read(NOTE).replace('Rust app', 'Our Rust app'));
      setting('none');
      expect(
        (await check([APPLE, CARGO, WORKER])).map(({ code }) => code),
      ).toEqual(expect.arrayContaining(['agents-notes-stale']));
      const edited = read(NOTE);
      await expect(sync([APPLE, CARGO, WORKER])).resolves.toEqual({
        success: true,
      });
      expect(output()).toContain('Removed project notes that nothing needs');
      expect(output()).toContain('--artifact=agents.project.syncd');
      expect(has('apps/studio/AGENTS.md')).toBe(false);
      expect(has('apps/studio/CLAUDE.md')).toBe(false);
      expect(read('apps/edge/AGENTS.md')).toBe('# Edge\n\nOurs.\n');
      expect(read(NOTE)).toBe(edited);
      expect(read(POINTER)).toBe(POINTER_CONTENT);
      expect(read('AGENTS.md')).not.toContain('[Notes]');
    });
  });

  it('is reported by the check and health until megamono:agents runs', async () => {
    const [finding, ...others] = await check([CARGO, UI]);
    expect(finding).toEqual({
      severity: 'warning',
      code: 'agents-map-stale',
      path: 'AGENTS.md',
      message: expect.any(String),
    });
    expect(others).toEqual([
      {
        severity: 'warning',
        code: 'agents-notes-stale',
        path: NOTE,
        message: `Project notes are out of date: ${NOTE}, ${POINTER}. Run ${RUN}.`,
      },
    ]);
    expect(
      (await check([CARGO, UI], { ci: true })).map(({ severity }) => severity),
    ).toEqual(['error', 'error']);
    expect(await health([CARGO, UI])).toContainEqual(
      expect.objectContaining({
        fingerprint: 'agents-notes:stale',
        state: 'agents-notes-stale',
        recommendation: `Run ${RUN}.`,
      }),
    );
    const before = everything();
    await expect(sync([CARGO, UI], { check: true })).resolves.toEqual(FAILED);
    expect(output()).toContain(
      `Project notes are out of date: ${NOTE}, ${POINTER}. To update them, run ${RUN}.`,
    );
    expect(everything()).toEqual(before);
    await sync([CARGO, UI]);
    expect(await check([CARGO, UI], { ci: true })).toEqual([]);
    expect(await health([CARGO, UI])).toEqual([]);
    await expect(sync([CARGO, UI], { check: true })).resolves.toEqual({
      success: true,
    });
    const more = {
      ...CARGO,
      targets: { ...CARGO.targets, bench: 'Run the benchmarks.' },
    };
    expect((await check([more, UI])).map(({ code }) => code)).toEqual([
      'agents-notes-stale',
    ]);
    await sync([more, UI]);
    expect(read(NOTE)).toContain('- `bench`: Run the benchmarks');
  });

  describe("text that isn't Megamono's", () => {
    it.each([
      ['LF', '# Syncd\n\nRead this first.\n'],
      ['CRLF', '# Syncd\r\n\r\nRead this first.\r\n'],
      ['no newline at the end', '# Syncd'],
    ])('stays in an AGENTS.md with %s', async (_, ours) => {
      write(NOTE, ours);
      write(POINTER, 'Our own Claude file.\n');
      await sync([CARGO]);
      expect(read(NOTE).startsWith(ours)).toBe(true);
      expect(read(NOTE)).toContain('## Notes for `syncd`');
      if (ours.includes('\r')) expect(read(NOTE)).not.toMatch(/[^\r]\n/);
      expect(read(POINTER)).toBe('Our own Claude file.\n');
      expect(entries()).toEqual([['agents.project.syncd', NOTE]]);

      const after = ours.includes('\r') ? '\r\nMore.\r\n' : '\nMore.\n';
      write(NOTE, `${read(NOTE)}${after}`);
      expect(await check([CARGO])).toEqual([]);
      const changed = { ...CARGO, targets: { build: 'Build it again.' } };
      await sync([changed]);
      expect(read(NOTE)).toContain('- `build`: Build it again');
      expect(read(NOTE).startsWith(ours)).toBe(true);
      expect(read(NOTE).endsWith(after)).toBe(true);

      // Without the platform, only the section goes.
      await sync([{ ...changed, tags: [], notes: undefined }]);
      expect(read(NOTE).startsWith(ours)).toBe(true);
      expect(read(NOTE).endsWith(after)).toBe(true);
      expect(read(NOTE)).not.toContain('megamono');
      expect(read(POINTER)).toBe('Our own Claude file.\n');
      expect(entries()).toEqual([]);
    });

    const edits: readonly [string, (source: string) => string, RegExp][] = [
      [
        'new text',
        (source) => source.replace('Rust app', 'Our Rust app'),
        /Someone edited the project notes[^]*--artifact=agents\.project\.syncd/,
      ],
      [
        'no end marker',
        (source) => source.replace(NOTE_MARKERS.endDelimiter, ''),
        /Restore the section from Git/,
      ],
      ['no markers', () => 'Only our text.\n', /Restore the section from Git/],
    ];
    it.each(edits)('is never changed: %s', async (_, edit, advice) => {
      await sync([CARGO]);
      write(NOTE, edit(read(NOTE)));
      const edited = everything();
      const changed = { ...CARGO, targets: { build: 'Build it again.' } };
      await expect(sync([changed])).resolves.toEqual({ success: true });
      expect(everything()).toEqual(edited);
      expect(printed).toContainEqual({
        level: 'warn',
        text: expect.stringMatching(advice),
      });
      await expect(sync([changed], { check: true })).resolves.toEqual(FAILED);
      const codes = (await check([changed])).map(({ code }) => code);
      expect(codes).toHaveLength(1);
      expect(codes[0]).toMatch(/^managed-artifact-(modified|missing)$/);
      // Nor when nobody needs the note any more.
      await sync([]);
      rmSync(path('crates/syncd/Cargo.toml'));
      await sync([]);
      expect(read(NOTE)).toBe(
        edited.find(([file]) => file === `./${NOTE}`)?.[1],
      );
    });

    it('is left alone after someone ejects the note', async () => {
      await sync([CARGO]);
      await eject('agents.project.syncd');
      await eject('agents.project-pointer.syncd');
      write(NOTE, `${read(NOTE)}\nOurs now.\n`);
      const ours = [read(NOTE), read(POINTER)];
      const changed = { ...CARGO, targets: { build: 'Build it again.' } };
      await expect(sync([changed], { check: true })).resolves.toEqual({
        success: true,
      });
      setting('none');
      await sync([changed]);
      expect([read(NOTE), read(POINTER)]).toEqual(ours);
      expect(await check([changed], { ci: true })).toEqual([]);
    });

    it("isn't taken over when it has markers from somewhere else", async () => {
      const foreign = `Ours.\n${NOTE_MARKERS.startDelimiter}\nNot ours.\n${NOTE_MARKERS.endDelimiter}\n`;
      write(NOTE, foreign);
      await expect(sync([CARGO], { check: true })).resolves.toEqual(FAILED);
      await expect(sync([CARGO])).resolves.toEqual({ success: true });
      expect(read(NOTE)).toBe(foreign);
      expect(output()).toContain('has markers of a Megamono section');
      expect(output()).toContain('To keep all of its text as your own');
      expect(output()).not.toMatch(/delete everything|delete the file/i);
      expect(entries()).toEqual([]);
      expect(read('AGENTS.md')).not.toContain('[Notes]');
    });
  });

  it('does not write a deleted note again', async () => {
    await sync([CARGO]);
    rmSync(path(NOTE));
    await expect(sync([CARGO])).resolves.toEqual({ success: true });
    expect(output()).toContain(
      `There is no ${NOTE} to hold the project notes.`,
    );
    expect(has(NOTE)).toBe(false);
    await expect(sync([CARGO], { check: true })).resolves.toEqual(FAILED);
    expect((await check([CARGO])).map(({ code }) => code)).toEqual([
      'managed-artifact-missing',
    ]);
  });

  describe('a project that changes', () => {
    it('keeps its file when it gets another name', async () => {
      write(NOTE, '# Syncd\n');
      await sync([CARGO]);
      await sync([{ ...CARGO, name: 'daemon' }]);
      expect(read(NOTE)).toMatch(/^# Syncd\n/);
      expect(read(NOTE)).toContain('## Notes for `daemon`');
      expect(read(NOTE).split(NOTE_MARKERS.startDelimiter)).toHaveLength(2);
      expect(entries()).toEqual([
        ['agents.project-pointer.daemon', POINTER],
        ['agents.project.daemon', NOTE],
      ]);
      expect(await check([{ ...CARGO, name: 'daemon' }])).toEqual([]);
    });

    it('takes its notes along when its folder moves', async () => {
      write(NOTE, '# Syncd\n');
      await sync([CARGO]);
      renameSync(path('crates/syncd'), path('crates/daemon'));
      const moved = { ...CARGO, root: 'crates/daemon' };
      expect((await check([moved])).map(({ code }) => code)).toEqual([
        'agents-map-stale',
        'agents-notes-stale',
      ]);
      await sync([moved]);
      expect(read('crates/daemon/AGENTS.md')).toMatch(/^# Syncd\n/);
      expect(entries()).toEqual([
        ['agents.project-pointer.syncd', 'crates/daemon/CLAUDE.md'],
        ['agents.project.syncd', 'crates/daemon/AGENTS.md'],
      ]);
      expect(has('crates/syncd')).toBe(false);
      expect(await check([moved], { ci: true })).toEqual([]);
    });

    it('keeps an edit when its folder moves', async () => {
      await sync([CARGO]);
      write(NOTE, read(NOTE).replace('Rust app', 'Our Rust app'));
      const edited = read(NOTE);
      renameSync(path('crates/syncd'), path('crates/daemon'));
      const moved = { ...CARGO, root: 'crates/daemon' };
      await sync([moved]);
      await sync([moved]);
      expect(read('crates/daemon/AGENTS.md')).toBe(edited);
      expect(output()).toContain('Someone edited the project notes');
    });

    it('leaves no entries behind when its folder is deleted', async () => {
      await sync([CARGO, WORKER]);
      rmSync(path('crates/syncd'), { recursive: true });
      const [, finding] = await check([WORKER]);
      expect(finding).toMatchObject({ code: 'agents-notes-stale', path: NOTE });
      await sync([WORKER]);
      expect(entries()).toHaveLength(2);
      expect(has('crates/syncd')).toBe(false);
      expect(await check([WORKER], { ci: true })).toEqual([]);
    });

    it('leaves nothing of its own in a folder that has nothing else', async () => {
      await sync([CARGO]);
      rmSync(path('crates/syncd/Cargo.toml'));
      await sync([]);
      expect(has(NOTE)).toBe(false);
      expect(has(POINTER)).toBe(false);
      expect(entries()).toEqual([]);
    });

    it("keeps its notes on a machine that can't see it", async () => {
      await sync([CARGO]);
      const before = read(NOTE);
      await expect(sync([])).resolves.toEqual({ success: true });
      expect(read(NOTE)).toBe(before);
      expect(output()).toContain(
        "Nx doesn't list a project in crates/syncd now",
      );
      await expect(sync([], { check: true })).resolves.toEqual({
        success: true,
      });
      expect(entries()).toHaveLength(2);
    });

    it('gets its own notes when someone copies its folder', async () => {
      await sync([CARGO]);
      cpSync(path('crates/syncd'), path('crates/copy'), { recursive: true });
      await sync([CARGO, { ...CARGO, name: 'copy', root: 'crates/copy' }]);
      expect(read('crates/copy/AGENTS.md')).toContain('## Notes for `copy`');
      expect(read(NOTE)).toContain('## Notes for `syncd`');
      // Megamono didn't write the copy of CLAUDE.md, so it doesn't claim it.
      expect(entries()).toHaveLength(3);
    });
  });

  describe("a note that isn't Megamono's to write any more", () => {
    const DAEMON = 'crates/daemon/AGENTS.md';
    const renamed = { ...CARGO, name: 'daemon' };
    const moved = { ...CARGO, root: 'crates/daemon' };
    const both = { ...renamed, root: 'crates/daemon' };
    /** Another project that takes the old name, and maybe the old folder. */
    const newcomer = (root: string): TestProject => ({ ...CARGO, root });
    const move = () => renameSync(path('crates/syncd'), path('crates/daemon'));

    describe.each(['ejected', 'edited'])('because it is %s', (state) => {
      const freeze = async () => {
        write(NOTE, '# Syncd\n');
        await sync([CARGO]);
        if (state === 'ejected') await eject('agents.project.syncd');
        write(NOTE, read(NOTE).replace('Rust app', 'Our Rust app'));
        return read(NOTE);
      };
      const entryAt = (target: string) =>
        readArtifactRegistryFromDisk(root).artifacts.filter(
          (entry) => entry.target === target,
        );
      const steps: readonly [
        string,
        readonly (readonly [() => void, readonly TestProject[]])[],
        string,
      ][] = [
        ['a new name', [[() => undefined, [renamed]]], NOTE],
        ['a new folder', [[move, [moved]]], DAEMON],
        ['both at once', [[move, [both]]], DAEMON],
        [
          'both, one after the other',
          [
            [() => undefined, [renamed]],
            [move, [both]],
          ],
          DAEMON,
        ],
        [
          'its old name for a new project',
          [
            [() => undefined, [renamed]],
            [
              () => write('crates/new/Cargo.toml', ''),
              [renamed, newcomer('crates/new')],
            ],
          ],
          NOTE,
        ],
        [
          'its old name for a new project in the same run',
          [
            [
              () => write('crates/new/Cargo.toml', ''),
              [renamed, newcomer('crates/new')],
            ],
          ],
          NOTE,
        ],
        [
          'its old name and folder for a new project',
          [
            [
              () => {
                move();
                write('crates/syncd/Cargo.toml', '');
              },
              [both, newcomer('crates/syncd')],
            ],
          ],
          DAEMON,
        ],
      ];

      it.each(steps)('leaves it alone after %s', async (_, runs, target) => {
        const ours = await freeze();
        for (const [change, projects] of runs) {
          change();
          await sync(projects);
          const after = everything();
          await sync(projects);
          expect(everything()).toEqual(after);
          expect(output()).not.toMatch(/delete/i);
        }
        const [, projects] = runs[runs.length - 1];
        expect(read(target)).toBe(ours);
        expect(entryAt(target)).toMatchObject([
          { state: state === 'ejected' ? 'ejected' : 'managed' },
        ]);
        expect(
          validateManagedArtifactRegistry(root).filter(
            ({ path }) => path !== target,
          ),
        ).toEqual([]);
        // An edit still needs a decision, and the check still says so.
        await expect(sync(projects, { check: true })).resolves.toEqual(
          state === 'ejected' ? { success: true } : FAILED,
        );
        for (const { name, root } of projects)
          if (`${root}/AGENTS.md` !== target)
            expect(read(`${root}/AGENTS.md`)).toContain(
              `## Notes for \`${name}\``,
            );
      });
    });

    it('stays with its folder when two projects swap names', async () => {
      await sync([CARGO, WORKER]);
      await eject('agents.project.syncd');
      const ours = read(NOTE);
      const swapped = [
        { ...CARGO, name: WORKER.name },
        { ...WORKER, name: CARGO.name },
      ];
      await sync(swapped);
      await sync(swapped);
      expect(read(NOTE)).toBe(ours);
      expect(read('apps/edge/AGENTS.md')).toContain('## Notes for `syncd`');
      expect(await check(swapped, { ci: true })).toEqual([]);
    });

    it("asks when it can't tell whether a file is the ejected one", async () => {
      await sync([CARGO]);
      await eject('agents.project.syncd');
      // Nothing of Megamono's is left in it.
      write(NOTE, 'All ours.\n');
      move();
      await sync([both]);
      expect(read(DAEMON)).toBe('All ours.\n');
      expect(output()).toContain(
        `${DAEMON} may be the ejected file that was at ${NOTE}`,
      );
    });
  });

  it('keeps one note for two projects in one folder', async () => {
    write(NOTE, 'Ours.\n');
    const twin = { ...CARGO, name: 'twin' };
    await sync([twin, CARGO]);
    const before = everything();
    await sync([CARGO, twin]);
    expect(everything()).toEqual(before);
    expect(read(NOTE).split(NOTE_MARKERS.startDelimiter)).toHaveLength(2);
    expect(await check([CARGO, twin], { ci: true })).toEqual([]);
  });

  describe("a file that isn't UTF-8", () => {
    const latin1 = Buffer.from('R\xe9sum\xe9 rules\n', 'latin1');
    const utf16 = Buffer.from('\ufeff# My rules\r\n', 'utf16le');

    it.each([
      ['Latin-1', latin1],
      ['UTF-16', utf16],
    ])('is left alone as %s', async (_, bytes) => {
      writeFileSync(path(NOTE), bytes);
      await sync([CARGO, WORKER]);
      expect(readFileSync(path(NOTE))).toEqual(bytes);
      expect(output()).toContain(`${NOTE} isn't UTF-8`);
      expect(output()).toContain(RUN);
      expect(has(POINTER)).toBe(false);
      expect(has('apps/edge/AGENTS.md')).toBe(true);
      // Ours can also change to another encoding later.
      const other = Buffer.concat([
        readFileSync(path('apps/edge/AGENTS.md')),
        latin1,
      ]);
      writeFileSync(path('apps/edge/AGENTS.md'), other);
      await sync([CARGO, { ...WORKER, targets: { deploy: 'Changed.' } }]);
      setting('none');
      await sync([CARGO, WORKER]);
      expect(readFileSync(path('apps/edge/AGENTS.md'))).toEqual(other);
      expect(readFileSync(path(NOTE))).toEqual(bytes);
    });

    it('stops every write when it is the root AGENTS.md', async () => {
      const bytes = Buffer.concat([readFileSync(path('AGENTS.md')), latin1]);
      writeFileSync(path('AGENTS.md'), bytes);
      await expect(sync([CARGO])).resolves.toEqual(FAILED);
      expect(output()).toContain("AGENTS.md isn't UTF-8");
      expect(readFileSync(path('AGENTS.md'))).toEqual(bytes);
      expect(has(NOTE)).toBe(false);
    });
  });

  describe('a machine without a tool', () => {
    const SWIFT: TestProject = {
      name: 'Core',
      root: 'libs/core',
      tags: ['type:util', 'platform:apple'],
      targets: { build: 'Build Swift package Core.' },
      notes: notes(
        'Swift package',
        'Package.swift',
        ['swift'],
        [{ path: 'Package.resolved', why: 'SwiftPM writes it' }],
      ),
    };
    const tools: readonly [string, string, TestProject, string][] = [
      ['Cargo', '@megamono/nx-cargo', CARGO, 'Cargo.toml'],
      ['Swift', '@megamono/nx-apple', SWIFT, 'Package.swift'],
    ];

    it.each(tools)(
      'keeps the notes of a project.json project without %s',
      async (tool, plugin, project, manifest) => {
        write('nx.json', JSON.stringify({ plugins: [{ plugin }] }));
        write(`${project.root}/${manifest}`, '');
        await sync([project]);
        const note = `${project.root}/AGENTS.md`;
        const before = read(note);
        // The same row in the map, so this is about the notes alone.
        const unseen = { ...project, notes: undefined };
        expect(await check([unseen], { ci: true })).toEqual([]);
        expect(await health([unseen])).toEqual([]);
        await expect(sync([unseen], { check: true })).resolves.toEqual({
          success: true,
        });
        const warning = `If this machine doesn't have ${tool}, install it`;
        expect(output()).toContain(warning);
        for (const tags of [project.tags, ['type:util']]) {
          await sync([{ ...unseen, tags, targets: {} }]);
          expect(read(note)).toBe(before);
          expect(entries()).toHaveLength(2);
        }
        // With the tool back, or the manifest gone, the notes follow again.
        rmSync(path(`${project.root}/${manifest}`));
        await sync([unseen]);
        expect(read(note)).not.toContain('discovered from');
      },
    );

    it('still removes the notes when the setting says none', async () => {
      write('nx.json', JSON.stringify({ plugins: ['@megamono/nx-cargo'] }));
      await sync([CARGO]);
      setting('none');
      await sync([{ ...CARGO, notes: undefined }]);
      expect(has(NOTE)).toBe(false);
      expect(entries()).toEqual([]);
    });
  });

  it('says so when two plugins find one project', async () => {
    const worker = WORKER.notes as ProjectNotesMetadata;
    const render = { what: 'Render service', from: '../../render.yaml' };
    await sync([
      { ...WORKER, notes: { ...worker, found: [...worker.found, render] } },
    ]);
    expect(read('apps/edge/AGENTS.md')).toContain(
      'Cloudflare Worker discovered from `wrangler.jsonc`. Render service discovered from `../../render.yaml`.',
    );
  });

  describe('links and odd paths', () => {
    it('keeps a CLAUDE.md that AGENTS.md links to', async () => {
      write(POINTER, '# Syncd\n');
      symlinkSync('CLAUDE.md', path(NOTE));
      await sync([CARGO]);
      expect(lstatSync(path(NOTE)).isSymbolicLink()).toBe(true);
      expect(read(POINTER)).toMatch(/^# Syncd\n[^]*## Notes for `syncd`/);
      expect(entries()).toEqual([['agents.project.syncd', NOTE]]);
      expect(await check([CARGO], { ci: true })).toEqual([]);
    });

    it.each(['inside', 'outside'])(
      'never writes through a link to a file %s the repository',
      async (where) => {
        const shared =
          where === 'inside'
            ? root
            : mkdtempSync(join(tmpdir(), 'megamono-notes-shared-'));
        try {
          const target = join(shared, 'SHARED.md');
          writeFileSync(target, 'Shared.\n');
          symlinkSync(target, path(NOTE));
          await sync([CARGO, WORKER]);
          expect(readFileSync(target, 'utf8')).toBe('Shared.\n');
          expect(output()).toMatch(/is a symbolic link/);
          expect(has(POINTER)).toBe(false);
          expect(read('apps/edge/AGENTS.md')).toContain('## Notes for');
          expect(read('AGENTS.md')).not.toContain(NOTE);
        } finally {
          if (where === 'outside') rmSync(shared, { recursive: true });
        }
      },
    );

    it('skips a project outside the repository, or at its root', async () => {
      const before = everything().length;
      await sync([
        { ...CARGO, root: '../elsewhere' },
        { ...WORKER, root: '.' },
      ]);
      expect(entries()).toEqual([]);
      expect(everything()).toHaveLength(before);
    });

    it('gives odd names an ID, a command and a link that work', async () => {
      write('apps/My App (new)/Package.swift', '');
      const odd = { ...APPLE, name: 'My App (new)', root: 'apps/My App (new)' };
      await sync([odd]);
      expect(entries()[1]).toEqual([
        'agents.project.my-app-new-',
        'apps/My App (new)/AGENTS.md',
      ]);
      expect(read('apps/My App (new)/AGENTS.md')).toContain(
        "nx run 'My App (new):<target>'",
      );
      expect(read('AGENTS.md')).toContain(
        '[Notes](apps/My%20App%20%28new%29/AGENTS.md)',
      );
      expect(validateManagedArtifactRegistry(root)).toEqual([]);
      expect(await check([odd], { ci: true })).toEqual([]);
    });

    it('never gives two projects one ID', () => {
      const slugs = noteSlugs([
        '@acme/web',
        'acme-web',
        'ACME/web',
        'api',
        '@',
      ]);
      expect(new Set(slugs.values()).size).toBe(5);
      expect(slugs.get('api')).toBe('api');
      expect(slugs.get('@acme/web')).toMatch(/^acme-web-[0-9a-f]{8}$/);
      for (const slug of slugs.values())
        expect(`agents.project.${slug}`).toMatch(
          /^[a-z][a-z0-9-]*(?:\.[a-z0-9-]+)*$/,
        );
      expect(noteSlugs(['@acme/web']).get('@acme/web')).toBe('acme-web');
    });
  });

  describe('packages with different versions', () => {
    it('writes a shorter note when the plugin says nothing', async () => {
      await sync([{ ...CARGO, notes: undefined }]);
      expect(read(NOTE)).toContain('Rust app.');
      expect(read(NOTE)).toContain('- `clippy`: Lint with Clippy');
      expect(read(NOTE)).not.toContain("Don't hand-edit");
    });

    it.each([
      ['a later version', { ...(CARGO.notes as object), schemaVersion: 2 }],
      ['text', 'Rust'],
      [
        'no lists',
        {
          schemaVersion: 1,
          found: [{ what: 'Rust app', from: 'Cargo.toml' }],
        },
      ],
      [
        'a bad list',
        { ...(CARGO.notes as object), generated: [{ path: 1 }, 2] },
      ],
    ])('still writes a note from %s', async (_, notes) => {
      await expect(sync([{ ...CARGO, notes }])).resolves.toEqual({
        success: true,
      });
      expect(read(NOTE)).toContain('- `clippy`: Lint with Clippy');
      expect(read(NOTE)).not.toContain('undefined');
    });

    it('lists a file once when two plugins name it', async () => {
      const once = CARGO.notes as ProjectNotesMetadata;
      const twice = {
        ...once,
        generated: [...once.generated, ...once.generated],
        tools: ['cargo', 'cargo'],
      };
      await sync([{ ...CARGO, notes: twice }]);
      expect(read(NOTE).split('`../../Cargo.lock`')).toHaveLength(2);
      expect(read(NOTE)).toContain('running `cargo` yourself');
    });
  });

  it('waits for Laravel, whose setup needs an empty folder', async () => {
    const api: TestProject = {
      name: 'api',
      root: 'apps/api',
      tags: ['type:app', 'platform:php'],
      targets: { setup: '' },
    };
    write('apps/api/project.json', '{}');
    await sync([api]);
    expect(has('apps/api/AGENTS.md')).toBe(false);
    write('apps/api/composer.json', '{}');
    write('apps/api/AGENTS.md', "Laravel's.\n");
    await sync([api]);
    expect(read('apps/api/AGENTS.md')).toMatch(
      /^Laravel's\.\n[^]*## Notes for `api`/,
    );
  });

  it("loses nobody's text in any order of changes", async () => {
    let seed = 49;
    const random = (below: number) => {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      return Math.floor(seed / 65536) % below;
    };
    const pick = <T>(choices: readonly T[]) => choices[random(choices.length)];
    const ours = () =>
      everything()
        .flatMap(([file, text]) =>
          file.startsWith('./c/') ? (text.match(/TOKEN\d+;/g) ?? []) : [],
        )
        .sort();
    for (let round = 0; round < 12; round++) {
      let token = 0;
      const log = [`round ${round}`];
      const ejected = new Set<string>();
      rmSync(path('c'), { recursive: true, force: true });
      setting();
      const crate = (name: string, root: string) => {
        write(`${root}/Cargo.toml`, '');
        return { ...CARGO, name, root };
      };
      const projects = ['a', 'b', 'd'].map((name) => crate(name, `c/${name}`));
      const rename = (name: string) =>
        projects.some((project) => project.name === name) ? undefined : name;
      const actions: Record<string, (index: number, file: string) => void> = {
        rename: (index) => {
          const { name } = projects[index];
          projects[index].name = rename(pick(['a', 'b', 'd', 'e'])) ?? name;
        },
        move: (index, file) => {
          const from = projects[index].root;
          const to = `c/${pick(['a', 'b', 'd', 'g'])}`;
          if (has(to)) return;
          renameSync(path(from), path(to));
          projects[index].root = to;
          if (ejected.delete(file)) ejected.add(`${to}/AGENTS.md`);
        },
        add: (index) => {
          const name = rename(pick(['a', 'b', 'd', 'e']));
          const folder = `c/n${index}${token++}`;
          if (name) projects.push(crate(name, folder));
        },
        top: (_, file) =>
          write(file, `TOKEN${++token};\n${has(file) ? read(file) : ''}`),
        edit: (_, file) => {
          if (has(file))
            write(file, read(file).replace('Rust app', `TOKEN${++token};`));
        },
        eject: (_, file) => {
          const registry = readArtifactRegistryFromDisk(root);
          const source = has(file) ? read(file) : '';
          const { startDelimiter, endDelimiter } = NOTE_MARKERS;
          const entry = registry.artifacts.find(
            ({ target, state }) => target === file && state !== 'ejected',
          );
          if (!entry || !source.includes(startDelimiter)) return;
          write(
            file,
            source.replace(startDelimiter, '').replace(endDelimiter, ''),
          );
          writeArtifactRegistryToDisk(root, {
            ...registry,
            artifacts: registry.artifacts.map((artifact) =>
              artifact === entry ? { ...entry, state: 'ejected' } : artifact,
            ),
          });
          ejected.add(file);
        },
        untag: (index) => {
          Object.assign(projects[index], { tags: [], notes: undefined });
        },
        setting: () => setting(pick(['none', 'platform', 'all'])),
        crlf: (_, file) => {
          if (has(file)) write(file, read(file).replace(/\r?\n/g, '\r\n'));
        },
      };
      for (let step = 0; step < 9; step++) {
        const index = random(projects.length);
        const action = pick(Object.keys(actions));
        actions[action](index, `${projects[index].root}/AGENTS.md`);
        log.push(`${action} ${index}`);
        if (random(2)) continue;
        const before = [ours(), [...ejected].map(read)];
        await sync(projects);
        log.push('sync');
        const after = everything();
        await sync(projects);
        expect([ours(), [...ejected].map(read)], log.join()).toEqual(before);
        expect(everything(), log.join()).toEqual(after);
      }
    }
  });

  it.skipIf(process.getuid?.() === 0 || process.platform === 'win32')(
    'changes nothing when one file is read-only',
    async () => {
      const before = everything();
      chmodSync(path('.megamono/artifacts.json'), 0o444);
      await expect(sync([APPLE, CARGO])).resolves.toEqual(FAILED);
      expect(everything()).toEqual(before);
    },
  );
});
