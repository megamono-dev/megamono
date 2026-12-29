import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { logger, type ProjectGraph } from '@nx/devkit';
import { flushChanges, FsTree } from 'nx/src/generators/tree';
import { expectReportsToMatch } from '../../../tests/report-schema';
import { executeTidy } from '../../executors/tidy/tidy';
import { tidyGenerator } from '../../generators/tidy/tidy';
import type { TidyGeneratorSchema } from '../../generators/tidy/schema';
import { AGENTS_SECTIONS, type AgentsSectionId } from '../agents/sections';
import { DEFAULT_MEGAMONO_CONFIG } from '../config';
import {
  projectDocumentPath,
  type DocsLayout,
  type ProjectDocumentType,
} from '../docs-layout';
import { featureDocsSection } from '../feature-docs';
import { renderHealthIssueBody } from '../health-issue';
import {
  hashArtifactBytes,
  hashArtifactFileSet,
  readArtifactRegistryFromDisk,
  renderArtifactRegistry,
  usesCrlf,
  validateManagedArtifactRegistry,
  writeArtifactRegistryToDisk,
} from '../managed-artifacts';
import {
  applyManagedSkillTemplates,
  loadManagedSkillTemplates,
  type ManagedSkillTemplate,
} from '../managed-skills';
import { findRepository } from '../relayout-git';
import { startRun } from '../relayout-journal';
import { TIDY_FIXES } from './fixes';
import { STALE_WORKTREE } from './fixes/stale-worktree';
import { withTidyPlan } from './health';
import { interruptedTidy, markWriting } from './interrupted';
import { addToJsonList, removeJsonProperty, setJsonString } from './json-edit';
import { parseGroups, planTidy, tidyGroups } from './plan';
import { renderTidyPlan } from './render';
import { TIDY_OUTPUT_FILE } from './recheck';
import { runTidy, TidyStopped } from './run';
import { surveyFindings, surveyWorkspace } from './survey';
import type {
  TidyDecisionItem,
  TidyFix,
  TidyItem,
  TidyReport,
  TidySafeItem,
} from './types';
import { writePlan } from './write';

const NOW = '2026-12-22T12:00:00.000Z';

const roots: string[] = [];
let printed: string[] = [];
let errors: string[] = [];

beforeEach(() => {
  printed = [];
  errors = [];
  // Check picks the ci profile from this.
  vi.stubEnv('CI', '');
  vi.spyOn(logger, 'info').mockImplementation((text) => {
    printed.push(String(text));
  });
  vi.spyOn(logger, 'error').mockImplementation((text) => {
    errors.push(String(text));
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true });
});

type Files = Readonly<Record<string, string>>;

function git(root: string, ...args: readonly string[]): string {
  return execFileSync(
    'git',
    [
      '-C',
      root,
      '-c',
      'user.name=Fixture',
      '-c',
      'user.email=fixture@example.com',
      '-c',
      'commit.gpgsign=false',
      ...args,
    ],
    { encoding: 'utf8' },
  );
}

function commit(root: string, date = '2026-12-20T12:00:00Z'): void {
  git(root, 'add', '-A');
  execFileSync(
    'git',
    [
      '-C',
      root,
      '-c',
      'user.name=Fixture',
      '-c',
      'user.email=fixture@example.com',
      '-c',
      'commit.gpgsign=false',
      'commit',
      '-qm',
      'fixture',
    ],
    {
      env: {
        ...process.env,
        GIT_AUTHOR_DATE: date,
        GIT_COMMITTER_DATE: date,
      },
    },
  );
}

function write(root: string, files: Files): void {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }
}

function doc(values: Record<string, unknown>, body = '# Fixture\n'): string {
  const data = {
    visibility: 'internal',
    projects: ['web'],
    topics: ['architecture'],
    summary: 'A fixture.',
    date: '2026-12-01',
    supersedes: null,
    references: [],
    external_references: [],
    ...values,
  };
  return `---\n${Object.entries(data)
    .filter(([, value]) => value !== undefined)
    .map(([key, value]) => `${key}: ${JSON.stringify(value)}`)
    .join('\n')}\n---\n\n${body}`;
}

const plan = (
  id: string,
  values: Record<string, unknown> = {},
  body?: string,
) =>
  doc(
    {
      id,
      type: 'plan',
      status: 'completed',
      completed_at: '2026-12-10T00:00:00.000Z',
      ...values,
    },
    body,
  );

const report = (id: string, values: Record<string, unknown> = {}) =>
  doc({
    id,
    type: 'report',
    status: 'generated',
    producer: 'fixture',
    generated_at: '2026-01-05T00:00:00.000Z',
    date: '2026-01-05',
    ...values,
  });

const spec = (
  id: string,
  values: Record<string, unknown> = {},
  body?: string,
) => doc({ id, type: 'spec', status: 'accepted', ...values }, body);

/** Where the web project's document goes in a layout. */
const at = (
  layout: DocsLayout,
  type: ProjectDocumentType,
  name: string,
  archived = false,
) =>
  projectDocumentPath({
    layout,
    type,
    project: 'web',
    name,
    archived,
    docsRoot: 'docs',
  });

interface Project {
  readonly name: string;
  readonly root: string;
  readonly type?: 'app' | 'lib';
  readonly tags: readonly string[];
  readonly projectType?: 'application' | 'library';
  readonly metadata?: Readonly<Record<string, unknown>>;
  readonly targets?: Readonly<Record<string, { readonly executor: string }>>;
  readonly dependsOn?: readonly string[];
  /** Keep the tags in package.json. */
  readonly inPackage?: boolean;
}

const TAGS = ['type:util', 'scope:shared', 'platform:node'];
const WEB: Project = {
  name: 'web',
  root: 'apps/web',
  type: 'app',
  projectType: 'application',
  tags: ['type:app', 'scope:shop', 'platform:web', 'visibility:internal'],
};

/** A real folder in Git, with the graph Nx would build for it. */
function workspace(
  options: {
    readonly files?: Files;
    readonly projects?: readonly Project[];
    readonly config?: Record<string, unknown>;
    readonly prepare?: (root: string) => void;
    readonly git?: boolean;
    readonly layout?: DocsLayout;
  } = {},
): { readonly root: string; readonly graph: ProjectGraph } {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'megamono-tidy-spec-')));
  roots.push(root);
  const { layout = 'nested' } = options;
  const projects = options.projects ?? [WEB];
  const graph = {
    nodes: Object.fromEntries(
      projects.map(({ name, root: at, type = 'lib', ...project }) => [
        name,
        {
          name,
          type,
          data: {
            root: at,
            tags: project.tags,
            projectType:
              project.projectType ??
              (type === 'app' ? 'application' : 'library'),
            ...(project.metadata ? { metadata: project.metadata } : {}),
            ...(project.targets ? { targets: project.targets } : {}),
          },
        },
      ]),
    ),
    dependencies: Object.fromEntries(
      projects.map(({ name, dependsOn = [] }) => [
        name,
        dependsOn.map((target) => ({ source: name, target, type: 'static' })),
      ]),
    ),
  } as unknown as ProjectGraph;
  write(root, {
    'package.json': '{ "name": "@fixture/source", "private": true }\n',
    'nx.json': '{}\n',
    '.megamono/artifacts.json': '{ "schemaVersion": 1, "artifacts": [] }\n',
    'megamono.json': `${JSON.stringify(
      {
        ...DEFAULT_MEGAMONO_CONFIG,
        adoption: {
          ...DEFAULT_MEGAMONO_CONFIG.adoption,
          modules: ['docs', 'lint', 'health'],
        },
        docs: { ...DEFAULT_MEGAMONO_CONFIG.docs, layout },
        ...options.config,
      },
      null,
      2,
    )}\n`,
    ...Object.fromEntries(
      projects.map(({ name, root: at, tags, inPackage }) =>
        inPackage
          ? [
              `${at}/package.json`,
              `${JSON.stringify({ name, version: '1.0.0', nx: { tags } }, null, 2)}\n`,
            ]
          : [
              `${at}/project.json`,
              `${JSON.stringify({ name, tags }, null, 2)}\n`,
            ],
      ),
    ),
    [at(layout, 'spec', '01-web.md')]: spec('spec-web-0001', {
      projects: projects.map(({ name }) => name),
    }),
    ...options.files,
  });
  options.prepare?.(root);
  if (options.git !== false) {
    git(root, 'init', '-q', '-b', 'main');
    commit(root);
  }
  return { root, graph };
}

/** Keep the graph in step with the tags on disk, as Nx does in a new process. */
function reload(root: string, graph: ProjectGraph): ProjectGraph {
  return {
    ...graph,
    nodes: Object.fromEntries(
      Object.entries(graph.nodes).map(([name, node]) => {
        const folder = join(root, node.data.root);
        const tags = existsSync(join(folder, 'project.json'))
          ? JSON.parse(readFileSync(join(folder, 'project.json'), 'utf8')).tags
          : JSON.parse(readFileSync(join(folder, 'package.json'), 'utf8')).nx
              ?.tags;
        return [name, { ...node, data: { ...node.data, tags: tags ?? [] } }];
      }),
    ),
  } as ProjectGraph;
}

type Fixture = ReturnType<typeof workspace>;

async function planned(
  { root, graph }: Fixture,
  options: Parameters<typeof planTidy>[1] & {
    readonly profile?: 'migration' | 'ci';
  } = {},
) {
  const { profile, ...rest } = options;
  return planTidy(
    await surveyWorkspace({
      root,
      graph: reload(root, graph),
      now: new Date(NOW),
      ...(profile ? { profile } : {}),
    }),
    rest,
  );
}

/** What `nx g @megamono/plugin:tidy` does. */
async function tidy(
  fixture: Fixture,
  options: TidyGeneratorSchema = {},
  fixes?: readonly TidyFix[],
): Promise<TidyReport> {
  const output = join(
    mkdtempSync(join(tmpdir(), 'megamono-tidy-report-')),
    'report.json',
  );
  roots.push(dirname(output));
  vi.stubEnv(TIDY_OUTPUT_FILE, output);
  try {
    await tidyGenerator(
      new FsTree(fixture.root, false),
      { now: NOW, ...options },
      {
        ...(fixes ? { fixes } : {}),
        loadGraph: async () => reload(fixture.root, fixture.graph),
        recheck: async ({ only }) =>
          (await planned(fixture, { only, fixes })).report,
      },
    );
  } catch (error) {
    if (!(error instanceof TidyStopped)) throw error;
  }
  return JSON.parse(readFileSync(output, 'utf8')) as TidyReport;
}

function hashes(root: string): Readonly<Record<string, string>> {
  return Object.fromEntries(
    readdirSync(root, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => join(entry.parentPath, entry.name).slice(root.length + 1))
      .filter((path) => !path.startsWith('.git/'))
      .sort()
      .map((path) => [
        path,
        createHash('sha256')
          .update(readFileSync(join(root, path)))
          .digest('hex'),
      ]),
  );
}

const read = (root: string, path: string) =>
  readFileSync(join(root, path), 'utf8');
const safe = (items: readonly TidyItem[]) =>
  items.filter((item): item is TidySafeItem => item.safe);
const decisions = (items: readonly TidyItem[]) =>
  items.filter((item): item is TidyDecisionItem => !item.safe);
const byFix = (items: readonly TidyItem[], fix: string) =>
  safe(items).filter((item) => item.fix === fix);

function skill(name: string): ManagedSkillTemplate {
  const template = loadManagedSkillTemplates().find(
    (candidate) => candidate.name === name,
  );
  if (!template) throw new Error(`No ${name} skill.`);
  return template;
}

function installSkills(
  root: string,
  templates: readonly ManagedSkillTemplate[],
  version?: string,
): void {
  const tree = new FsTree(root, false);
  applyManagedSkillTemplates(tree, templates, version);
  flushChanges(root, tree.listChanges());
}

/** AGENTS.md with Megamono's sections, as an older run would have left them. */
function installAgents(
  root: string,
  body = '\nOlder text.\n',
  edited?: AgentsSectionId,
): void {
  const registry = readArtifactRegistryFromDisk(root);
  const hash = hashArtifactBytes(body);
  write(root, {
    'AGENTS.md': `# Ours\n\n${AGENTS_SECTIONS.map(
      ({ id, startDelimiter, endDelimiter }) =>
        `${startDelimiter}${body}${id === edited ? 'By hand.\n' : ''}${endDelimiter}\n`,
    ).join('\n')}\nKept.\n`,
  });
  writeArtifactRegistryToDisk(root, {
    ...registry,
    artifacts: [
      ...registry.artifacts,
      ...AGENTS_SECTIONS.map(({ id, startDelimiter, endDelimiter }) => ({
        id,
        module: 'agents' as const,
        mode: 'managed-section' as const,
        target: 'AGENTS.md',
        sourceVersion: '0.0.1',
        templateHash: hash,
        installedHash: hash,
        state: 'managed' as const,
        ejectable: true,
        startDelimiter,
        endDelimiter,
      })),
    ],
  });
}

/** Relative links in Markdown that lead nowhere. */
function brokenLinks(root: string): readonly string[] {
  return Object.keys(hashes(root))
    .filter((path) => path.endsWith('.md'))
    .flatMap((path) =>
      [...read(root, path).matchAll(/\]\(([^)#:]+)[^)]*\)/g)]
        .filter(([, link]) => !existsSync(join(root, dirname(path), link)))
        .map(([, link]) => `${path}: ${link}`),
    );
}

/** The skill as an older plugin shipped it. */
function older(name: string): ManagedSkillTemplate {
  const template = skill(name);
  const files = {
    ...template.files,
    'SKILL.md': `${template.files['SKILL.md']}\nOlder text.\n`,
  };
  return { ...template, files, templateHash: hashArtifactFileSet(files) };
}

/** One finding for each safe fix, and one for each kind of decision. */
function seeded(): Fixture {
  return workspace({
    config: {
      cache: { maxSize: '5GB' },
      conventions: {
        ...DEFAULT_MEGAMONO_CONFIG.conventions,
        packageManager: 'pnpm',
      },
      worktrees: { packages: 'global-store' },
    },
    projects: [
      {
        ...WEB,
        tags: ['scope:shop', 'platform:web', 'visibility:internal'],
        dependsOn: ['shop-ui', 'secret'],
      },
      {
        name: 'phone',
        root: 'packages/phone',
        tags: ['type:app', 'scope:shop', 'visibility:internal'],
        type: 'app',
        targets: { build: { executor: '@megamono/nx-apple:xcode' } },
        inPackage: true,
      },
      {
        name: 'shop-ui',
        root: 'packages/shop-ui',
        tags: ['type:ui', 'platform:web'],
      },
      {
        name: 'secret',
        root: 'packages/secret',
        tags: ['type:feature', 'scope:other', 'platform:web'],
      },
      { name: 'unused', root: 'packages/unused', tags: TAGS },
    ],
    files: {
      'nx.json': '{ "cacheDirectory": ".nx/cache" }\n',
      'pnpm-workspace.yaml': 'packages:\n  - apps/*\n',
      'apps/web/src/main.ts': 'export const main = 1;\n',
      'apps/web/package.json':
        '{ "name": "@fixture/web", "dependencies": { "zod": "^3.0.0" } }\n',
      'packages/unused/package.json':
        '{ "name": "@fixture/unused", "version": "1.0.0", "dependencies": { "zod": "^4.0.0" } }\n',
      '.claude/skills/extra/SKILL.md': '# Another tool\n',
      'docs/INDEX.md': '# Old index\n',
      'docs/plans/web/20261201-done.md': plan('plan-web-20261201-done', {
        references: ['spec-web-0001'],
      }),
      'docs/plans/web/20260101-slow.md': plan('plan-web-20260101-slow', {
        status: 'backlog',
        completed_at: undefined,
        date: '2026-01-01',
      }),
      'docs/reports/20260105-old.md': report('report-old-20260105T000000Z'),
      'docs/specs/web/02-topic.md': spec('spec-web-0002', {
        topics: ['checkout'],
      }),
      'docs/specs/web/03-gone.md': spec('spec-web-0003', {
        projects: ['gone'],
        references: ['spec-web-0091'],
      }),
      'docs/decisions/20260101-public.md': doc({
        id: 'decision-20260101-public',
        type: 'decision',
        status: 'accepted',
        visibility: 'public',
        visibility_reviewed_at: '2020-01-01T00:00:00.000Z',
      }),
    },
    prepare: (root) => {
      installSkills(root, [older('plan-sync')], '0.0.1');
      installSkills(root, [skill('drift-check')]);
      appendFileSync(
        join(root, '.agents/skills/drift-check/SKILL.md'),
        '\nMy own rule.\n',
      );
      installAgents(root);
    },
  });
}

describe('megamono tidy', () => {
  it('sorts every finding into a safe fix or a decision, and writes nothing', async () => {
    const fixture = seeded();
    const before = hashes(fixture.root);
    const { report: found } = await planned(fixture);
    expect(hashes(fixture.root)).toEqual(before);
    expect(
      [...new Set(safe(found.items).map(({ fix }) => fix))].sort(),
    ).toEqual(
      TIDY_FIXES.map(({ id }) => id)
        // Always a question.
        .filter((id) => id !== STALE_WORKTREE)
        .sort(),
    );
    const needed = decisions(found.items);
    const decision = (code: string, about: string) =>
      needed.find(
        (item) => item.code === code && JSON.stringify(item).includes(about),
      );
    expect(decision('module-boundaries', 'secret')?.skill).toBe(
      'structure-review',
    );
    expect(decision('require-tags', 'shop-ui')).toMatchObject({
      subject: 'scope',
      next: expect.stringContaining('scope:shop'),
    });
    expect(decision('orphaned', 'unused')).toMatchObject({
      skill: 'archive-review',
      next: expect.stringContaining('Last changed 2026-12-20'),
    });
    expect(
      needed.find(({ check }) => check === 'dependency-alignment'),
    ).toMatchObject({ skill: 'dependency-review' });
    expect(decision('missing-project', 'gone')?.skill).toBe('drift-check');
    expect(decision('docs-reference-integrity', 'spec-web-0091')?.next).toMatch(
      /spec-web-0001/,
    );
    expect(decision('managed-artifact-modified', 'drift-check')?.command).toBe(
      'pnpm exec nx g @megamono/plugin:workspace-eject skill.drift-check',
    );
    expect(found.summary).toEqual({
      findings: found.items.length,
      safe: safe(found.items).length,
      decisions: needed.length,
    });
  });

  it('prints the same plan as text and as JSON', async () => {
    const fixture = seeded();
    const json = await tidy(fixture);
    const text = printed.join('\n');
    expect(json.status).toBe('planned');
    expect(text).toContain(`megamono tidy · ${json.summary.findings} findings`);
    expect(text).toContain(`Will fix with --yes (${json.summary.safe})`);
    expect(text).toContain(`Needs you (${json.summary.decisions})`);
    for (const item of json.items) {
      expect(text).toContain(item.summary);
      if (!item.safe) expect(text).toContain(item.next);
    }
    for (const { path } of json.changes)
      if (path !== '.megamono/artifacts.json') expect(text).toContain(path);
    const matches = expectReportsToMatch('tidy-plan.schema.json', [json]);
    // Health can get new checks, for a safe fix and for a decision.
    for (const safe of [true, false]) {
      const items = json.items.filter((item) => item.safe === safe);
      expect(items).not.toHaveLength(0);
      const later = items.map((item) => ({ ...item, check: 'added-later' }));
      expect(
        matches(JSON.parse(JSON.stringify({ ...json, items: later }))),
      ).toBe(true);
    }
  });

  it('applies exactly the safe fixes, then has nothing left to apply', async () => {
    const fixture = seeded();
    const before = hashes(fixture.root);
    const first = await tidy(fixture, { yes: true });
    expect(first.error).toBeUndefined();
    expect(first.status).toBe('applied');
    expect(first.remaining?.summary.safe).toBe(0);
    expect(first.remaining?.summary.decisions).toBeGreaterThan(0);
    const after = hashes(fixture.root);
    const touched = [
      ...new Set([...Object.keys(before), ...Object.keys(after)]),
    ].filter((path) => before[path] !== after[path]);
    expect(touched.sort()).toEqual(
      [
        ...new Set(
          first.changes.flatMap(({ path, from }) =>
            from ? [path, from] : path,
          ),
        ),
      ].sort(),
    );
    for (const path of [
      'apps/web/src/main.ts',
      '.claude/skills/extra/SKILL.md',
      '.agents/skills/drift-check/SKILL.md',
      'docs/specs/web/01-web.md',
      'docs/specs/web/02-topic.md',
      'docs/specs/web/03-gone.md',
      'docs/decisions/20260101-public.md',
    ])
      expect(after[path], path).toBe(before[path]);
    commit(fixture.root);
    const second = await tidy(fixture, { yes: true });
    expect(second.summary.safe).toBe(0);
    expect(second.changes).toEqual([]);
    expect(hashes(fixture.root)).toEqual(after);
  });

  it('limits a run to the groups in --only', async () => {
    const fixture = seeded();
    const { report: tags } = await planned(fixture, { only: ['tags'] });
    expect(new Set(tags.items.map(({ group }) => group))).toEqual(
      new Set(['tags']),
    );
    expect(tags.changes.map(({ path }) => path)).toEqual([
      'apps/web/project.json',
      'packages/phone/package.json',
    ]);
    expect(parseGroups('docs, tags')).toEqual(['docs', 'tags']);
    expect(tidyGroups()).toEqual([
      'agents',
      'cache',
      'docs',
      'managed',
      'reports',
      'tags',
      'worktrees',
    ]);
    const wrong = await tidy(fixture, { only: 'everything' });
    expect(wrong).toMatchObject({
      status: 'failed',
      error: {
        code: 'invalid-options',
        message:
          '--only takes agents, cache, docs, managed, reports, tags, worktrees, not everything.',
      },
    });
  });

  it('refuses to apply over uncommitted changes, unless told to', async () => {
    const fixture = workspace({
      files: {
        'docs/plans/web/20261201-done.md': plan('plan-web-20261201-done'),
      },
    });
    write(fixture.root, { 'notes.txt': 'Mine.\n' });
    const before = hashes(fixture.root);
    expect((await tidy(fixture)).status).toBe('planned');
    const refused = await tidy(fixture, { yes: true });
    expect(refused).toMatchObject({
      status: 'refused',
      error: { code: 'uncommitted-changes' },
    });
    expect(refused.summary.safe).toBeGreaterThan(0);
    expect(hashes(fixture.root)).toEqual(before);
    const forced = await tidy(fixture, { yes: true, allowDirty: true });
    expect(forced.status).toBe('applied');
    expect(read(fixture.root, 'notes.txt')).toBe('Mine.\n');
  });

  it('refuses to apply where there is no Git history to go back to', async () => {
    const fixture = workspace({
      git: false,
      files: {
        'docs/plans/web/20261201-done.md': plan('plan-web-20261201-done'),
      },
    });
    const before = hashes(fixture.root);
    expect(await tidy(fixture, { yes: true })).toMatchObject({
      status: 'refused',
      error: { code: 'git-unavailable' },
    });
    expect(hashes(fixture.root)).toEqual(before);
  });

  it("writes nothing when one fix can't be prepared", async () => {
    const fixture = seeded();
    const before = hashes(fixture.root);
    const broken: TidyFix = {
      id: 'broken',
      group: 'tags',
      codes: ['orphaned'],
      plan: () => ({
        safe: true,
        summary: 'Fails',
        apply: (tree) => {
          tree.write('half.txt', 'half');
          throw new Error('It broke.');
        },
      }),
    };
    const failed = await tidy(fixture, { yes: true }, [...TIDY_FIXES, broken]);
    expect(failed).toMatchObject({
      status: 'failed',
      error: { code: 'plan-failed' },
    });
    expect(failed.error?.message).toContain('It broke.');
    expect(hashes(fixture.root)).toEqual(before);
  });

  it('puts every file back when a write fails halfway', async () => {
    const fixture = seeded();
    const before = hashes(fixture.root);
    const locked = join(fixture.root, 'packages/phone/package.json');
    chmodSync(locked, 0o444);
    const output = join(fixture.root, '..', `tidy-${process.pid}.json`);
    vi.stubEnv(TIDY_OUTPUT_FILE, output);
    try {
      const result = await executeTidy(
        { yes: true, now: NOW },
        { root: fixture.root, projectGraph: fixture.graph },
      );
      expect(result).toEqual({ success: false });
      expect(JSON.parse(readFileSync(output, 'utf8'))).toMatchObject({
        status: 'failed',
        error: { code: 'write-failed' },
      });
      expect(errors.join('\n')).toContain('Every file is as it was');
      expect(hashes(fixture.root)).toEqual(before);
      expect(git(fixture.root, 'status', '--porcelain')).toBe('');
    } finally {
      rmSync(output, { force: true });
      chmodSync(locked, 0o644);
    }
  });

  it('restores deleted and moved files, and keeps ones that appeared since', async () => {
    const { root } = workspace({
      files: { 'a/one.md': 'One\n', 'b/two.md': 'Two\n' },
    });
    const before = hashes(root);
    const change = (
      path: string,
      action: 'create' | 'delete' | 'move',
      from?: string,
    ) => ({ path, action, ...(from ? { from } : {}) });
    const attempt = (
      changes: readonly ReturnType<typeof change>[],
      files: Parameters<typeof writePlan>[1]['files'],
    ) =>
      writePlan(root, {
        files,
        report: { changes } as unknown as TidyReport,
      });
    // The last deletion fails, after a move, a new file and another deletion.
    await expect(
      attempt(
        [
          change('c/moved.md', 'move', 'a/one.md'),
          change('new/file.md', 'create'),
          change('b/two.md', 'delete'),
          change('b/gone.md', 'delete'),
        ],
        [
          { path: 'a/one.md', before: Buffer.from('One\n') },
          { path: 'c/moved.md', content: Buffer.from('Moved\n') },
          { path: 'new/file.md', content: Buffer.from('New\n') },
          { path: 'b/two.md', before: Buffer.from('Two\n') },
          { path: 'b/gone.md' },
        ],
      ),
    ).rejects.toThrow('Every file is as it was.');
    expect(hashes(root)).toEqual(before);
    expect(['c', 'new'].some((path) => existsSync(join(root, path)))).toBe(
      false,
    );
    await expect(
      attempt(
        [change('b/two.md', 'create')],
        [{ path: 'b/two.md', content: Buffer.from('Theirs is lost\n') }],
      ),
    ).rejects.toThrow('b/two.md was added after the plan was made');
    expect(hashes(root)).toEqual(before);
  });

  it('stops for a docs relayout that was interrupted, and says how to recover', async () => {
    const fixture = seeded();
    const { root, graph } = fixture;
    const now = new Date(NOW);
    const { health } = await surveyWorkspace({ root, graph, now });
    if (!health) throw new Error('No health report.');
    const repository = await findRepository(root);
    if (!repository) throw new Error('No repository.');
    const { record } = await startRun(repository, {
      paths: [join(root, 'megamono.json')],
      moves: [],
      to: 'flat',
      recover: 'npm exec nx -- run megamono-docs:relayout --recover',
    });
    rmSync(join(record.copy, 'running'));
    const before = hashes(root);
    for (const options of [{}, { yes: true }, { yes: true, allowDirty: true }])
      expect(await tidy(fixture, options)).toMatchObject({
        status: 'refused',
        items: [],
        changes: [],
        error: {
          code: 'relayout-unfinished',
          message: expect.stringContaining(
            'npm exec nx -- run megamono-docs:relayout --recover',
          ),
        },
      });
    expect(hashes(root)).toEqual(before);
    expect(await withTidyPlan(health, { root, graph, now })).toBe(health);
  });

  it('only lists the changes on a dry run', async () => {
    const fixture = seeded();
    write(fixture.root, { 'notes.txt': 'Mine.\n' });
    vi.stubEnv('NX_DRY_RUN', 'true');
    const tree = new FsTree(fixture.root, false);
    const before = hashes(fixture.root);
    await tidyGenerator(
      tree,
      { yes: true, now: NOW },
      { loadGraph: async () => fixture.graph },
    );
    expect(hashes(fixture.root)).toEqual(before);
    expect(tree.listChanges().length).toBeGreaterThan(0);
  });

  it('says what check and health still report after a fix that did not work', async () => {
    const fixture = workspace();
    const { report: before } = await planned(fixture);
    await expect(
      runTidy(
        {
          root: fixture.root,
          loadGraph: async () => fixture.graph,
          yes: true,
          now: NOW,
        },
        { recheck: async () => before },
      ),
    ).rejects.toMatchObject({
      report: { status: 'failed', error: { code: 'unresolved-findings' } },
    });
  });
});

describe('the fix registry', () => {
  const sample: TidyFix = {
    id: 'sample-note',
    group: 'notes',
    codes: ['sample-missing-note'],
    find: ({ tree }) =>
      tree.exists('NOTES.md')
        ? []
        : [
            {
              source: 'survey',
              code: 'sample-missing-note',
              message: 'NOTES.md is missing',
              path: 'NOTES.md',
            },
          ],
    plan: () => ({
      safe: true,
      summary: 'Add NOTES.md',
      apply: (tree) => tree.write('NOTES.md', '# Notes\n'),
    }),
  };

  it('takes a new fix, with its own group, from the list alone', async () => {
    const fixture = workspace();
    const fixes = [...TIDY_FIXES, sample];
    expect(tidyGroups(fixes)).toContain('notes');
    const applied = await tidy(fixture, { yes: true, only: 'notes' }, fixes);
    expect(applied).toMatchObject({
      status: 'applied',
      changes: [{ path: 'NOTES.md', action: 'create' }],
      items: [{ fix: 'sample-note', group: 'notes' }],
    });
    expect(read(fixture.root, 'NOTES.md')).toBe('# Notes\n');
    commit(fixture.root);
    expect((await tidy(fixture, { only: 'notes' }, fixes)).items).toEqual([]);
  });

  it('gives every fix its own ID and a fixture', () => {
    const ids = TIDY_FIXES.map(({ id }) => id);
    expect(new Set(ids).size).toBe(ids.length);
    const source = readFileSync(__filename, 'utf8');
    for (const id of ids) expect(source).toContain(`describe('${id}'`);
  });

  it.each([
    ['source code', 'apps/web/src/main.ts', 'source code'],
    ['another tool', '.cursor/rules/mine.md', 'another tool'],
    ['a path outside', '../outside.md', 'outside'],
    ['an accepted spec', 'docs/specs/web/01-web.md', 'accepted'],
    ['an edited file', '.agents/skills/drift-check/SKILL.md', 'edited'],
  ])('stops a fix that reaches for %s', async (_, path, reason) => {
    const fixture = seeded();
    const greedy: TidyFix = {
      id: 'greedy',
      group: 'docs',
      codes: ['orphaned'],
      plan: () => ({
        safe: true,
        summary: 'Reaches too far',
        apply: (tree) => tree.write(path, 'Overwritten\n'),
      }),
    };
    await expect(planned(fixture, { fixes: [greedy] })).rejects.toThrow(reason);
  });

  it("stops a fix that deletes something its plan doesn't list", async () => {
    const fixture = seeded();
    const plan = (extra: object): TidyFix => ({
      id: 'eraser',
      group: 'docs',
      codes: ['orphaned'],
      plan: () => ({
        safe: true,
        summary: 'Deletes',
        apply: (tree) => tree.delete('docs/reports/20260105-old.md'),
        ...extra,
      }),
    });
    await expect(planned(fixture, { fixes: [plan({})] })).rejects.toThrow(
      "its plan doesn't delete",
    );
  });

  it('asks about a fix that follows a link out of the repository', async () => {
    const outside = mkdtempSync(join(tmpdir(), 'megamono-tidy-outside-'));
    roots.push(outside);
    const fixture = workspace({
      prepare: (root) => symlinkSync(outside, join(root, 'linked')),
    });
    const linked: TidyFix = {
      ...sample,
      plan: () => ({
        safe: true,
        summary: 'Follows a link',
        apply: (tree) => tree.write('linked/new.md', 'New\n'),
      }),
    };
    const { report: found } = await planned(fixture, { fixes: [linked] });
    expect(found.changes).toEqual([]);
    expect(
      decisions(found.items).find(({ code }) => code === 'sample-missing-note')
        ?.next,
    ).toContain('linked/new.md is a symbolic link or is behind one');
    expect(readdirSync(outside)).toEqual([]);
  });

  it('keeps the files and tools a diagnostic names', async () => {
    const { root, graph } = workspace();
    const survey = await surveyWorkspace({ root, graph, now: new Date(NOW) });
    const files = [
      { path: '.codex/skills/a/SKILL.md', writtenBy: 'codex' },
      { path: '.agents/skills/a/SKILL.md' },
    ];
    const { report: found } = await planTidy(
      {
        ...survey,
        diagnostics: [
          {
            severity: 'warning',
            code: 'skill-duplicate-name',
            message: 'Two skills are named a.',
            files,
          },
        ],
      },
      { only: ['agents'] },
    );
    expect(found.items).toMatchObject([
      {
        safe: false,
        files,
        next: expect.stringContaining('(written by codex)'),
      },
    ]);
    expect(found.changes).toEqual([]);
  });
});

describe('docs-index', () => {
  it('writes both indexes when they are stale or missing', async () => {
    const fixture = workspace({ files: { 'docs/INDEX.md': 'Old\n' } });
    const applied = await tidy(fixture, { yes: true });
    expect(applied.error).toBeUndefined();
    expect(byFix(applied.items, 'docs-index').map(({ path }) => path)).toEqual([
      'docs/INDEX.md',
      'docs/archives/INDEX.md',
    ]);
    expect(read(fixture.root, 'docs/INDEX.md')).toContain('spec-web-0001');
  });

  it('empties an index whose documents are all gone', async () => {
    const fixture = workspace();
    await tidy(fixture, { yes: true });
    expect(read(fixture.root, 'docs/INDEX.md')).toContain('spec-web-0001');
    for (const folder of ['specs', 'plans'])
      rmSync(join(fixture.root, 'docs', folder), {
        recursive: true,
        force: true,
      });
    commit(fixture.root);
    const applied = await tidy(fixture, { yes: true });
    expect(applied.error).toBeUndefined();
    expect(byFix(applied.items, 'docs-index')).toMatchObject([
      { code: 'docs-index-stale', path: 'docs/INDEX.md' },
    ]);
    expect(read(fixture.root, 'docs/INDEX.md')).not.toContain('spec-web-0001');
    commit(fixture.root);
    expect(byFix((await planned(fixture)).report.items, 'docs-index')).toEqual(
      [],
    );
  });

  it("leaves a new workspace's index as it is", async () => {
    const fixture = workspace();
    for (const folder of ['specs', 'plans'])
      rmSync(join(fixture.root, 'docs', folder), {
        recursive: true,
        force: true,
      });
    write(fixture.root, {
      'docs/INDEX.md': '# Repository documentation index\n',
    });
    commit(fixture.root);
    expect(byFix((await planned(fixture)).report.items, 'docs-index')).toEqual(
      [],
    );
  });

  it('repairs an index that check reports as edited, and records its hash', async () => {
    const fixture = workspace();
    await tidy(fixture, { yes: true });
    const content = read(fixture.root, 'docs/INDEX.md');
    const hash = hashArtifactBytes(content);
    write(fixture.root, {
      'docs/INDEX.md': `${content}\nBy hand.\n`,
      '.megamono/artifacts.json': renderArtifactRegistry({
        schemaVersion: 1,
        artifacts: [
          {
            id: 'docs.index',
            module: 'docs',
            mode: 'derived',
            target: 'docs/INDEX.md',
            sourceVersion: '0.0.1',
            templateHash: hash,
            installedHash: hash,
            state: 'derived',
            ejectable: false,
          },
        ],
      }),
    });
    commit(fixture.root);
    const applied = await tidy(fixture, { yes: true });
    expect(applied.items).toMatchObject([
      { fix: 'docs-index', code: 'managed-artifact-modified' },
    ]);
    expect(applied.error).toBeUndefined();
    expect(read(fixture.root, 'docs/INDEX.md')).toBe(content);
    commit(fixture.root);
    write(fixture.root, {
      'docs/specs/web/02-more.md': spec('spec-web-0002'),
    });
    const again = await tidy(fixture, { yes: true, allowDirty: true });
    expect(again.error).toBeUndefined();
    expect(again.changes.map(({ path }) => path)).toEqual([
      '.megamono/artifacts.json',
      'docs/INDEX.md',
    ]);
  });

  it('waits when a document could drop out of the index', async () => {
    const fixture = workspace({
      files: { 'docs/plans/web/20261201-bad.md': '---\nid: [\n---\n' },
    });
    const { report: found } = await planned(fixture);
    expect(byFix(found.items, 'docs-index')).toEqual([]);
    expect(
      decisions(found.items).find(({ code }) => code === 'docs-index-stale')
        ?.next,
    ).toContain("can't be read");
    expect(found.changes).toEqual([]);
  });
});

describe('docs-archive-terminal', () => {
  const FROM = 'docs/plans/web/20261201-done.md';
  const TO = 'docs/archives/plans/web/20261201-done.md';

  it('moves finished plans, keeps what they say, and fixes links', async () => {
    const fixture = workspace({
      files: {
        [FROM]: plan(
          'plan-web-20261201-done',
          {},
          '# Done\n\n[Spec](../../specs/web/01-web.md) and [next](./20261202-dropped.md)\n',
        ),
        'docs/plans/web/20261202-dropped.md': plan(
          'plan-web-20261202-dropped',
          { status: 'aborted', completed_at: undefined },
          '# Dropped\n\n[Before](./20261201-done.md)\n',
        ),
        'docs/plans/web/20261203-now.md': plan(
          'plan-web-20261203-now',
          { status: 'backlog', completed_at: undefined, date: '2026-12-20' },
          '# Now\n\nAfter [the first](20261201-done.md).\n',
        ),
      },
    });
    const applied = await tidy(fixture, { yes: true });
    expect(applied.error).toBeUndefined();
    expect(applied.changes).toContainEqual({
      path: TO,
      action: 'move',
      from: FROM,
    });
    expect(existsSync(join(fixture.root, FROM))).toBe(false);
    const moved = read(fixture.root, TO);
    expect(moved).toContain('../../../specs/web/01-web.md');
    expect(moved).toContain('[next](./20261202-dropped.md)');
    expect(moved).toContain('2026-12-10');
    const dropped = read(
      fixture.root,
      'docs/archives/plans/web/20261202-dropped.md',
    );
    expect(dropped).toContain('Terminal status');
    expect(dropped).toContain('2026-12-22');
    expect(dropped).toContain('[Before](./20261201-done.md)');
    expect(read(fixture.root, 'docs/plans/web/20261203-now.md')).toContain(
      '[the first](../../archives/plans/web/20261201-done.md)',
    );
    expect(read(fixture.root, 'docs/archives/INDEX.md')).toContain(
      'plan-web-20261202-dropped',
    );
    expect(printed.join('\n')).toContain('2 finished plans');
  });

  it('asks when the archive has the file, or an accepted document links to it', async () => {
    const taken = workspace({
      files: {
        [FROM]: plan('plan-web-20261201-done'),
        [TO]: plan('plan-web-20261130-other'),
      },
    });
    expect(
      decisions((await planned(taken)).report.items).find(
        ({ path }) => path === FROM,
      )?.next,
    ).toContain('already exists');
    const linked = workspace({
      files: {
        [FROM]: plan('plan-web-20261201-done'),
        'docs/specs/web/02-links.md': spec(
          'spec-web-0002',
          {},
          '[Plan](../../plans/web/20261201-done.md)\n',
        ),
      },
    });
    expect(
      decisions((await planned(linked)).report.items).find(
        ({ path }) => path === FROM,
      )?.next,
    ).toContain('docs/specs/web/02-links.md links to it');
  });
});

describe('docs-prune-expired', () => {
  const OLD = 'docs/reports/20260105-old.md';

  it('lists and deletes each expired report', async () => {
    const fixture = workspace({
      files: {
        [OLD]: report('report-old-20260105T000000Z'),
        'docs/reports/20260106-older.md': report(
          'report-older-20260106T000000Z',
          {
            references: ['report-old-20260105T000000Z'],
          },
        ),
        'docs/reports/20261220-new.md': report('report-new-20261220T000000Z', {
          generated_at: '2026-12-20T00:00:00.000Z',
          date: '2026-12-20',
        }),
      },
    });
    const applied = await tidy(fixture, { yes: true });
    expect(applied.error).toBeUndefined();
    expect(applied.changes.filter(({ action }) => action === 'delete')).toEqual(
      [
        { path: OLD, action: 'delete' },
        { path: 'docs/reports/20260106-older.md', action: 'delete' },
      ],
    );
    expect(printed.join('\n')).toContain(`delete ${OLD}`);
    expect(existsSync(join(fixture.root, 'docs/reports/20261220-new.md'))).toBe(
      true,
    );
    expect(read(fixture.root, 'docs/INDEX.md')).not.toContain('20260105');
  });

  it("asks before deleting one that's still used or that Git doesn't have", async () => {
    const fixture = workspace({
      files: {
        [OLD]: report('report-old-20260105T000000Z'),
        'docs/specs/web/02-uses.md': spec('spec-web-0002', {
          references: ['report-old-20260105T000000Z'],
        }),
      },
    });
    write(fixture.root, {
      'docs/reports/20260107-new-file.md': report(
        'report-new-file-20260107T000000Z',
      ),
    });
    const { report: found } = await planned(fixture, { only: ['reports'] });
    expect(found.changes).toEqual([]);
    expect(decisions(found.items).map(({ next }) => next)).toEqual([
      expect.stringContaining("Git doesn't track"),
      expect.stringContaining('docs/specs/web/02-uses.md'),
    ]);
  });
});

describe('managed-refresh', () => {
  it('writes the current skill and records its hash', async () => {
    const fixture = workspace({
      prepare: (root) => installSkills(root, [older('plan-sync')], '0.0.1'),
    });
    const applied = await tidy(fixture, { yes: true, only: 'managed' });
    expect(applied.error).toBeUndefined();
    const current = skill('plan-sync');
    expect(
      readFileSync(join(fixture.root, '.agents/skills/plan-sync/SKILL.md')),
    ).toEqual(Buffer.from(current.files['SKILL.md']));
    expect(
      readArtifactRegistryFromDisk(fixture.root).artifacts.find(
        ({ id }) => id === 'skill.plan-sync',
      )?.installedHash,
    ).toBe(current.templateHash);
  });

  it('leaves a skill that someone has edited', async () => {
    const fixture = workspace({
      prepare: (root) => {
        installSkills(root, [older('plan-sync')], '0.0.1');
        write(root, { '.agents/skills/plan-sync/SKILL.md': 'Mine.\n' });
      },
    });
    const { report: found } = await planned(fixture, { only: ['managed'] });
    expect(found.summary.safe).toBe(0);
    expect(
      decisions(found.items).filter(({ path }) => path?.includes('plan-sync')),
    ).toMatchObject([{ command: expect.stringContaining('skill.plan-sync') }]);
  });
});

describe('tags-infer', () => {
  const untagged = (values: Partial<Project>): Project => ({
    name: 'thing',
    root: 'packages/thing',
    tags: [],
    ...values,
  });

  it.each([
    ['@megamono/nx-apple:xcode', {}, 'platform:apple'],
    ['@megamono/nx-cargo:run', {}, 'platform:rust'],
    ['@megamono/nx-laravel:serve', {}, 'platform:php'],
    ['nx:noop', { 'megamono:cloudflare': {} }, 'platform:worker'],
    ['nx:noop', { 'megamono:extension': {} }, 'platform:extension'],
    ['nx:noop', { 'megamono:composer': {} }, 'platform:php'],
  ])('reads the platform from %s %j', async (executor, metadata, tag) => {
    const fixture = workspace({
      projects: [
        untagged({
          type: 'app',
          tags: ['type:app', 'scope:shop', 'visibility:internal'],
          targets: { build: { executor } },
          metadata,
        }),
      ],
    });
    const { report: found } = await planned(fixture, { only: ['tags'] });
    expect(safe(found.items).map(({ summary }) => summary)).toEqual([
      `thing: add ${tag}`,
    ]);
  });

  it('adds only the missing tag, and never a scope', async () => {
    const fixture = workspace({
      projects: [untagged({ type: 'app', root: 'apps/thing' })],
    });
    const applied = await tidy(fixture, { yes: true, only: 'tags' });
    expect(
      JSON.parse(read(fixture.root, 'apps/thing/project.json')).tags.sort(),
    ).toEqual(['type:app', 'visibility:internal']);
    expect(
      applied.remaining?.items.map(({ subject }) => subject).sort(),
    ).toEqual(['platform', 'scope']);
  });

  it('leaves every tag to a person in the migration profile', async () => {
    const fixture = workspace({ projects: [untagged({ type: 'app' })] });
    const { report: found } = await planned(fixture, {
      only: ['tags'],
      profile: 'migration',
    });
    expect(found.summary.safe).toBe(0);
    expect(found.changes).toEqual([]);
  });
});

describe('topics-extend', () => {
  it('adds a topic an accepted document uses, and asks about others', async () => {
    const fixture = workspace({
      files: {
        'docs/specs/web/02-topic.md': spec('spec-web-0002', {
          topics: ['checkout'],
        }),
        'docs/plans/web/20261220-topic.md': plan('plan-web-20261220-topic', {
          status: 'backlog',
          completed_at: undefined,
          topics: ['checkout', 'maybe'],
        }),
      },
    });
    const applied = await tidy(fixture, { yes: true });
    expect(applied.error).toBeUndefined();
    expect(
      JSON.parse(read(fixture.root, 'megamono.json')).topics.extend,
    ).toEqual(['checkout']);
    expect(applied.remaining?.items).toMatchObject([
      { code: 'docs-topic-vocabulary', subject: 'maybe' },
    ]);
  });
});

describe('remove-legacy-cache-directory', () => {
  const only = { yes: true, only: 'cache' } as const;

  it('takes the old default out and leaves the rest as it was', async () => {
    const fixture = workspace({
      files: {
        'nx.json':
          '{\n  "defaultBase": "main",\n  "cacheDirectory": ".nx/cache"\n}\n',
      },
    });
    const { report } = await planned(fixture);
    expect(byFix(report.items, 'remove-legacy-cache-directory')).toHaveLength(
      1,
    );
    const applied = await tidy(fixture, only);
    expect(applied.error).toBeUndefined();
    expect(read(fixture.root, 'nx.json')).toBe(
      '{\n  "defaultBase": "main"\n}\n',
    );
    const again = await planned(fixture, { only: ['cache'] });
    expect(again.report.items).toEqual([]);
  });

  it('asks about any other folder', async () => {
    const nx = '{ "cacheDirectory": "../shared-cache" }\n';
    const fixture = workspace({ files: { 'nx.json': nx } });
    const { report } = await planned(fixture);
    expect(decisions(report.items)).toContainEqual(
      expect.objectContaining({
        code: 'nx-cache-directory-set',
        next: expect.stringContaining('cacheDirectory'),
      }),
    );
    await tidy(fixture, only);
    expect(read(fixture.root, 'nx.json')).toBe(nx);
  });
});

describe('set-max-cache-size', () => {
  const size = async (nx: string, cache?: Record<string, unknown>) => {
    const fixture = workspace({
      files: { 'nx.json': nx },
      ...(cache ? { config: { cache } } : {}),
    });
    const applied = await tidy(fixture, { yes: true, only: 'cache' });
    expect(applied.error).toBeUndefined();
    return JSON.parse(read(fixture.root, 'nx.json')).maxCacheSize;
  };

  it('writes the size from megamono.json', async () => {
    expect(await size('{}\n', { maxSize: '5GB' })).toBe('5GB');
    expect(await size('{ "maxCacheSize": "1GB" }\n', { maxSize: '5GB' })).toBe(
      '5GB',
    );
    expect(await size('{}\n', {})).toBe('20GB');
  });

  it("leaves nx.json alone when megamono.json doesn't mention the cache", async () => {
    expect(await size('{}\n')).toBeUndefined();
    expect(await size('{ "maxCacheSize": "1GB" }\n')).toBe('1GB');
  });
});

describe('set-global-store', () => {
  const store = (yaml: string, packages = 'global-store') =>
    workspace({
      files: { 'pnpm-workspace.yaml': yaml },
      config: {
        conventions: {
          ...DEFAULT_MEGAMONO_CONFIG.conventions,
          packageManager: 'pnpm',
        },
        worktrees: { packages },
      },
    });
  const only = { yes: true, only: 'cache' } as const;

  it('adds the pnpm setting', async () => {
    const fixture = store('packages:\n  - apps/*');
    expect((await tidy(fixture, only)).error).toBeUndefined();
    expect(read(fixture.root, 'pnpm-workspace.yaml')).toBe(
      'packages:\n  - apps/*\nvirtualStoreType: global\n',
    );
    const again = await planned(fixture, { only: ['cache'] });
    expect(again.report.items).toEqual([]);
  });

  it("asks when the setting has another value, and says nothing when it isn't wanted", async () => {
    const yaml = 'virtualStoreType: project\n';
    const fixture = store(yaml);
    const { report } = await planned(fixture, { only: ['cache'] });
    expect(report.items).toMatchObject([
      { code: 'pnpm-global-store', next: expect.stringContaining('project') },
    ]);
    expect(read(fixture.root, 'pnpm-workspace.yaml')).toBe(yaml);
    const unwanted = await planned(store(yaml, 'per-worktree'), {
      only: ['cache'],
    });
    expect(unwanted.report.items).toEqual([]);
  });
});

describe('stale-worktree', () => {
  /** A repository with one merged worktree, next to it. */
  const withWorktree = () => {
    const fixture = workspace();
    const folder = `${fixture.root}-feat`;
    roots.push(folder);
    git(fixture.root, 'worktree', 'add', '-q', '-b', 'feat/done', folder);
    writeFileSync(join(folder, 'done.txt'), 'Done.\n');
    commit(folder);
    git(fixture.root, 'merge', '-q', '--no-ff', '-m', 'merge', 'feat/done');
    return { fixture, folder };
  };

  it('lists a merged worktree as a decision, and never removes it', async () => {
    const { fixture, folder } = withWorktree();
    const { report } = await planned(fixture, { only: ['worktrees'] });
    expect(report.items).toMatchObject([
      {
        code: 'stale-worktree',
        summary: 'The worktree feat/done is merged',
        command: 'megamono worktree remove feat/done',
      },
    ]);
    await tidy(fixture, { yes: true });
    expect(existsSync(join(folder, 'done.txt'))).toBe(true);
  });

  it("stays out of the health issue, which isn't about one machine", async () => {
    const { fixture } = withWorktree();
    const { root, graph } = fixture;
    const now = new Date(NOW);
    const { health } = await surveyWorkspace({ root, graph, now });
    if (!health) throw new Error('No health report.');
    const report = await withTidyPlan(health, { root, graph, now });
    expect(JSON.stringify(report)).not.toContain('feat/done');
  });
});

describe('editing JSON', () => {
  it.each([
    ['{ "a": 1, "x": "y" }', '{ "a": 1 }'],
    ['{ "x": "y", "a": 1 }', '{ "a": 1 }'],
    ['{ "x": "y" }', '{ }'],
    ['{\n  "x": "y"\n}\n', '{\n}\n'],
    ['{\n  "x": "y",\n  "a": 1\n}\n', '{\n  "a": 1\n}\n'],
    ['{\n  "a": 1,\n  "x": "y"\n}\n', '{\n  "a": 1\n}\n'],
    [
      '{\r\n  "a": 1,\r\n  "x": "y",\r\n  "b": 2\r\n}',
      '{\r\n  "a": 1,\r\n  "b": 2\r\n}',
    ],
    ['{\n  "a": 1, // One\n  "x": "y"\n}\n', '{\n  "a": 1 // One\n}\n'],
    ['{ "a": 1 }', '{ "a": 1 }'],
    ['[]', undefined],
  ])('takes a property out of %j', (source, expected) => {
    expect(removeJsonProperty(source, 'x')).toBe(expected);
  });

  it.each([
    ['{}\n', '{\n  "x": "y"\n}\n'],
    ['{ "x": "old" }', '{ "x": "y" }'],
    [
      '{\n  "x": 1, // One\n  "a": 1\n}\n',
      '{\n  "x": "y", // One\n  "a": 1\n}\n',
    ],
    ['{\n  "a": 1\n}\n', '{\n  "a": 1,\n  "x": "y"\n}\n'],
    ['[]', undefined],
  ])('sets a property in %j', (source, expected) => {
    expect(setJsonString(source, 'x', 'y')).toBe(expected);
  });

  it.each([
    ['{ "tags": ["a"] }', ['tags'], '{ "tags": ["a", "b"] }'],
    ['{ "tags": [] }', ['tags'], '{ "tags": ["b"] }'],
    ['{ "tags": ["b"] }', ['tags'], '{ "tags": ["b"] }'],
    [
      '{\n  // Kept\n  "tags": [\n    "a"\n  ]\n}\n',
      ['tags'],
      '{\n  // Kept\n  "tags": [\n    "a",\n    "b"\n  ]\n}\n',
    ],
    [
      '{\n  "name": "x"\n}\n',
      ['nx', 'tags'],
      '{\n  "name": "x",\n  "nx": { "tags": ["b"] }\n}\n',
    ],
    ['{}\n', ['tags'], '{\n  "tags": ["b"]\n}\n'],
    ['{ "tags": "a" }', ['tags'], undefined],
    ['[]', ['tags'], undefined],
  ])('%j', (source, path, expected) => {
    expect(addToJsonList(source, path, 'b')).toBe(expected);
  });
});

describe.each(['nested', 'flat'] as const)('%s docs', (layout) => {
  const specPath = at(layout, 'spec', '01-web.md');
  const nowPath = at(layout, 'plan', '20261203-now.md');
  const toSpec =
    layout === 'nested'
      ? '../../specs/web/01-web.md'
      : '../specs/web-01-web.md';
  const current = (body: string) =>
    plan(
      'plan-web-20261203-now',
      { status: 'backlog', completed_at: undefined, date: '2026-12-20' },
      body,
    );

  it('writes indexes whose links work', async () => {
    const fixture = workspace({
      layout,
      files: { 'docs/INDEX.md': 'Old\n', [nowPath]: current('# Now\n') },
    });
    const applied = await tidy(fixture, { yes: true, only: 'docs' });
    expect(applied.error).toBeUndefined();
    expect(applied.remaining?.items).toEqual([]);
    const index = read(fixture.root, 'docs/INDEX.md');
    for (const path of [specPath, nowPath])
      expect(index).toContain(`](${path.slice('docs/'.length)})`);
    expect(brokenLinks(fixture.root)).toEqual([]);
  });

  it('archives finished plans in the same layout, with every link updated', async () => {
    const from = at(layout, 'plan', '20261201-done.md');
    const to = at(layout, 'plan', '20261201-done.md', true);
    const fixture = workspace({
      layout,
      files: {
        [from]: plan(
          'plan-web-20261201-done',
          {},
          `# Done\n\n[Spec](${toSpec}#goal) and [now](./${nowPath.split('/').at(-1)}).\n\n\`[code](${toSpec})\`\n`,
        ),
        [nowPath]: current(
          `# Now\n\nAfter [the first](${from.split('/').at(-1)}).\n`,
        ),
        'README.md': `See [the plan](${from}).\n`,
      },
    });
    const applied = await tidy(fixture, { yes: true, only: 'docs' });
    expect(applied.error).toBeUndefined();
    expect(applied.remaining?.items).toEqual([]);
    expect(applied.changes).toContainEqual({ path: to, action: 'move', from });
    expect(existsSync(join(fixture.root, from))).toBe(false);
    expect(read(fixture.root, 'README.md')).toBe(`See [the plan](${to}).\n`);
    const moved = read(fixture.root, to);
    expect(moved).toContain(`[Spec](../${toSpec}#goal)`);
    expect(moved).toContain(`\`[code](${toSpec})\``);
    write(fixture.root, { [to]: moved.replace(/`[^`]*`/, '') });
    expect(brokenLinks(fixture.root)).toEqual([]);
  });

  it('prunes expired reports, and keeps one that a plan links to', async () => {
    const up = layout === 'nested' ? '../..' : '..';
    const fixture = workspace({
      layout,
      files: {
        'docs/reports/20260105-old.md': report('report-old-20260105T000000Z'),
        'docs/reports/20260106-kept.md': report('report-kept-20260106T000000Z'),
        [nowPath]: current(
          `# Now\n\nFrom [a report](${up}/reports/20260106-kept.md).\n`,
        ),
      },
    });
    const applied = await tidy(fixture, { yes: true, only: 'reports' });
    expect(applied.error).toBeUndefined();
    expect(applied.changes.filter(({ action }) => action === 'delete')).toEqual(
      [{ path: 'docs/reports/20260105-old.md', action: 'delete' }],
    );
    expect(applied.remaining?.items).toMatchObject([
      { path: 'docs/reports/20260106-kept.md', safe: false },
    ]);
    expect(applied.remaining?.items[0]).toMatchObject({
      next: expect.stringContaining(nowPath),
    });
    expect(brokenLinks(fixture.root)).toEqual([]);
  });

  it('asks about documents in the other layout, and never moves them', async () => {
    const other = layout === 'nested' ? 'flat' : 'nested';
    const stray = at(other, 'spec', '02-stray.md');
    const fixture = workspace({
      layout,
      files: { [stray]: spec('spec-web-0002') },
    });
    const applied = await tidy(fixture, { yes: true });
    expect(applied.error).toBeUndefined();
    const asked = decisions(applied.items).filter(
      ({ group, code }) => group === 'docs' && code !== 'docs-index-stale',
    );
    expect(asked).toMatchObject([
      {
        code: 'docs-layout-mismatch',
        files: [{ path: stray }],
        command: `npm exec nx -- run megamono-docs:relayout --to=${layout}`,
      },
    ]);
    expect(existsSync(join(fixture.root, stray))).toBe(true);
    expect(applied.changes.some(({ action }) => action === 'move')).toBe(false);
  });
});

describe('a feature library and its spec', () => {
  const library = (name: string): Project => ({
    name: `shop-${name}`,
    root: `libs/${name}`,
    tags: ['type:feature', 'scope:shop', 'platform:web'],
  });
  const readme = (id: string) =>
    `# Library\r\n\r\n${featureDocsSection({ spec: id, plan: 'plan-web-20261201-fixture' }).replaceAll('\n', '\r\n')}`;

  it("asks about a spec that's missing or retired, and never fixes it", async () => {
    const names = ['cart', 'gone', 'old', 'plain', 'draft'];
    const fixture = workspace({
      projects: [WEB, ...names.map(library)],
      files: {
        'libs/cart/README.md': readme('spec-web-0001'),
        'libs/gone/README.md': readme('spec-web-0009'),
        'libs/old/README.md': readme('spec-web-0002'),
        // Not every library has a spec.
        'libs/plain/README.md': '# Library\n\nMentions `spec-web-0009`.\n',
        'libs/draft/README.md': readme('spec-web-0003'),
        [at('nested', 'spec', '02-old.md', true)]: spec('spec-web-0002', {
          status: 'retired',
        }),
        [at('nested', 'spec', '03-draft.md')]: spec('spec-web-0003', {
          status: 'draft',
        }),
      },
    });
    const { report: found } = await planned(fixture, { only: ['docs'] });
    const items = found.items.filter(({ code }) =>
      code?.startsWith('feature-spec-'),
    );
    expect(
      items.map(({ code, project, safe }) => ({ code, project, safe })),
    ).toEqual([
      { code: 'feature-spec-missing', project: 'shop-gone', safe: false },
      { code: 'feature-spec-retired', project: 'shop-old', safe: false },
    ]);
  });
});

describe('the docs layout', () => {
  it('suggests nested docs once three projects have specs, as a question', async () => {
    const fixture = workspace({
      layout: 'flat',
      files: Object.fromEntries(
        ['api', 'phone'].map((name) => [
          `docs/specs/${name}-01-start.md`,
          spec(`spec-${name}-0001`, { projects: [name] }),
        ]),
      ),
    });
    const { report: found } = await planned(fixture, { only: ['docs'] });
    expect(
      found.items.find(({ code }) => code === 'docs-layout-nested-suggested'),
    ).toMatchObject({
      safe: false,
      command: 'npm exec nx -- run megamono-docs:relayout --to=nested',
    });
  });
});

describe('links however they are written', () => {
  const NAME = '20260105 caf\u00e9 old.md';
  const encoded = (form: 'NFC' | 'NFD') =>
    encodeURIComponent(NAME.normalize(form));

  it.each([
    ['percent codes', (to: string) => `[a](${to}${encoded('NFC')})`],
    ['decomposed percent codes', (to: string) => `[a](${to}${encoded('NFD')})`],
    ['angle brackets', (to: string) => `[a](<${to}${NAME}>)`],
    [
      'decomposed accents',
      (to: string) => `[a](<${to}${NAME.normalize('NFD')}>)`,
    ],
    ['a title', (to: string) => `[a](${to}${encoded('NFC')} "A title")`],
    ['an anchor', (to: string) => `[a](${to}${encoded('NFC')}#part)`],
    ['a reference', (to: string) => `[a][b]\n\n[b]: ${to}${encoded('NFC')}`],
    [
      'a reference in angle brackets',
      (to: string) => `[a][b]\n\n[b]: <${to}${NAME}> 'A title'`,
    ],
    ['HTML', (to: string) => `<a href="${to}${encoded('NFC')}">a</a>`],
    [
      'no extension',
      (to: string) => `[a](${to}${encoded('NFC').replace('.md', '')})`,
    ],
    ['no quotes', (to: string) => `<a href=${to}${encoded('NFC')}>a</a>`],
    [
      'named character codes',
      (to: string) =>
        `[a](<${to}${NAME.replace('\u00e9', '&eacute;').replace('.', '&period;')}>)`,
    ],
    [
      'numeric character codes',
      (to: string) =>
        `<a href="${to}${NAME.replace('\u00e9', '&#233;').replace('.', '&#x2e;')}">a</a>`,
    ],
  ])('sees a link with %s', async (_, link) => {
    const fixture = workspace({
      files: {
        [`docs/reports/${NAME}`]: report('report-old-20260105T000000Z'),
        [`docs/plans/web/${NAME}`]: plan('plan-web-20260105-old'),
        'README.md': `${link('docs/reports/')}\n`,
        'NOTES.md': `${link('docs/plans/web/')}\n`,
      },
    });
    const applied = await tidy(fixture, { yes: true });
    expect(applied.error).toBeUndefined();
    expect(existsSync(join(fixture.root, 'docs/reports', NAME))).toBe(true);
    expect(
      decisions(applied.items).find(
        ({ code }) => code === 'docs-report-expired',
      )?.next,
    ).toContain('README.md');
    expect(
      existsSync(join(fixture.root, 'docs/archives/plans/web', NAME)),
    ).toBe(true);
    const [, moved] =
      /(docs\/archives\/plans\/web\/[^">)#\n]*)/.exec(
        read(fixture.root, 'NOTES.md')
          .replace(/&eacute;|&#233;/, '\u00e9')
          .replace(/&period;|&#x2e;/, '.'),
      ) ?? [];
    expect(
      decodeURIComponent(moved.split(' "')[0].trim()).normalize('NFC'),
    ).toMatch(/^docs\/archives\/plans\/web\/20260105 caf\u00e9 old(\.md)?$/);
  });

  it.each(["it's", 'a & b'])(
    'keeps a report named "%s" that is linked with character codes',
    async (name) => {
      const path = `docs/reports/20260105-${name}.md`;
      for (const code of name.includes('&')
        ? ['&amp;', '&#38;', '&#x26;']
        : ['&#39;', '&apos;', '&#39']) {
        const fixture = workspace({
          files: {
            [path]: report('report-old-20260105T000000Z'),
            'README.md': `<a href="${path.replace(/['&]/, code)}">a</a>\n`,
          },
        });
        await tidy(fixture, { yes: true });
        expect(existsSync(join(fixture.root, path)), code).toBe(true);
      }
    },
  );

  it('counts a link in a file that Git does not track yet', async () => {
    const fixture = workspace({
      files: {
        'docs/reports/20260105-old.md': report('report-old-20260105T000000Z'),
      },
    });
    write(fixture.root, {
      'draft.md': '[a](docs/reports/20260105-old.md)\n',
    });
    const applied = await tidy(fixture, { yes: true, allowDirty: true });
    expect(applied.changes.some(({ action }) => action === 'delete')).toBe(
      false,
    );
  });

  it("leaves Markdown that isn't UTF-8 as it is, and says so", async () => {
    const from = 'docs/plans/web/20261201-done.md';
    const latin1 = Buffer.from(`Caf\u00e9: [plan](${from})\n`, 'latin1');
    const fixture = workspace({
      files: { [from]: plan('plan-web-20261201-done') },
      prepare: (root) => writeFileSync(join(root, 'OLD.md'), latin1),
    });
    const applied = await tidy(fixture, { yes: true });
    expect(applied.error).toBeUndefined();
    expect(readFileSync(join(fixture.root, 'OLD.md'))).toEqual(latin1);
    expect(existsSync(join(fixture.root, from))).toBe(true);
    expect(
      decisions(applied.items).find(({ path }) => path === from)?.next,
    ).toContain("OLD.md links to it by path and isn't UTF-8");
  });
});

describe('files Git could not restore', () => {
  const PLAN = 'docs/plans/web/20261201-done.md';
  const REPORT = 'docs/reports/20260105-old.md';
  const PROJECT = 'apps/web/project.json';
  const broken = (prepare?: (root: string) => void) =>
    workspace({
      projects: [{ ...WEB, tags: WEB.tags.slice(0, 3) }],
      files: {
        [PLAN]: plan('plan-web-20261201-done'),
        [REPORT]: report('report-old-20260105T000000Z'),
      },
      ...(prepare ? { prepare } : {}),
    });

  it('leaves files that Git ignores where they are', async () => {
    const fixture = broken((root) =>
      write(root, { '.gitignore': 'docs/plans/web/\n/docs/reports/\n' }),
    );
    const before = hashes(fixture.root);
    const applied = await tidy(fixture, { yes: true });
    expect(applied.error).toBeUndefined();
    for (const path of [PLAN, REPORT]) {
      expect(hashes(fixture.root)[path], path).toBe(before[path]);
      expect(
        decisions(applied.items).find((item) => item.path === path)?.next,
      ).toContain(`Git ignores ${path}`);
    }
  });

  it("asks when the archive is ignored, so the plan doesn't leave Git", async () => {
    const fixture = broken((root) =>
      write(root, { '.gitignore': 'docs/archives/plans/\n' }),
    );
    const applied = await tidy(fixture, { yes: true });
    expect(existsSync(join(fixture.root, PLAN))).toBe(true);
    expect(
      decisions(applied.items).find(({ path }) => path === PLAN)?.next,
    ).toContain('drop out of Git');
  });

  it.each(['assume-unchanged', 'skip-worktree'])(
    'keeps edits that %s hides from Git',
    async (flag) => {
      const fixture = broken();
      const paths = [PLAN, REPORT, PROJECT];
      for (const path of paths) {
        git(fixture.root, 'update-index', `--${flag}`, path);
        appendFileSync(join(fixture.root, path), '\n');
      }
      expect(git(fixture.root, 'status', '--porcelain')).toBe('');
      const before = hashes(fixture.root);
      const applied = await tidy(fixture, { yes: true });
      expect(applied.error).toBeUndefined();
      const after = hashes(fixture.root);
      for (const path of paths) expect(after[path], path).toBe(before[path]);
      const said = JSON.stringify(decisions(applied.items));
      for (const path of paths)
        expect(said).toContain(`update-index --no-${flag} ${path}`);
    },
  );

  it('fixes the rest with --allow-dirty, and says what it means', async () => {
    const fixture = broken();
    for (const path of [PLAN, PROJECT])
      appendFileSync(join(fixture.root, path), '\n');
    const before = hashes(fixture.root);
    const refused = await tidy(fixture, { yes: true });
    expect(refused).toMatchObject({
      status: 'refused',
      error: { code: 'uncommitted-changes' },
    });
    const applied = await tidy(fixture, { yes: true, allowDirty: true });
    expect(applied.error).toBeUndefined();
    const after = hashes(fixture.root);
    for (const path of [PLAN, PROJECT]) {
      expect(after[path]).toBe(before[path]);
      expect(JSON.stringify(decisions(applied.items))).toContain(
        `${path} has uncommitted changes`,
      );
    }
    expect(after[REPORT]).toBeUndefined();
    expect(applied.warnings?.join()).toContain('restore only the files');
    const matches = expectReportsToMatch('tidy-plan.schema.json', [
      refused,
      applied,
    ]);
    const error = { code: 'added-later', message: 'Something new.' };
    expect(matches(JSON.parse(JSON.stringify({ ...refused, error })))).toBe(
      true,
    );
  });

  const lineEndings = (root: string) =>
    Object.fromEntries(
      [PROJECT, 'megamono.json', 'README.md', 'AGENTS.md'].map((path) => [
        path,
        usesCrlf(read(root, path)) ? 'crlf' : 'lf',
      ]),
    );
  interface Checkout {
    readonly attributes?: string;
    readonly crlf?: boolean;
    readonly stored?: boolean;
  }
  /** Has a file for every way of rewriting one, all with the same endings. */
  const checkout = (
    setting: string | undefined,
    { attributes = '', crlf = false, stored = false }: Checkout = {},
  ) => {
    const fixture = workspace({
      projects: [{ ...WEB, tags: WEB.tags.slice(0, 3) }],
      files: {
        [PLAN]: plan('plan-web-20261201-done'),
        [REPORT]: report('report-old-20260105T000000Z'),
        'README.md': `# Ours\n\n[plan](${PLAN})\n`,
        ...(attributes ? { '.gitattributes': attributes } : {}),
      },
      prepare: (root) => installAgents(root),
    });
    const { root } = fixture;
    if (crlf)
      for (const path of Object.keys(hashes(root)))
        write(root, { [path]: read(root, path).replaceAll('\n', '\r\n') });
    if (stored) commit(root);
    if (setting) git(root, 'config', 'core.autocrlf', setting);
    git(root, 'add', '-A');
    expect(git(root, 'status', '--porcelain')).toBe('');
    return fixture;
  };

  it.each<[string, string | undefined, Checkout]>([
    ['autocrlf=true and LF files', 'true', {}],
    ['autocrlf=true and CRLF files', 'true', { crlf: true }],
    ['autocrlf=true and CRLF in Git', 'true', { crlf: true, stored: true }],
    ['autocrlf=input and CRLF files', 'input', { crlf: true }],
    ['eol=crlf and LF files', undefined, { attributes: '* text eol=crlf\n' }],
    ['no setting and CRLF in Git', undefined, { crlf: true, stored: true }],
  ])('fixes a clean checkout with %s', async (_, setting, how) => {
    const fixture = checkout(setting, how);
    const { root } = fixture;
    const before = lineEndings(root);
    const registry = read(root, '.megamono/artifacts.json');
    const applied = await tidy(fixture, { yes: true });
    expect(applied.error).toBeUndefined();
    expect(applied.status).toBe('applied');
    expect(JSON.stringify(applied.items)).not.toContain('uncommitted changes');
    expect(existsSync(join(root, REPORT))).toBe(false);
    expect(read(root, PROJECT)).toContain('visibility:internal');
    expect(read(root, 'AGENTS.md')).not.toContain('Older text.');
    expect(read(root, '.megamono/artifacts.json')).not.toBe(registry);
    const archived = PLAN.replace('docs/', 'docs/archives/');
    expect(read(root, 'README.md')).toContain(archived);
    expect(lineEndings(root)).toEqual(before);
    expect(usesCrlf(read(root, archived))).toBe(Boolean(how.crlf));
    commit(root);
    const again = await tidy(fixture, { yes: true });
    expect(again.changes).toEqual([]);
  });

  it('reads AGENTS.md on a CRLF checkout as megamono:check does', async () => {
    const fixture = checkout('true', { crlf: true });
    const { root } = fixture;
    const sections = AGENTS_SECTIONS.map(({ id }) => id as string);
    expect(
      validateManagedArtifactRegistry(root).filter(({ message }) =>
        sections.some((id) => message.includes(id)),
      ),
    ).toEqual([]);
    const { report: found } = await planned(fixture);
    expect(
      found.items.filter(({ code }) => code.startsWith('agents-')),
    ).toEqual([
      expect.objectContaining({ safe: true }),
      expect.objectContaining({ safe: true }),
    ]);
  });

  it('keeps an edit that is hidden from Git, whatever the line endings', async () => {
    const fixture = checkout('true', { crlf: true });
    const { root } = fixture;
    git(root, 'update-index', '--assume-unchanged', REPORT);
    appendFileSync(join(root, REPORT), 'Mine.\r\n');
    expect(git(root, 'status', '--porcelain')).toBe('');
    await tidy(fixture, { yes: true });
    expect(read(root, REPORT)).toContain('Mine.');
  });

  it('writes an index again with its own line endings', async () => {
    const fixture = checkout('true', { crlf: true });
    const { root } = fixture;
    write(root, { 'docs/INDEX.md': '# Old\r\n' });
    commit(root);
    await tidy(fixture, { yes: true });
    expect(read(root, 'docs/INDEX.md')).toContain('spec-web-0001');
    expect(usesCrlf(read(root, 'docs/INDEX.md'))).toBe(true);
  });

  it('allows for $Id$ and for a filter that Git can reverse', async () => {
    const fixture = broken((root) => {
      write(root, {
        '.gitattributes': 'docs/plans/** ident\ndocs/reports/** filter=swap\n',
        [PLAN]: `${read(root, PLAN)}\n$Id$\n`,
      });
    });
    const { root } = fixture;
    git(root, 'config', 'filter.swap.clean', 'sed s/ours/theirs/');
    git(root, 'config', 'filter.swap.smudge', 'sed s/theirs/ours/');
    appendFileSync(join(root, REPORT), '\nThis is ours.\n');
    commit(root);
    for (const path of [PLAN, REPORT]) rmSync(join(root, path));
    git(root, 'checkout', '--', '.');
    expect(read(root, PLAN)).toMatch(/\$Id: [0-9a-f]+ \$/);
    expect(read(root, REPORT)).toContain('This is ours.');
    expect(git(root, 'show', `HEAD:${REPORT}`)).toContain('theirs');
    const applied = await tidy(fixture, { yes: true });
    expect(applied.error).toBeUndefined();
    for (const path of [PLAN, REPORT])
      expect(existsSync(join(root, path)), path).toBe(false);
  });

  it('keeps text that a filter leaves out of Git', async () => {
    const fixture = broken((root) =>
      write(root, { '.gitattributes': 'docs/reports/** filter=private\n' }),
    );
    const { root } = fixture;
    git(root, 'config', 'filter.private.clean', "sed '/^Private/d'");
    appendFileSync(join(root, REPORT), 'Private note.\n');
    git(root, 'add', '-A');
    expect(git(root, 'status', '--porcelain')).toBe('');
    const applied = await tidy(fixture, { yes: true });
    expect(read(root, REPORT)).toContain('Private note.');
    expect(
      decisions(applied.items).find(({ path }) => path === REPORT)?.next,
    ).toContain('A Git filter changes');
  });

  it('leaves a file with a staged change, even when the file itself is back', async () => {
    const fixture = broken();
    const { root } = fixture;
    const paths = [PLAN, REPORT, PROJECT];
    const committed = hashes(root);
    for (const path of paths) {
      const source = read(root, path);
      write(root, { [path]: `${source}\n` });
      git(root, 'add', '--', path);
      write(root, { [path]: source });
    }
    const staged = git(root, 'diff', '--cached');
    const applied = await tidy(fixture, { yes: true, allowDirty: true });
    expect(applied.error).toBeUndefined();
    const after = hashes(root);
    for (const path of paths) {
      expect(after[path], path).toBe(committed[path]);
      expect(JSON.stringify(decisions(applied.items))).toContain(
        `${path} has uncommitted changes`,
      );
    }
    expect(git(root, 'diff', '--cached')).toBe(staged);
  });

  it('keeps an edit made while it was planning', async () => {
    const fixture = broken();
    const mine = '{ "name": "web", "tags": ["scope:mine"] }\n';
    const late: TidyFix = {
      id: 'late',
      group: 'tags',
      codes: ['late'],
      plan: () => undefined,
      follow: () => write(fixture.root, { [PROJECT]: mine }),
    };
    for (const allowDirty of [false, true]) {
      git(fixture.root, 'checkout', '-q', '--', '.');
      const before = hashes(fixture.root);
      const stopped = await tidy(fixture, { yes: true, allowDirty }, [
        ...TIDY_FIXES,
        late,
      ]);
      expect(['refused', 'failed']).toContain(stopped.status);
      expect(read(fixture.root, PROJECT)).toBe(mine);
      write(fixture.root, {
        [PROJECT]: git(fixture.root, 'show', `HEAD:${PROJECT}`),
      });
      expect(hashes(fixture.root)).toEqual(before);
    }
  });

  it('skips a project.json that is a symbolic link, and lists it', async () => {
    const fixture = broken((root) => {
      write(root, {
        'shared/web.json': read(root, PROJECT),
      });
      rmSync(join(root, PROJECT));
      symlinkSync('../../shared/web.json', join(root, PROJECT));
    });
    const applied = await tidy(fixture, { yes: true });
    expect(applied.error).toBeUndefined();
    expect(
      decisions(applied.items).find(({ code }) => code === 'require-tags')
        ?.next,
    ).toContain(`${PROJECT} is a symbolic link`);
    expect(existsSync(join(fixture.root, PLAN))).toBe(false);
  });

  it('says how to go back after an earlier run was killed', async () => {
    const fixture = broken();
    const { root } = fixture;
    const before = hashes(root);
    const { files } = await planned(fixture);
    const repository = await findRepository(root);
    if (!repository) throw new Error('No repository.');
    await markWriting(root, repository.gitDirectory, { files });
    // As far as it got: the move, one deletion and one rewritten file.
    const to = 'docs/archives/plans/web/20261201-done.md';
    write(root, {
      [to]: read(root, PLAN),
      [PROJECT]: String(files.find(({ path }) => path === PROJECT)?.content),
    });
    rmSync(join(root, PLAN));
    rmSync(join(root, REPORT));
    const stopped = await tidy(fixture, { yes: true });
    // Going on would lose track of what the earlier run had written.
    for (const result of [
      stopped,
      await tidy(fixture, { yes: true, allowDirty: true }),
    ])
      expect(result).toMatchObject({
        status: 'refused',
        error: { code: 'tidy-interrupted' },
      });
    const message = stopped.error?.message ?? '';
    expect(message).toContain('may have been interrupted');
    for (const command of message.match(/^ {2}git .*$/gm) ?? [])
      execFileSync('sh', ['-c', command.trim()], { cwd: root });
    expect(hashes(root)).toEqual(before);
    expect((await tidy(fixture, { yes: true })).status).toBe('applied');
    expect(
      existsSync(join(repository.gitDirectory, 'megamono-tidy.json')),
    ).toBe(false);
    write(root, { 'notes.txt': 'Mine.\n' });
    commit(root);
    write(root, {
      'notes.txt': 'Mine again.\n',
      [REPORT]: report('report-old-20260105T000000Z'),
    });
    expect((await tidy(fixture, { yes: true })).error?.code).toBe(
      'uncommitted-changes',
    );
  });

  it('finds what a killed run wrote in a workspace below the repository', async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'tidy-below-')));
    try {
      const below = join(root, 'code');
      write(below, { 'a.md': 'One\n' });
      git(root, 'init', '-q', '-b', 'main');
      commit(root);
      const gitDirectory = join(root, '.git');
      const content = Buffer.from('Two\n');
      await markWriting(below, gitDirectory, {
        files: [{ path: 'a.md', content, before: Buffer.from('One\n') }],
      });
      expect(interruptedTidy(below, gitDirectory)).toBeUndefined();
      write(below, { 'a.md': 'Two\n' });
      expect(interruptedTidy(below, gitDirectory)).toContain(
        'git restore --source=HEAD --staged --worktree -- a.md',
      );
      expect(interruptedTidy(root, gitDirectory)).toBeUndefined();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.each(['merge', 'rebase', 'cherry-pick', 'bisect'])(
    'waits until a %s is over',
    async (operation) => {
      const fixture = broken((root) => write(root, { 'notes.txt': 'One\n' }));
      const { root } = fixture;
      git(root, 'checkout', '-qb', 'other');
      write(root, { 'notes.txt': 'Two\n' });
      commit(root);
      git(root, 'checkout', '-q', 'main');
      write(root, { 'notes.txt': 'Three\n' });
      commit(root);
      if (operation === 'bisect') git(root, 'bisect', 'start');
      else expect(() => git(root, operation, 'other')).toThrow();
      const before = hashes(root);
      for (const options of [{}, { yes: true, allowDirty: true }])
        expect(await tidy(fixture, options)).toMatchObject({
          status: 'refused',
          error: {
            code: 'git-operation',
            message: expect.stringContaining(`middle of a ${operation}`),
          },
        });
      expect(hashes(root)).toEqual(before);
    },
  );
});

describe('links from files tidy leaves alone', () => {
  it("asks when another tool's file links to a finished plan", async () => {
    const from = 'docs/plans/web/20261201-done.md';
    const fixture = workspace({
      files: {
        [from]: plan('plan-web-20261201-done'),
        '.cursor/rules/plan.md': `[Plan](../../${from})\n`,
      },
    });
    const { report: found } = await planned(fixture, { only: ['docs'] });
    expect(
      decisions(found.items).find(({ path }) => path === from)?.next,
    ).toContain('.cursor/rules/plan.md links to it');
  });
});

describe('agents-map', () => {
  const only = { yes: true, only: 'agents' };

  it('writes both sections again, and keeps the text around them', async () => {
    const fixture = workspace({ prepare: (root) => installAgents(root) });
    const applied = await tidy(fixture, only);
    expect(applied.error).toBeUndefined();
    expect(applied.items.map(({ code }) => code).sort()).toEqual([
      'agents-instructions-outdated',
      'agents-map-stale',
    ]);
    expect(applied.changes.map(({ path }) => path)).toEqual([
      '.megamono/artifacts.json',
      'AGENTS.md',
    ]);
    const agents = read(fixture.root, 'AGENTS.md');
    expect(agents).toMatch(/^# Ours\n/);
    expect(agents).toContain('Kept.');
    expect(agents).not.toContain('Older text.');
    expect(agents).toContain('apps/web');
    expect(agents).toContain('run `megamono tidy`');
  });

  it('leaves a section that someone has edited', async () => {
    const fixture = workspace({
      prepare: (root) => installAgents(root, undefined, 'agents.map'),
    });
    const applied = await tidy(fixture, only);
    expect(applied.error).toBeUndefined();
    expect(safe(applied.items).map(({ code }) => code)).toEqual([
      'agents-instructions-outdated',
    ]);
    expect(read(fixture.root, 'AGENTS.md')).toContain('By hand.');
  });

  it("leaves an AGENTS.md that isn't UTF-8 alone, and says so", async () => {
    const latin1 = Buffer.from('R\xe9sum\xe9\n', 'latin1');
    const fixture = workspace({
      projects: [{ ...WEB, tags: WEB.tags.slice(0, 3) }],
      prepare: (root) => {
        installAgents(root);
        const path = join(root, 'AGENTS.md');
        writeFileSync(path, Buffer.concat([latin1, readFileSync(path)]));
      },
    });
    const file = join(fixture.root, 'AGENTS.md');
    const registry = read(fixture.root, '.megamono/artifacts.json');
    const before = readFileSync(file);
    // On its own, and to follow another fix.
    for (const group of ['agents', 'tags', undefined]) {
      const applied = await tidy(fixture, { yes: true, only: group });
      expect(applied.error).toBeUndefined();
      expect(readFileSync(file)).toEqual(before);
      expect(read(fixture.root, '.megamono/artifacts.json')).toBe(registry);
      if (group !== 'tags')
        expect(
          decisions(applied.items).find(
            ({ code }) => code === 'agents-map-stale',
          )?.next,
        ).toContain("AGENTS.md isn't UTF-8");
      if (applied.changes.length > 0) commit(fixture.root);
    }
  });

  it('keeps a current map current when another fix changes the project', async () => {
    const fixture = workspace({
      projects: [{ ...WEB, tags: WEB.tags.slice(0, 3) }],
      prepare: (root) => installAgents(root),
    });
    await tidy(fixture, only);
    commit(fixture.root);
    const applied = await tidy(fixture, { yes: true, only: 'tags' });
    expect(applied.changes.map(({ path }) => path)).toEqual([
      '.megamono/artifacts.json',
      'AGENTS.md',
      'apps/web/project.json',
    ]);
    expect(printed.join('\n')).toContain('Then, to match:');
    const { report: left } = await planned(fixture, { only: ['agents'] });
    expect(left.items).toEqual([]);
  });

  it('lists the map when it has to follow a fix, but the file has changes', async () => {
    const fixture = workspace({
      projects: [{ ...WEB, tags: WEB.tags.slice(0, 3) }],
      prepare: (root) => installAgents(root),
    });
    await tidy(fixture, only);
    commit(fixture.root);
    const agents = `${read(fixture.root, 'AGENTS.md')}\nUnsaved.\n`;
    writeFileSync(join(fixture.root, 'AGENTS.md'), agents);
    const { report } = await planned(fixture);
    expect(decisions(report.items)).toContainEqual(
      expect.objectContaining({ code: 'agents-map-stale' }),
    );
    expect(read(fixture.root, 'AGENTS.md')).toBe(agents);
  });
});

describe('the notes of a project', () => {
  const only = { yes: true, only: 'agents' };
  const NOTE = 'crates/syncd/AGENTS.md';
  const CRATE: Project = {
    name: 'syncd',
    root: 'crates/syncd',
    type: 'app',
    projectType: 'application',
    tags: [
      'type:app',
      'scope:shop',
      'platform:rust',
      'visibility:internal',
      'app:cli',
    ],
    targets: { build: { executor: 'nx:noop' } },
  };

  it('are written with the map, around the text that is there', async () => {
    const fixture = workspace({
      projects: [WEB, CRATE],
      files: { [NOTE]: '# Syncd\n' },
      prepare: (root) => installAgents(root),
    });
    const applied = await tidy(fixture, only);
    expect(applied.error).toBeUndefined();
    expect(safe(applied.items).map(({ code }) => code)).toContain(
      'agents-notes-stale',
    );
    expect(read(fixture.root, NOTE)).toMatch(
      /^# Syncd\n[^]*## Notes for `syncd`/,
    );
    expect(read(fixture.root, 'AGENTS.md')).toContain(`[Notes](${NOTE})`);
    commit(fixture.root);
    const { report } = await planned(fixture, { only: ['agents'] });
    expect(report.items).toEqual([]);
  });

  it('are never deleted, which megamono:agents does instead', async () => {
    const fixture = workspace({
      projects: [WEB, CRATE],
      prepare: (root) => installAgents(root),
    });
    await tidy(fixture, only);
    const config = JSON.parse(read(fixture.root, 'megamono.json'));
    write(fixture.root, {
      'megamono.json': JSON.stringify({
        ...config,
        agents: { projectNotes: 'none' },
      }),
    });
    commit(fixture.root);
    const note = read(fixture.root, NOTE);
    const applied = await tidy(fixture, only);
    expect(applied.error).toBeUndefined();
    expect(read(fixture.root, NOTE)).toBe(note);
    expect(
      decisions(applied.items).find(
        ({ code }) => code === 'agents-notes-stale',
      ),
    ).toMatchObject({ command: expect.stringMatching(/agents/) });
  });
});

describe('health and tidy', () => {
  it('counts the fixes in the issue exactly as the plan does', async () => {
    const { root, graph } = seeded();
    const now = new Date(NOW);
    const survey = await surveyWorkspace({ root, graph, now });
    if (!survey.health) throw new Error('No health report.');
    const report = await withTidyPlan(survey.health, { root, graph, now });
    const { report: found } = await planTidy(survey);
    expect(report.tidy).toMatchObject(found.summary);
    expect(
      report.findings
        .filter(({ fixable }) => fixable)
        .map(({ state, fixable }) => [state, fixable]),
    ).toEqual([
      ['agents-instructions-outdated', 'agents-map'],
      ['agents-map-stale', 'agents-map'],
      ['managed-skill-outdated', 'managed-refresh'],
      ['nx-cache-directory-set', 'remove-legacy-cache-directory'],
    ]);
    // `megamono explain` matches these with the findings, to name the skill.
    expect(
      report.tidy?.needsYou.map(({ check, fingerprint }) => [
        check,
        fingerprint,
      ]),
    ).toEqual(
      decisions(found.items).map(({ check, fingerprint }) => [
        check,
        fingerprint,
      ]),
    );
    const body = renderHealthIssueBody(report);
    expect(body).toContain(
      `\`megamono tidy --yes\` fixes ${found.summary.safe} of ${found.summary.findings}.`,
    );
    for (const { summary } of decisions(found.items))
      expect(body).toContain(summary);
  });

  it('lists a problem once when check and health both report it', async () => {
    const { root, graph } = seeded();
    const findings = surveyFindings(
      await surveyWorkspace({ root, graph, now: new Date(NOW) }),
    );
    expect(
      findings.filter(({ message, path }) =>
        `${message} ${path}`.includes('drift-check'),
      ),
    ).toHaveLength(1);
    expect(
      findings.map(({ code }) => code).filter((code) => /^agents-/.test(code)),
    ).toEqual(['agents-instructions-outdated', 'agents-map-stale']);
  });

  it('has a short text plan when there is nothing to do', async () => {
    const fixture = workspace();
    await tidy(fixture, { yes: true });
    expect(renderTidyPlan(await planned(fixture))).toBe(
      'megamono tidy · nothing to do',
    );
  });
});
