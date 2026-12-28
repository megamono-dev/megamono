import type { ProjectGraph } from '@nx/devkit';
import { existsSync, readFileSync, statSync } from 'node:fs';
import {
  basename,
  isAbsolute,
  join,
  posix,
  relative,
  resolve,
  sep,
} from 'node:path';
import { z } from 'zod';
import {
  isE2eProject,
  isMegamonoProject,
  mappedProjects,
  readAgentsContext,
  workspaceFilesOnDisk,
} from './agents/context';
import {
  compareScopes,
  compareTypes,
  productName,
  projectPortName,
  projectType,
  tagValues,
} from './agents/map';
import {
  AGENTS_PATH,
  compareText,
  type AgentProject,
  type AgentsContext,
} from './agents/types';
import { readMegamonoConfig, type MegamonoConfig } from './config';
import {
  isDocsIndexStale,
  renderDocsIndexes,
  validateRepositoryDocs,
  type RepositoryDocument,
} from './docs';
import { loadProjectGraph, type LoadedGraph } from './doctor-graph';
import {
  explainReport,
  type ExplainDocs,
  type ExplainDocument,
  type ExplainHealth,
  type ExplainNeighbor,
  type ExplainProject,
  type ExplainReport,
  type ExplainServices,
  type ExplainTask,
  type ExplainWorkspace,
} from './explain-report';
import {
  certainLastChanges,
  documentedProjects,
  healthUsesDocs,
} from './health';
import { cacheLocation } from './nx-cache/location';
import { packageManagerAdapter } from './package-manager';
import { withoutHome } from './run-tool.js';
import { missingTagFamilies } from './structural-check';
import { HEALTH_GUIDES } from './tidy-engine/decisions';

export interface ExplainOptions {
  readonly root: string;
  /** Leave it out for the whole workspace. */
  readonly project?: string;
  /** The environment before explain's own changes to it. */
  readonly env?: NodeJS.ProcessEnv;
  readonly now?: Date;
  readonly loadGraph?: (root: string) => Promise<LoadedGraph | undefined>;
}

/** What an app is built with, by a package that the graph links it to. */
const FRAMEWORKS: Readonly<Record<string, string>> = {
  '@nestjs/core': 'Nest',
  expo: 'Expo',
  next: 'Next.js',
};
/** Where health saves its report. */
const HEALTH_PATH = '.megamono/health.json';
const DAY = 86_400_000;
const daysBetween = (then: Date, now: Date): number =>
  Math.max(0, Math.floor((now.getTime() - then.getTime()) / DAY));

/** Only what explain reads, so that other fields can change. */
const savedHealthSchema = z.object({
  coverage: z.record(z.string(), z.object({ status: z.string() })).default({}),
  findings: z.array(
    z.object({
      check: z.string(),
      fingerprint: z.string(),
      projects: z.array(z.string()).optional(),
      state: z.string(),
      summary: z.string(),
      fixable: z.string().optional(),
    }),
  ),
  tidy: z
    .object({
      needsYou: z.array(
        z.object({
          check: z.string().optional(),
          fingerprint: z.string().optional(),
          skill: z.string().optional(),
          command: z.string().optional(),
        }),
      ),
    })
    .optional(),
});
type SavedHealth = z.infer<typeof savedHealthSchema>;

const healthLabel = (check: string): string =>
  (Object.hasOwn(HEALTH_GUIDES, check)
    ? HEALTH_GUIDES[check as keyof typeof HEALTH_GUIDES].label
    : undefined) ?? check;

/** The last report that health saved. Explain never runs health itself. */
function readSavedHealth(
  root: string,
  now: Date,
): { readonly state: ExplainHealth; readonly report?: SavedHealth } {
  const empty = { path: HEALTH_PATH, incompleteChecks: [] };
  const file = join(root, HEALTH_PATH);
  if (!existsSync(file)) return { state: { ...empty, status: 'missing' } };
  try {
    const report = savedHealthSchema.parse(
      JSON.parse(readFileSync(file, 'utf8')),
    );
    const saved = statSync(file).mtime;
    return {
      report,
      state: {
        path: HEALTH_PATH,
        status: 'saved',
        savedAt: saved.toISOString(),
        ageDays: daysBetween(saved, now),
        incompleteChecks: Object.entries(report.coverage)
          .filter(([, { status }]) => status !== 'completed')
          .map(([check]) => healthLabel(check))
          .sort(compareText),
      },
    };
  } catch {
    return { state: { ...empty, status: 'unreadable' } };
  }
}

function projectHealth(
  root: string,
  project: string,
  now: Date,
): ExplainProject['health'] {
  const { state, report } = readSavedHealth(root, now);
  if (!report) return { ...state, findings: [] };
  // Without this, "no findings" could be wrong.
  if (report.findings.some(({ projects }) => projects === undefined))
    return { ...state, status: 'no-projects', findings: [] };
  return {
    ...state,
    findings: report.findings
      .filter(({ projects }) => projects?.includes(project))
      .map(({ check, fingerprint, state: found, summary, fixable }) => {
        const advice = report.tidy?.needsYou.find(
          (item) => item.check === check && item.fingerprint === fingerprint,
        );
        const next = fixable
          ? 'megamono tidy'
          : (advice?.skill ?? advice?.command);
        return {
          check,
          label: healthLabel(check),
          state: found,
          summary,
          ...(next ? { next } : {}),
        };
      }),
  };
}

function workspaceHealth(root: string, now: Date): ExplainWorkspace['health'] {
  const { state, report } = readSavedHealth(root, now);
  const counts = new Map<string, number>();
  for (const { check } of report?.findings ?? [])
    counts.set(check, (counts.get(check) ?? 0) + 1);
  return {
    ...state,
    findingCount: report?.findings.length ?? 0,
    checks: [...counts]
      .sort(([left], [right]) => compareText(left, right))
      .map(([check, findingCount]) => ({
        check,
        label: healthLabel(check),
        findingCount,
      })),
  };
}

/** The documents that INDEX.md lists, read from the files it's made from. */
async function indexedDocuments(
  root: string,
  config: MegamonoConfig,
): Promise<
  | { readonly state: ExplainDocs; readonly documents: RepositoryDocument[] }
  | undefined
> {
  if (!healthUsesDocs(config)) return undefined;
  const { documents, diagnostics } = await validateRepositoryDocs(root, config);
  const index = posix.join(config.docs.root, 'INDEX.md');
  const read = new Set(documents.map(({ relativePath }) => relativePath));
  const file = join(root, index);
  const rendered = (await renderDocsIndexes(root, config, documents)).find(
    ({ path }) => path === resolve(file),
  );
  return {
    documents: documents
      .filter(({ archived, data }) => !archived && data.type !== 'report')
      .sort((left, right) => compareText(left.data.id, right.data.id)),
    state: {
      index,
      indexStatus: !existsSync(file)
        ? 'missing'
        : isDocsIndexStale(
              readFileSync(file, 'utf8'),
              rendered?.content ?? '',
              documents,
            )
          ? 'stale'
          : 'current',
      unreadable: [
        ...new Set(
          diagnostics.flatMap(({ code, path }) =>
            ['docs-front-matter', 'docs-placement'].includes(code) &&
            path &&
            !read.has(path)
              ? [posix.join(config.docs.root, path)]
              : [],
          ),
        ),
      ].sort(compareText),
    },
  };
}

/** The documents as the report has them, with when a plan in progress changed. */
async function explainDocuments(
  root: string,
  documents: readonly RepositoryDocument[],
  docsRoot: string,
  now: Date,
): Promise<readonly ExplainDocument[]> {
  const changed = await certainLastChanges(
    root,
    documents.filter(({ data }) => isInProgressPlan(data)),
  );
  return documents.map((document) =>
    explainDocument(document, docsRoot, changed[document.data.id], now),
  );
}

function explainDocument(
  { data, content, relativePath }: RepositoryDocument,
  docsRoot: string,
  changedAt: string | undefined,
  now: Date,
): ExplainDocument {
  return {
    id: data.id,
    type: data.type,
    status: data.status,
    title: /^#[ \t]+(.+?)[ \t]*$/m.exec(content)?.[1] ?? data.summary,
    date: data.date,
    ...(changedAt
      ? {
          lastChangedAt: new Date(changedAt).toISOString(),
          ageDays: daysBetween(new Date(changedAt), now),
        }
      : {}),
    path: posix.join(docsRoot, relativePath),
  };
}

const isAcceptedSpec = ({ type, status }: ExplainDocument) =>
  type === 'spec' && status === 'accepted';
const isInProgressPlan = ({
  type,
  status,
}: Pick<ExplainDocument, 'type' | 'status'>) =>
  type === 'plan' && status === 'in-progress';
const isOpenDecision = ({ type, status }: ExplainDocument) =>
  type === 'decision' && status === 'proposed';

/** What to read first comes first. */
function documentRank(document: ExplainDocument): number {
  const rank = [isAcceptedSpec, isInProgressPlan, isOpenDecision].findIndex(
    (matches) => matches(document),
  );
  return rank < 0 ? 3 : rank;
}

/** Nx's tasks for a project, then the E2E tasks that another project holds. */
function projectTasks(
  graph: ProjectGraph,
  project: string,
  e2eProjects: readonly string[],
): readonly ExplainTask[] {
  const targets = graph.nodes[project].data.targets ?? {};
  return [
    ...Object.entries(targets)
      .sort(([left], [right]) => compareText(left, right))
      .map(([name, { continuous, metadata }]) => {
        // Nx splits a task by file, such as e2e-ci--src/login.spec.ts.
        const group = name.split('--')[0];
        return {
          name,
          ...(metadata?.description
            ? { description: metadata.description }
            : {}),
          continuous: continuous === true,
          ...(group !== name && Object.hasOwn(targets, group)
            ? { partOf: group }
            : {}),
        };
      }),
    ...e2eProjects.flatMap((other) => {
      const target = graph.nodes[other].data.targets?.['e2e'];
      return target
        ? [
            {
              name: 'e2e',
              ...(target.metadata?.description
                ? { description: target.metadata.description }
                : {}),
              continuous: target.continuous === true,
              inProject: other,
            },
          ]
        : [];
    }),
  ];
}

function frameworks(graph: ProjectGraph, project: AgentProject): string[] {
  if (projectType(project) !== 'app') return [];
  const packages = new Set(
    (graph.dependencies[project.name] ?? []).flatMap(
      // The graph adds a version when the repository has more than one.
      ({ target }) => /^npm:(@?[^@]+)/.exec(target)?.[1] ?? [],
    ),
  );
  return Object.keys(FRAMEWORKS)
    .filter((name) => packages.has(name))
    .map((name) => FRAMEWORKS[name]);
}

function repositoryServices({ services }: AgentsContext): ExplainServices {
  return {
    appliesTo: 'repository',
    runner: productName(services.runner),
    names: services.names,
  };
}

async function explainProject(
  root: string,
  project: AgentProject,
  context: AgentsContext,
  config: MegamonoConfig,
  graph: ProjectGraph,
  now: Date,
): Promise<ExplainProject> {
  const edges = (from: string, to: string) =>
    [
      ...new Set(
        (graph.dependencies[from] ?? []).flatMap(({ target, type }) =>
          target === to ? [type as string] : [],
        ),
      ),
    ].sort(compareText);
  const neighbor = (
    other: AgentProject,
    found: readonly string[],
  ): ExplainNeighbor => ({
    name: other.name,
    root: other.root,
    typeTags: tagValues(other, 'type'),
    edges: found,
  });
  const others = context.projects
    .filter(({ name }) => name !== project.name)
    .sort((left, right) => compareText(left.name, right.name));

  const corpus = await indexedDocuments(root, config);
  const declaredBy = (from: string) =>
    (corpus?.documents ?? []).flatMap(({ data }) =>
      data.type === 'spec' &&
      data.status === 'accepted' &&
      data.architecture?.allowed_dependencies.some(
        (edge) => edge.from === from && edge.to === project.name,
      )
        ? [data.id]
        : [],
    );
  const usedBy = others.flatMap((other) => {
    const found = edges(other.name, project.name);
    const declaredIn = declaredBy(other.name);
    return found.length + declaredIn.length > 0
      ? [{ ...neighbor(other, found), declaredIn, e2e: isE2eProject(other) }]
      : [];
  });

  const port = projectPortName(context.ports, project);
  const notes = posix.join(project.root, AGENTS_PATH);
  return {
    name: project.name,
    root: project.root,
    typeTags: tagValues(project, 'type'),
    platformTags: tagValues(project, 'platform'),
    scopeTags: tagValues(project, 'scope'),
    visibilityTags: tagValues(project, 'visibility'),
    missingTags: missingTagFamilies(graph, project.name),
    frameworks: frameworks(graph, project),
    port: port === undefined ? null : context.ports[port],
    dependsOn: others.flatMap((other) => {
      const found = edges(project.name, other.name);
      return found.length > 0 ? [neighbor(other, found)] : [];
    }),
    usedBy,
    tasks: projectTasks(
      graph,
      project.name,
      usedBy.flatMap(({ name, e2e, edges: found }) =>
        e2e && found.length > 0 ? [name] : [],
      ),
    ),
    services: repositoryServices(context),
    docs: corpus
      ? {
          ...corpus.state,
          entries: [
            ...(await explainDocuments(
              root,
              corpus.documents.filter((document) =>
                documentedProjects(document, config).includes(project.name),
              ),
              config.docs.root,
              now,
            )),
          ].sort(
            (left, right) =>
              documentRank(left) - documentRank(right) ||
              compareText(left.id, right.id),
          ),
        }
      : null,
    health: projectHealth(root, project.name, now),
    notes: existsSync(join(root, notes)) ? notes : null,
    nxCommand: `${context.nx} show project ${project.name}`,
  };
}

function workspaceName(root: string): string {
  const { name } = JSON.parse(
    readFileSync(join(root, 'package.json'), 'utf8'),
  ) as { name?: unknown };
  return typeof name === 'string' && name ? name : basename(root);
}

/** Where Nx keeps task results, or null when Nx can't say. */
function taskCache(
  root: string,
  env: NodeJS.ProcessEnv | undefined,
): ExplainWorkspace['cache'] {
  try {
    const { cache, shared } = cacheLocation(root, env ? { env } : {});
    const inside = relative(root, cache);
    return {
      path:
        shared || inside.startsWith('..') || isAbsolute(inside)
          ? withoutHome(cache)
          : inside.split(sep).join('/'),
      shared,
    };
  } catch {
    return null;
  }
}

async function explainWorkspace(
  root: string,
  context: AgentsContext,
  config: MegamonoConfig,
  now: Date,
): Promise<ExplainWorkspace> {
  const projects = mappedProjects(context);
  // One with two scopes is in both, and one with none is under an empty name.
  const valuesOf = (project: AgentProject, family: string) => {
    const values = tagValues(project, family);
    return values.length > 0 ? values : [''];
  };
  const scopes = [
    ...new Set(projects.flatMap((project) => valuesOf(project, 'scope'))),
  ].sort(compareScopes);
  const corpus = await indexedDocuments(root, config);
  const documents = await explainDocuments(
    root,
    corpus?.documents ?? [],
    config.docs.root,
    now,
  );
  return {
    name: workspaceName(root),
    projectCount: projects.length,
    e2eProjects: context.projects
      .filter(
        (project) =>
          isE2eProject(project) &&
          !isMegamonoProject(project, context.docsRoot),
      )
      .map(({ name }) => name)
      .sort(compareText),
    scopes: scopes.map((scope) => {
      const members = projects.filter((project) =>
        valuesOf(project, 'scope').includes(scope),
      );
      return {
        scope,
        types: [
          ...new Set(members.flatMap((member) => valuesOf(member, 'type'))),
        ]
          .sort(compareTypes)
          .map((type) => ({
            type,
            projects: members
              .filter((member) => valuesOf(member, 'type').includes(type))
              .map(({ name }) => name)
              .sort(compareText),
          })),
      };
    }),
    platforms: config.platforms,
    services: repositoryServices(context),
    docs: corpus
      ? {
          ...corpus.state,
          acceptedSpecs: documents.filter(isAcceptedSpec),
          inProgressPlans: documents.filter(isInProgressPlan),
          openDecisions: documents.filter(isOpenDecision),
        }
      : null,
    health: workspaceHealth(root, now),
    startWith: {
      doctor: 'megamono doctor',
      dev: projects
        .filter(({ targets }) => targets.includes('dev'))
        .map(({ name }) => `${context.nx} run ${name}:dev`)
        .sort(compareText),
      explain: 'megamono explain <project>',
    },
  };
}

const failure = (
  code: 'invalid-options' | 'preflight' | 'failed',
  message: string,
  graphWarnings?: readonly string[],
): ExplainReport =>
  explainReport({
    status: 'failed',
    ...(graphWarnings ? { graphWarnings } : {}),
    error: { code, message },
  });

/** What a project or the workspace is, from sources it already has. It only reads. */
export async function runExplain(
  options: ExplainOptions,
): Promise<ExplainReport> {
  const { root, project, now = new Date() } = options;
  if (!existsSync(join(root, 'megamono.json')))
    return failure(
      'preflight',
      'There is no megamono.json here, which explain needs. megamono adopt shows what Megamono would add, and changes nothing.',
    );
  let config: MegamonoConfig;
  try {
    config = await readMegamonoConfig(root);
  } catch (error) {
    return failure(
      'preflight',
      `Explain can't use megamono.json. ${(error as Error).message}`,
    );
  }
  const { agentNx } = packageManagerAdapter(config.conventions.packageManager);
  const graph = await (options.loadGraph ?? loadProjectGraph)(root);
  // Part of a graph would give wrong answers, so there's no answer at all.
  if (!graph)
    return failure(
      'failed',
      `Nx couldn't make the project graph, and explain needs it. To see why, run: ${agentNx} show projects`,
    );
  const graphWarnings = graph.warnings ?? [];
  const context = readAgentsContext(
    workspaceFilesOnDisk(root),
    new Map(
      Object.entries(graph.nodes).map(([name, { data }]) => [name, data]),
    ),
  );
  if (project === undefined)
    return explainReport({
      status: 'ok',
      graphWarnings,
      workspace: {
        ...(await explainWorkspace(root, context, config, now)),
        cache: taskCache(root, options.env),
      },
    });
  const found = context.projects.find(({ name }) => name === project);
  if (!found) {
    const close = context.projects
      .map(({ name }) => name)
      .filter((name) => name.includes(project) || project.includes(name))
      .sort(compareText)
      .slice(0, 3);
    const unknown =
      graphWarnings.length === 0
        ? `There's no project named ${project}.`
        : `Nx found no project named ${project}, but it couldn't read everything, so ${project} may be one that it left out.`;
    return failure(
      'invalid-options',
      `${unknown}${close.length > 0 ? ` Did you mean ${close.join(' or ')}?` : ''} To list ${graphWarnings.length === 0 ? 'them all' : 'the ones it found'}, run: ${agentNx} show projects`,
      graphWarnings,
    );
  }
  return explainReport({
    status: 'ok',
    graphWarnings,
    project: await explainProject(root, found, context, config, graph, now),
  });
}
