// @vitest-environment node
import type { ProjectGraph, TargetConfiguration } from '@nx/devkit';
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { expectReportsToMatch } from '../../tests/report-schema';
import { readAcceptedSpecs } from './agents/context';
import { DEFAULT_MEGAMONO_CONFIG, type MegamonoConfig } from './config';
import { generateDocsIndexes, validateRepositoryDocs } from './docs';
import type { LoadedGraph } from './doctor-graph';
import { runExplain } from './explain';
import {
  explainExitCode,
  MAX_OVERVIEW_LINES,
  renderExplainReport,
  type ExplainProject,
  type ExplainReport,
  type ExplainWorkspace,
} from './explain-report';
import { runRepositoryHealth, type RepositoryHealthReport } from './health';
import { analyzeWorkspaceStructure } from './structural-check';

const SECRET = 'do-not-print-this-value';
const NOW = new Date('2026-09-20T12:00:00Z');

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'megamono-explain-'));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function write(files: Readonly<Record<string, string | object>>): void {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(
      join(root, path),
      typeof content === 'string' ? content : JSON.stringify(content),
    );
  }
}

interface Fixture {
  readonly root: string;
  readonly tags: string;
  readonly type?: 'app' | 'lib' | 'e2e';
  readonly uses?: readonly string[];
  readonly implicit?: readonly string[];
  readonly targets?: Readonly<Record<string, TargetConfiguration>>;
}

function graphOf(projects: Readonly<Record<string, Fixture>>): ProjectGraph {
  const entries = Object.entries(projects);
  return {
    nodes: Object.fromEntries(
      entries.map(([name, { root, tags, type = 'lib', targets = {} }]) => [
        name,
        {
          name,
          type,
          data: {
            root,
            projectType: type === 'lib' ? 'library' : 'application',
            tags: tags.split(' ').filter(Boolean),
            targets,
          },
        },
      ]),
    ),
    dependencies: Object.fromEntries(
      entries.map(([source, { uses = [], implicit = [] }]) => [
        source,
        [
          ...uses.map((target) => ({ source, target, type: 'static' })),
          ...implicit.map((target) => ({ source, target, type: 'implicit' })),
        ],
      ]),
    ),
  };
}

const APP = 'type:app scope:acme visibility:internal';
const PROJECTS: Readonly<Record<string, Fixture>> = {
  'acme-api': {
    root: 'apps/api',
    type: 'app',
    tags: `${APP} platform:node`,
    uses: [
      'acme-nest-billing',
      'acme-prisma-primary',
      'shared-util',
      'npm:@nestjs/core@11.0.0',
      'npm:next-auth',
    ],
    targets: {
      serve: { continuous: true },
      build: { metadata: { description: 'Builds the API' } },
      test: {},
    },
  },
  'acme-web': {
    root: 'apps/web',
    type: 'app',
    tags: `${APP} platform:web`,
    uses: ['shared-util', 'npm:next'],
    targets: { dev: { continuous: true } },
  },
  'acme-admin': {
    root: 'apps/admin',
    type: 'app',
    tags: 'type:app visibility:internal platform:web',
    implicit: ['acme-api'],
  },
  'acme-api-e2e': {
    root: 'apps/api-e2e',
    type: 'e2e',
    tags: `${APP} platform:node`,
    implicit: ['acme-api'],
    targets: { e2e: {}, 'e2e-ci': {}, 'e2e-ci--src/a.spec.ts': {} },
  },
  'acme-nest-billing': {
    root: 'packages/nest-billing',
    tags: 'type:feature scope:acme platform:node',
  },
  'acme-prisma-primary': {
    root: 'libs/prisma/primary',
    tags: 'type:data scope:acme platform:node',
  },
  'shared-util': { root: 'packages/util', tags: 'type:util scope:shared' },
  megamono: { root: '.megamono', type: 'app', tags: 'type:app scope:shared' },
  'megamono-docs': { root: 'docs', tags: 'type:util scope:shared' },
};

const CONFIG: MegamonoConfig = {
  ...DEFAULT_MEGAMONO_CONFIG,
  conventions: {
    ...DEFAULT_MEGAMONO_CONFIG.conventions,
    packageManager: 'pnpm',
  },
  adoption: {
    ...DEFAULT_MEGAMONO_CONFIG.adoption,
    modules: ['docs', 'health'],
  },
  platforms: ['node', 'web'],
  ports: { api: 44791, web: 44792 },
  services: {
    runner: 'springbar',
    requirements: { redis: '8', postgres: '17' },
  },
  health: {
    ...DEFAULT_MEGAMONO_CONFIG.health,
    projectAliases: { billing: ['acme-api', 'acme-nest-billing'] },
  },
};

interface Front {
  readonly status?: string;
  readonly projects?: readonly string[];
  readonly title?: string;
  readonly extra?: string;
}
/** The path and text of a document. */
function record(
  id: string,
  {
    status = 'accepted',
    projects = ['acme-api'],
    title = id,
    extra = '',
  }: Front = {},
): Readonly<Record<string, string>> {
  const type = id.split('-')[0];
  return {
    [`docs/${type}s/${id}.md`]: `---
id: '${id}'
type: '${type}'
status: '${status}'
visibility: 'internal'
projects: [${projects.map((name) => `'${name}'`).join(', ')}]
topics: ['architecture']
summary: 'About ${id}'
date: '2026-09-01'
supersedes: null
references: []
external_references: []
${extra}---

# ${title}

Text.
`,
  };
}

const DOCUMENTS = {
  ...record('spec-acme-api-0000', { title: 'Billing portal' }),
  ...record('spec-acme-api-0001', {
    title: 'How web calls the API',
    projects: ['acme-api', 'acme-web'],
    extra: `architecture:
  allowed_dependencies:
    - { from: 'acme-web', to: 'acme-api' }
    - { from: 'acme-api', to: 'shared-util' }
  forbidden_dependencies: []
`,
  }),
  ...record('spec-acme-api-0002', {
    status: 'draft',
    title: 'A draft',
    extra: `architecture:
  allowed_dependencies:
    - { from: 'shared-util', to: 'acme-api' }
  forbidden_dependencies: []
`,
  }),
  ...record('spec-billing-0000', { projects: ['billing'], title: 'An alias' }),
  ...record('spec-acme-web-0000', { projects: ['acme-web'] }),
  ...record('plan-acme-api-20260901-billing-portal', {
    status: 'in-progress',
    title: 'Build the portal',
  }),
};

async function indexDocs(config = CONFIG) {
  const { documents, diagnostics } = await validateRepositoryDocs(root, config);
  await generateDocsIndexes(root, config, documents);
  return { documents, diagnostics };
}

async function acme(): Promise<void> {
  write({
    'package.json': { name: 'acme' },
    'megamono.json': CONFIG,
    'docs/archives/INDEX.md': '',
    'apps/api/AGENTS.md': '# API',
    'apps/api/.env': `DATABASE_URL=${SECRET}\n`,
    'apps/api/env.contract.json': {
      files: ['.env'],
      variables: { DATABASE_URL: { required: true, secret: true } },
    },
    ...DOCUMENTS,
  });
  await indexDocs();
}

const explain = (project?: string, graph: LoadedGraph = graphOf(PROJECTS)) =>
  runExplain({
    root,
    now: NOW,
    loadGraph: async () => graph,
    ...(project === undefined ? {} : { project }),
  });
async function explained(
  project = 'acme-api',
  graph?: ProjectGraph,
): Promise<ExplainProject> {
  const report = await explain(project, graph);
  if (!('project' in report)) throw new Error(JSON.stringify(report));
  return report.project;
}
async function overview(graph?: ProjectGraph): Promise<ExplainWorkspace> {
  const report = await explain(undefined, graph);
  if (!('workspace' in report)) throw new Error(JSON.stringify(report));
  return report.workspace;
}

function saveHealth(report: object, ageDays = 3): void {
  write({ '.megamono/health.json': report });
  const saved = new Date(NOW.getTime() - ageDays * 86_400_000);
  utimesSync(join(root, '.megamono/health.json'), saved, saved);
}
const finding = {
  check: 'spec-drift',
  fingerprint: 'x',
  projects: ['acme-api'],
  state: 'missing-architecture-edge',
  summary: 'The spec and the graph differ',
};

describe('a project', () => {
  beforeEach(acme);

  it('prints what the spec shows, from the sources it names', async () => {
    saveHealth({
      findings: [finding],
      tidy: {
        needsYou: [
          { check: 'spec-drift', fingerprint: 'x', skill: 'drift-check' },
        ],
      },
    });
    expect(renderExplainReport(await explain('acme-api'), 'text'))
      .toMatchInlineSnapshot(`
      "acme-api · app · node · scope:acme · internal
      apps/api · Nest · port 44791

      Depends on    acme-nest-billing (feature), acme-prisma-primary (data),
                    shared-util (util)
      Used by       acme-admin (app, implicit), acme-web (app, declared in
                    spec-acme-api-0001)
      Tasks         build, serve (continuous), test, e2e → acme-api-e2e
      Services      postgres, redis (Springbar), for the whole repository
      Docs          spec-acme-api-0000 Billing portal (accepted)
                    spec-acme-api-0001 How web calls the API (accepted)
                    spec-billing-0000 An alias (accepted)
                    plan-acme-api-20260901-billing-portal Build the portal
                      (in-progress)
                    spec-acme-api-0002 A draft (draft)
      Health        1 finding, saved 3 days ago
                    spec drift: The spec and the graph differ → drift-check
      Notes         apps/api/AGENTS.md
      More          pnpm exec nx show project acme-api"
    `);
  });

  it('lists exactly the edges in the graph', async () => {
    const { dependsOn, usedBy } = await explained();
    expect(
      dependsOn.map(({ name, typeTags, edges }) => [
        name,
        ...typeTags,
        ...edges,
      ]),
    ).toEqual([
      ['acme-nest-billing', 'feature', 'static'],
      ['acme-prisma-primary', 'data', 'static'],
      ['shared-util', 'util', 'static'],
    ]);
    expect(
      usedBy.map(({ name, edges, declaredIn, e2e }) => ({
        name,
        edges,
        declaredIn,
        e2e,
      })),
    ).toEqual([
      { name: 'acme-admin', edges: ['implicit'], declaredIn: [], e2e: false },
      { name: 'acme-api-e2e', edges: ['implicit'], declaredIn: [], e2e: true },
      // Only an accepted spec counts, so the draft's edge isn't here.
      {
        name: 'acme-web',
        edges: [],
        declaredIn: ['spec-acme-api-0001'],
        e2e: false,
      },
    ]);
    const util = await explained('shared-util');
    expect(util.usedBy.map(({ name }) => name)).toEqual([
      'acme-api',
      'acme-web',
    ]);
    expect(util.usedBy[0].declaredIn).toEqual(['spec-acme-api-0001']);
    expect(renderExplainReport(await explain('shared-util'), 'text')).toContain(
      'acme-api (app), acme-web (app)',
    );
  });

  it('lists exactly the targets, and the E2E task that another project has', async () => {
    expect((await explained()).tasks).toEqual([
      { name: 'build', description: 'Builds the API', continuous: false },
      { name: 'serve', continuous: true },
      { name: 'test', continuous: false },
      { name: 'e2e', continuous: false, inProject: 'acme-api-e2e' },
    ]);
    // Nx's tasks for single files are one line in text, and whole in JSON.
    const text = renderExplainReport(await explain('acme-api-e2e'), 'text');
    expect(text).toContain('e2e, e2e-ci (in 1 part)');
    expect(text).not.toContain('a.spec.ts');
    expect((await explained('acme-api-e2e')).tasks).toContainEqual({
      name: 'e2e-ci--src/a.spec.ts',
      continuous: false,
      partOf: 'e2e-ci',
    });
  });

  it('says when only E2E tests use the project', async () => {
    const { 'acme-api': api, 'acme-api-e2e': e2e } = PROJECTS;
    const usedBy = async (projects: Readonly<Record<string, Fixture>>) =>
      /^Used by +(.*)$/m.exec(
        renderExplainReport(
          await explain('acme-api', graphOf(projects)),
          'text',
        ),
      )?.[1];
    write({ 'docs/specs/spec-acme-api-0001.md': '' });
    expect(await usedBy({ 'acme-api': api, 'acme-api-e2e': e2e })).toBe(
      'only its E2E tests',
    );
    expect(await usedBy({ 'acme-api': api })).toBe('no other project');
  });

  it('reads the port and services from megamono.json', async () => {
    const { port, services } = await explained();
    const saved = JSON.parse(
      readFileSync(join(root, 'megamono.json'), 'utf8'),
    ) as MegamonoConfig;
    expect(port).toBe(saved.ports['api']);
    expect(services).toEqual({
      appliesTo: 'repository',
      runner: 'Springbar',
      names: Object.keys(saved.services.requirements).sort(),
    });
    expect((await explained('acme-admin')).port).toBeNull();
    expect((await explained('shared-util')).port).toBeNull();
  });

  it('names a framework only for an app that the graph links to it', async () => {
    expect((await explained()).frameworks).toEqual(['Nest']);
    expect((await explained('acme-web')).frameworks).toEqual(['Next.js']);
    expect((await explained('acme-admin')).frameworks).toEqual([]);
  });

  it('lists the documents that INDEX.md has for the project, and no others', async () => {
    const index = readFileSync(join(root, 'docs/INDEX.md'), 'utf8');
    const rows = index.split('\n').flatMap((line) => {
      const [, id, path, projects] =
        /^\| \[`([^`]+)`\]\(([^)]+)\)(?:[^|]*\|){4}([^|]*)\|/.exec(line) ?? [];
      return id
        ? [{ id, path, projects: projects.split(',').map((p) => p.trim()) }]
        : [];
    });
    expect(rows).toHaveLength(Object.keys(DOCUMENTS).length);
    for (const name of ['acme-api', 'acme-web', 'acme-nest-billing']) {
      const { docs } = await explained(name);
      expect(
        docs?.entries.map(({ id, path }) => `${id} ${path}`).sort(),
      ).toEqual(
        rows
          .filter(({ projects }) =>
            // An alias stands for the projects that megamono.json gives it.
            projects.some((project) =>
              (CONFIG.health.projectAliases[project] ?? [project]).includes(
                name,
              ),
            ),
          )
          .map(({ id, path }) => `${id} docs/${path}`)
          .sort(),
      );
      for (const id of readAcceptedSpecs(index).get(name) ?? [])
        expect(docs?.entries).toContainEqual(
          expect.objectContaining({ id, type: 'spec', status: 'accepted' }),
        );
    }
  });

  it('says when the index is out of date or a document cannot be read', async () => {
    write({
      ...record('decision-acme-api-0000', { status: 'proposed' }),
      'docs/specs/broken.md': '---\nid: [\n---\n',
    });
    const { docs } = await explained();
    expect(docs).toMatchObject({
      indexStatus: 'stale',
      unreadable: ['docs/specs/broken.md'],
    });
    expect(docs?.entries.map(({ id }) => id)).toContain(
      'decision-acme-api-0000',
    );
    const text = renderExplainReport(await explain('acme-api'), 'text');
    expect(text).toContain('docs/INDEX.md is out of date');
    expect(text.replace(/\s+/g, ' ')).toContain(
      "1 file couldn't be read as a document: docs/specs/broken.md",
    );
  });

  it('counts the documents after the first ten', async () => {
    write(
      Object.assign(
        {},
        ...Array.from({ length: 12 }, (_, index) =>
          record(`decision-acme-api-${String(index).padStart(4, '0')}`),
        ),
      ),
    );
    await indexDocs();
    const text = renderExplainReport(await explain('acme-api'), 'text');
    expect((await explained()).docs?.entries).toHaveLength(17);
    expect(text).toContain('and 7 more in docs/INDEX.md');
    // Accepted specs and current plans come first.
    expect(text).toContain('plan-acme-api-20260901-billing-portal');
    expect(text).toContain('spec-billing-0000');
  });

  it('says when the index lists documents that are gone, or is gone itself', async () => {
    const said = async (project?: string) => {
      const report = await explain(project);
      if (report.status === 'failed') throw new Error(report.error.message);
      const { docs } = 'project' in report ? report.project : report.workspace;
      const text = renderExplainReport(report, 'text');
      return [
        docs?.indexStatus,
        /docs\/INDEX\.md is (missing|out of date)/.exec(text)?.[1],
      ];
    };
    for (const project of ['acme-api', undefined]) {
      write(DOCUMENTS);
      await indexDocs();
      expect(await said(project)).toEqual(['current', undefined]);
      for (const path of Object.keys(DOCUMENTS)) rmSync(join(root, path));
      expect(await said(project)).toEqual(['stale', 'out of date']);
      await indexDocs();
      expect(await said(project)).toEqual(['current', undefined]);
      rmSync(join(root, 'docs'), { recursive: true });
      expect(await said(project)).toEqual(['missing', 'missing']);
      // There's nothing for a link to open.
      expect(renderExplainReport(await explain(project), 'md')).not.toContain(
        '](docs/INDEX.md)',
      );
      write({ 'docs/archives/INDEX.md': '' });
    }
  });

  it("doesn't call a new workspace's index out of date", async () => {
    rmSync(join(root, 'docs'), { recursive: true });
    // What workspace-init writes, before there is anything to list.
    write({ 'docs/INDEX.md': '# Repository documentation index\n' });
    expect((await explained()).docs?.indexStatus).toBe('current');
  });

  it("doesn't list documents in a repository without them", async () => {
    write({
      'megamono.json': {
        ...CONFIG,
        adoption: { ...CONFIG.adoption, modules: ['lint'] },
      },
    });
    expect((await explained()).docs).toBeNull();
    expect(
      renderExplainReport(await explain('acme-api'), 'text').replace(
        /\s+/g,
        ' ',
      ),
    ).toContain("this repository doesn't use Megamono's documents");
  });

  it('has no fields for env names and owners yet, and never prints a value', async () => {
    const report = await explain('acme-api');
    expect(Object.keys(await explained())).not.toContain('env');
    expect(Object.keys(await explained())).not.toContain('owners');
    for (const format of ['text', 'md', 'json'] as const)
      expect(renderExplainReport(report, format)).not.toMatch(
        new RegExp(`${SECRET}|DATABASE_URL|\\bowners?\\b`, 'i'),
      );
  });
});

describe('a plan in progress', () => {
  beforeEach(acme);
  const PLAN = 'docs/plans/plan-acme-api-20260901-billing-portal.md';
  const git = (args: readonly string[], cwd = root, date = NOW) =>
    execFileSync(
      'git',
      [
        ...['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.com'],
        ...['-c', 'commit.gpgsign=false', ...args],
      ],
      {
        cwd,
        encoding: 'utf8',
        stdio: 'pipe',
        env: { ...process.env, GIT_COMMITTER_DATE: date.toISOString() },
      },
    );
  const commit = (ageDays: number) => {
    git(['add', '-A']);
    const date = new Date(NOW.getTime() - ageDays * 86_400_000);
    git(['commit', '-qm', 'change'], root, date);
    return date.toISOString();
  };
  /** The plan as the project page and the overview have it. */
  const plans = async (from = root) => {
    const [project, workspace] = await Promise.all(
      ['acme-api', undefined].map((name) =>
        runExplain({
          root: from,
          now: NOW,
          loadGraph: async () => graphOf(PROJECTS),
          ...(name ? { project: name } : {}),
        }),
      ),
    );
    if (!('project' in project) || !('workspace' in workspace))
      throw new Error('no answer');
    const text = renderExplainReport(project, 'text').replace(/\s+/g, ' ');
    return {
      plan: project.project.docs?.entries.find(({ type }) => type === 'plan'),
      overview: workspace.workspace.docs?.inProgressPlans[0],
      others: project.project.docs?.entries.filter(
        ({ type, lastChangedAt }) => type !== 'plan' && lastChangedAt,
      ),
      said: /Build the portal \(([^)]*)\)/.exec(text)?.[1],
    };
  };

  it('says when Git last saw it change', async () => {
    git(['init', '-q']);
    commit(40);
    write({
      [PLAN]: `${readFileSync(join(root, PLAN), 'utf8')}\nMore.\n`,
    });
    const lastChangedAt = commit(12);
    write({ 'docs/later.txt': '' });
    commit(2);
    const { plan, overview: listed, others, said } = await plans();
    expect(plan).toMatchObject({ lastChangedAt, ageDays: 12 });
    expect(listed).toEqual(plan);
    expect(others).toEqual([]);
    expect(said).toBe('in-progress, updated 12 days ago');
  });

  it("leaves the date out when Git can't tell", async () => {
    const nothing = async (from?: string) => {
      const { plan, said } = await plans(from);
      expect(plan).not.toHaveProperty('lastChangedAt');
      expect(plan).not.toHaveProperty('ageDays');
      expect(said).toBe('in-progress');
    };
    await nothing(); // No repository.
    git(['init', '-q']);
    await nothing(); // No history.
    commit(40);
    expect((await plans()).said).toBe('in-progress, updated 40 days ago');
    write({ 'docs/later.txt': '' });
    commit(2);
    // Here Git says that the plan changed with the only commit it has.
    const clone = mkdtempSync(join(tmpdir(), 'megamono-explain-clone-'));
    try {
      git(['clone', '-q', '--depth=1', `file://${root}`, clone]);
      await nothing(clone);
    } finally {
      rmSync(clone, { recursive: true, force: true });
    }
    write({ [PLAN]: `${readFileSync(join(root, PLAN), 'utf8')}\nNow.\n` });
    await nothing(); // It changed after the last commit.
  });

  it('fetches nothing into a partial clone', async () => {
    git(['init', '-q']);
    commit(40);
    write({ 'docs/later.txt': '' });
    commit(2);
    for (const setting of ['allowFilter', 'allowAnySHA1InWant'])
      git(['config', `uploadpack.${setting}`, 'true']);
    const clone = mkdtempSync(join(tmpdir(), 'megamono-explain-partial-'));
    try {
      // Without trees, the history can't say which commit changed a file.
      git(['clone', '-q', '--filter=tree:0', `file://${root}`, clone]);
      const objects = () =>
        readdirSync(join(clone, '.git/objects'), { recursive: true }).sort();
      const before = objects();
      expect((await plans(clone)).said).toBe('in-progress');
      expect(objects()).toEqual(before);
    } finally {
      rmSync(clone, { recursive: true, force: true });
    }
  });
});

describe('tags', () => {
  beforeEach(acme);

  it('calls a tag missing exactly when the structural check does', async () => {
    const tags = [
      '',
      'type:app',
      'type:util',
      'scope:acme',
      'scope:acme scope:shop type:ui type:util',
      'platform:web',
      'visibility:public',
      `${APP} platform:web`,
    ];
    for (const type of ['app', 'lib', 'e2e'] as const) {
      const graph = graphOf(
        Object.fromEntries(
          tags.map((tag, index) => [
            `p${index}`,
            { root: `apps/p${index}`, tags: tag, type },
          ]),
        ),
      );
      const { diagnostics } = await analyzeWorkspaceStructure(
        root,
        graph,
        CONFIG,
        new Set(),
      );
      for (const name of Object.keys(graph.nodes)) {
        const { missingTags } = await explained(name, graph);
        expect(missingTags, `${type} ${name}`).toEqual(
          diagnostics.flatMap(({ code, path, subject }) =>
            code === 'require-tags' && path === name && subject
              ? [subject]
              : [],
          ),
        );
        const [first] = renderExplainReport(
          await explain(name, graph),
          'text',
        ).split('\n');
        for (const family of ['type', 'platform', 'scope', 'visibility'])
          expect(first.includes(`no ${family} tag`)).toBe(
            missingTags.includes(family),
          );
      }
    }
  });

  it('shows every value when a project has two', async () => {
    const graph = graphOf({
      both: { root: 'both', tags: 'type:ui type:util scope:a scope:b' },
    });
    expect(
      renderExplainReport(await explain('both', graph), 'text').split('\n')[0],
    ).toBe('both · ui + util · scope:a + scope:b');
  });
});

describe('the saved health report', () => {
  beforeEach(acme);
  const line = async () =>
    renderExplainReport(await explain('acme-api'), 'text')
      .replace(/\s+/g, ' ')
      .replace(/^.* Health /, '')
      .replace(/ (?:Notes|More) .*$/, '');

  it('is never made by explain', async () => {
    expect(await line()).toBe('No health report yet; run megamono health.');
    expect(existsSync(join(root, '.megamono'))).toBe(false);
  });

  it.each([
    ['not json', "can't be read; run megamono health again."],
    ['{"findings": 3}', "can't be read; run megamono health again."],
  ])("doesn't guess at %s", async (content, message) => {
    write({ '.megamono/health.json': content });
    expect(await line()).toBe(`.megamono/health.json ${message}`);
  });

  it("doesn't say that a project is clean when an older report can't tell", async () => {
    saveHealth({ findings: [{ ...finding, projects: undefined }] });
    expect((await explained()).health).toMatchObject({
      status: 'no-projects',
      findings: [],
    });
    expect(await line()).toBe(
      "The saved report doesn't say which projects it's about; run megamono health again.",
    );
  });

  it('names what fixes a finding, how old the report is, and what it skipped', async () => {
    saveHealth(
      {
        coverage: {
          'spec-drift': { status: 'completed' },
          'orphaned-libraries': { status: 'skipped' },
        },
        findings: [
          finding,
          { ...finding, projects: ['acme-web'] },
          { ...finding, fingerprint: 'y', fixable: 'docs-index' },
          { ...finding, check: 'new-check', fingerprint: 'z' },
        ],
        tidy: {
          needsYou: [
            { check: 'spec-drift', fingerprint: 'x', skill: 'drift-check' },
          ],
        },
      },
      1,
    );
    expect(await line()).toBe(
      '3 findings, saved 1 day ago' +
        ' spec drift: The spec and the graph differ → drift-check' +
        ' spec drift: The spec and the graph differ → megamono tidy' +
        ' new-check: The spec and the graph differ' +
        ' Not fully checked: orphaned library',
    );
  });

  it('matches what health itself reports for each project', async () => {
    const graph = graphOf(PROJECTS);
    const { documents } = await indexDocs();
    const report: RepositoryHealthReport = await runRepositoryHealth({
      workspaceRoot: root,
      graph,
      config: CONFIG,
      documents,
      checks: ['spec-drift', 'orphaned-libraries'],
      now: NOW,
    });
    expect(report.findings).not.toEqual([]);
    saveHealth(report, 0);
    for (const name of Object.keys(PROJECTS))
      expect(
        (await explained(name)).health.findings.map(({ summary }) => summary),
      ).toEqual(
        report.findings
          .filter(({ projects }) => projects.includes(name))
          .map(({ summary }) => summary),
      );
    // The spec's edge that has no import is about both of its projects.
    for (const name of ['acme-web', 'acme-api'])
      expect((await explained(name)).health.findings).toContainEqual(
        expect.objectContaining({ state: 'missing-architecture-edge' }),
      );
    expect((await overview()).health.findingCount).toBe(report.findings.length);
  });
});

/** Everything in a report that isn't an object or a list. */
function leaves(value: unknown): string[] {
  if (value === null || typeof value === 'boolean') return [];
  return typeof value === 'object'
    ? Object.values(value).flatMap(leaves)
    : [String(value)];
}

describe('formats', () => {
  beforeEach(async () => {
    await acme();
    saveHealth({ findings: [finding] });
  });
  const reports = async () => [
    ...(await Promise.all(Object.keys(PROJECTS).map((name) => explain(name)))),
    await explain(),
    await explain('nope'),
  ];

  it('matches the published schema', async () => {
    expectReportsToMatch(
      'explain-report.schema.json',
      (await reports()).map((report) =>
        JSON.parse(renderExplainReport(report, 'json')),
      ),
    );
  });

  it('says where the Nx cache is, and whether every checkout uses it', async () => {
    const line = async (cache: object | null) => {
      const report = await explain();
      if (!('workspace' in report) || !report.workspace)
        throw new Error('No workspace.');
      return renderExplainReport(
        {
          ...report,
          workspace: { ...report.workspace, cache } as typeof report.workspace,
        },
        'text',
      );
    };
    expect(await line({ path: '~/.nx/ab12/cache', shared: true })).toContain(
      '~/.nx/ab12/cache, shared by every checkout',
    );
    expect(await line({ path: '.nx/cache', shared: false })).toMatch(
      /\.nx\/cache, only for this checkout → megamono cache status/,
    );
    expect(await line(null)).not.toMatch(/^Cache/m);
  });

  it('gives each name one meaning', async () => {
    const shapes = new Map<string, Set<string>>();
    const visit = (value: unknown): void => {
      if (Array.isArray(value)) value.forEach(visit);
      else if (typeof value === 'object' && value !== null)
        for (const [name, child] of Object.entries(value)) {
          if (child !== null)
            shapes.set(
              name,
              (shapes.get(name) ?? new Set()).add(
                Array.isArray(child) ? 'list' : typeof child,
              ),
            );
          visit(child);
        }
    };
    (await reports()).forEach(visit);
    expect(shapes.size).toBeGreaterThan(40);
    expect(
      [...shapes].filter(([, found]) => found.size > 1).map(([name]) => name),
    ).toEqual([]);
  });

  it('has everything in JSON that text says', async () => {
    const fixed = new Set(
      `Depends on Used by Tasks Services Docs Health Cache Notes More Platforms Start with
      no other project projects in scope scopes tag type visibility platform none about this
      port continuous implicit declared for the whole repository and more
      finding findings saved days ago accepted specs spec in-progress plan plans open
      decision decisions E2E app part parts`.split(/\s+/),
    );
    for (const report of await reports()) {
      if (report.status === 'failed') continue;
      let text = renderExplainReport(report, 'text').replace(/\s+/g, ' ');
      for (const value of leaves(report).sort((a, b) => b.length - a.length))
        if (value)
          text = ` ${text} `.replace(
            new RegExp(
              `(?<![A-Za-z0-9])${value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![A-Za-z0-9])`,
              'g',
            ),
            ' ',
          );
      expect(
        text
          .split(/[^A-Za-z0-9-]+/)
          .filter((word) => word && !/^\d$/.test(word) && !fixed.has(word)),
        renderExplainReport(report, 'text'),
      ).toEqual([]);
    }
  });

  it('links to files that exist, and names every task description', async () => {
    write({
      ...record('spec-acme-api-0003', { title: 'A [link](x) | `code` <b>' }),
    });
    await indexDocs();
    for (const report of await reports()) {
      const markdown = renderExplainReport(report, 'md');
      const links = [...markdown.matchAll(/(?<!\\)\]\(([^)]+)\)/g)];
      if (!('project' in report) || report.project.docs?.entries.length)
        expect(links.length > 0).toBe(report.status === 'ok');
      for (const [, path] of links)
        expect(existsSync(join(root, decodeURIComponent(path))), path).toBe(
          true,
        );
    }
    const markdown = renderExplainReport(await explain('acme-api'), 'md');
    expect(markdown).toContain('- `build`: Builds the API');
    expect(markdown).toContain('A \\[link\\](x) \\| \\`code\\` \\<b\\>');
    expect(markdown).toMatch(/^# acme-api\n/);
  });

  it('keeps names with control characters on one plain line', async () => {
    write({ 'package.json': { name: 'a\u001b[31mb\nc' } });
    expect(renderExplainReport(await explain(), 'text').split('\n')[0]).toMatch(
      /^a \[31mb c · /,
    );
  });
});

/** Forty projects, as in the spec, in this many scopes. */
function forty(scopes: number): ProjectGraph {
  const kinds = ['app', 'feature', 'ui', 'data', 'util'];
  return graphOf(
    Object.fromEntries(
      Array.from({ length: 40 }, (_, index) => {
        const type = kinds[index % kinds.length];
        const scope = `scope${index % scopes}`;
        return [
          `${scope}-${type}-library-${index}`,
          {
            root: `packages/p${index}`,
            type: type === 'app' ? ('app' as const) : ('lib' as const),
            tags: `type:${type} scope:${scope}`,
            targets: { dev: {} },
          },
        ];
      }),
    ),
  );
}

describe('the workspace', () => {
  beforeEach(acme);

  it('groups projects, counts documents and says where to start', async () => {
    write(record('decision-acme-api-0000', { status: 'proposed' }));
    await indexDocs();
    expect(renderExplainReport(await explain(), 'text')).toMatchInlineSnapshot(`
      "acme · 6 projects in 2 scopes · 1 E2E project

      acme          app: acme-api, acme-web
                    feature: acme-nest-billing
                    data: acme-prisma-primary
      shared        util: shared-util
      no scope tag  app: acme-admin
      Platforms     node, web
      Services      postgres, redis (Springbar), for the whole repository
      Docs          4 accepted specs, 1 in-progress plan, 1 open decision, in
                      docs/INDEX.md
      Health        No health report yet; run megamono health.
      Start with    megamono doctor
                    pnpm exec nx run acme-web:dev
                    megamono explain <project>"
    `);
  });

  it('counts only scopes that have a name, as AGENTS.md does', async () => {
    const said = async (...tags: readonly string[]) =>
      renderExplainReport(
        await explain(
          undefined,
          graphOf(
            Object.fromEntries(
              tags.map((tag, index) => [
                `p${index}`,
                { root: `packages/p${index}`, tags: tag },
              ]),
            ),
          ),
        ),
        'text',
      ).split('\n');
    expect((await said('type:ui', 'type:ui'))[0]).toBe('acme · 2 projects');
    expect((await said('type:ui', 'scope:a'))[0]).toBe(
      'acme · 2 projects in 1 scope',
    );
    // A project with two scopes is in both, and counts once.
    const both = await said('type:ui type:util scope:a scope:b', 'scope:a');
    expect(both[0]).toBe('acme · 2 projects in 2 scopes');
    expect(both.slice(2, 7)).toEqual([
      'a             ui: p0',
      '              util: p0',
      '              no type tag: p1',
      'b             ui: p0',
      '              util: p0',
    ]);
  });

  it.each([1, 2, 4, 20, 40])(
    'fits 40 projects in %i scopes in 40 lines of 80 columns',
    async (scopes) => {
      const graph = forty(scopes);
      saveHealth({ findings: [finding] });
      const text = renderExplainReport(await explain(undefined, graph), 'text');
      const lines = text.split('\n');
      expect(lines.length).toBeLessThanOrEqual(MAX_OVERVIEW_LINES);
      for (const line of lines) expect(line.length).toBeLessThanOrEqual(80);
      const named = Object.keys(graph.nodes).filter((name) =>
        text.replace(/run \S+/g, '').includes(name),
      );
      // Every name when they fit, and otherwise as many scopes as do.
      if (scopes < 40) expect(named).toHaveLength(40);
      else
        expect(text).toContain('More scopes   30, listed by megamono explain');
      const { workspace } = (await explain(undefined, graph)) as Extract<
        ExplainReport,
        { workspace: unknown }
      >;
      expect(
        workspace.scopes.flatMap(({ types }) =>
          types.flatMap(({ projects }) => projects),
        ),
      ).toHaveLength(40);
    },
  );
});

it('counts the projects in each scope when their names take too many lines', async () => {
  await acme();
  const long = 'with-quite-a-long-name-for-a-library';
  const graph = graphOf(
    Object.fromEntries(
      Array.from({ length: 80 }, (_, index) => [
        `scope${index % 4}-${long}-${index}`,
        { root: `packages/p${index}`, tags: `type:ui scope:scope${index % 4}` },
      ]),
    ),
  );
  const text = renderExplainReport(await explain(undefined, graph), 'text');
  expect(text).toMatch(/^scope0 {8}20 ui$/m);
  expect(text.split('\n').length).toBeLessThanOrEqual(MAX_OVERVIEW_LINES);
});

it('says first that the graph may be incomplete, and why', async () => {
  await acme();
  const warnings = [1, 2, 3, 4].map(
    (index) => `@megamono/nx-cargo: cargo metadata failed for ${index}`,
  );
  for (const project of [undefined, 'acme-api']) {
    const report = await explain(project, { ...graphOf(PROJECTS), warnings });
    expect(report).toMatchObject({ status: 'ok', graphWarnings: warnings });
    const text = renderExplainReport(report, 'text');
    expect(text).toMatch(/\n\nIncomplete {4}Nx couldn't read everything/);
    // Doctor only knows about tools, and the reason can be a broken file.
    expect(text.replace(/\s+/g, ' ')).toContain(
      'The reason is below. If a tool is missing, megamono doctor says how to install it. @megamono/nx-cargo: ',
    );
    expect(text).toContain('cargo metadata failed for 3');
    expect(text).toContain('and 1 more in --json');
    expect(renderExplainReport(report, 'md')).toContain('## Incomplete\n');
  }
});

describe('when there is no answer', () => {
  beforeEach(acme);

  it.each([
    ['api', 'Did you mean acme-api or acme-api-e2e?'],
    ['zzz', 'To list them all, run: pnpm exec nx show projects'],
  ])('exits 2 for the unknown project %s', async (name, message) => {
    const report = await explain(name);
    expect(explainExitCode(report)).toBe(2);
    expect(renderExplainReport(report, 'text')).toContain(message);
  });

  it('says that a project may be one that Nx left out, and why', async () => {
    const warnings = [1, 2, 3, 4].map(
      (index) => `@megamono/nx-cargo: cargo metadata failed for ${index}`,
    );
    const report = await explain('sync', { ...graphOf(PROJECTS), warnings });
    expect(explainExitCode(report)).toBe(2);
    expect(report).toMatchObject({
      status: 'failed',
      graphWarnings: warnings,
      error: { code: 'invalid-options' },
    });
    const text = [
      "Nx found no project named sync, but it couldn't read everything, so sync may be one that it left out. To list the ones it found, run: pnpm exec nx show projects",
      ...warnings.slice(0, 3).map((warning) => `- ${warning}`),
      '- and 1 more in --json',
    ].join('\n');
    expect(renderExplainReport(report, 'text')).toBe(text);
    expect(renderExplainReport(report, 'md')).toBe(text);
    // A whole graph is certain.
    expect(await explain('sync')).toMatchObject({
      graphWarnings: [],
      error: {
        message: expect.stringMatching(/^There's no project named sync\./),
      },
    });
  });

  it('gives no partial answer when Nx cannot make the graph', async () => {
    const report = await runExplain({ root, loadGraph: async () => undefined });
    expect(explainExitCode(report)).toBe(1);
    expect(report).toEqual({
      schemaVersion: 1,
      type: 'megamono.explain',
      status: 'failed',
      error: {
        code: 'failed',
        message: expect.stringContaining('pnpm exec nx show projects'),
      },
    });
  });

  it.each([
    [undefined, 'There is no megamono.json'],
    ['{', "Explain can't use megamono.json. Invalid JSON"],
    // Only where it goes wrong, because the file can hold anything.
    [`{\n  "url": ${SECRET}\n}`, 'megamono.json at line 2, column 10.'],
    ['{"version": 9}', "Explain can't use megamono.json. "],
  ])('exits 3 when megamono.json is %s', async (content, message) => {
    rmSync(join(root, 'megamono.json'));
    if (content) write({ 'megamono.json': content });
    const report = await explain();
    expect(explainExitCode(report)).toBe(3);
    const text = renderExplainReport(report, 'text');
    expect(text).toContain(message);
    expect(text).not.toContain(SECRET.slice(0, 6));
  });
});

it('writes nothing', async () => {
  await acme();
  const state = () =>
    readdirSync(root, { recursive: true, encoding: 'utf8' })
      .sort()
      .map((path) => `${path} ${statSync(join(root, path)).mtimeMs}`);
  const before = state();
  await explain();
  await explain('acme-api');
  expect(state()).toEqual(before);
});
