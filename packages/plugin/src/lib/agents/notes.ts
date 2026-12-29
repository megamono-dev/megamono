import { createHash } from 'node:crypto';
import { posix } from 'node:path';
import type { ProjectNotesFile } from '../project-notes';
import { isSafeArtifactPath, type SectionMarkers } from '../managed-artifacts';
import { mappedProjects } from './context';
import { hasTarget, projectType, tagValues, useWhen } from './map';
import { code, escapeText } from './text';
import {
  AGENTS_PATH,
  agentsCommand,
  compareText,
  sectionBody,
  type AgentProject,
  type AgentsContext,
} from './types';

export const NOTE_ID_PREFIX = 'agents.project.';
export const NOTE_POINTER_ID_PREFIX = 'agents.project-pointer.';
/** Claude Code reads CLAUDE.md, so this sends it to the note. */
export const POINTER_CONTENT = '@AGENTS.md\n';
/** One section in each file, so its markers don't need the project's name. */
export const NOTE_MARKERS: SectionMarkers = {
  startDelimiter: '<!-- megamono project start -->',
  endDelimiter: '<!-- megamono project end -->',
};

/** The platforms whose tools work differently from a JavaScript project's. */
const NOTE_PLATFORMS: Readonly<Record<string, readonly [string, string]>> = {
  apple: ['Apple app', 'Apple library'],
  rust: ['Rust app', 'Rust library'],
  worker: ['Worker', 'Worker library'],
  extension: ['Browser extension', 'Browser extension library'],
  mobile: ['Mobile app', 'Mobile library'],
  php: ['PHP app', 'PHP library'],
};

/** A project that gets a note, and where it goes. */
export interface NotedProject {
  readonly project: AgentProject;
  readonly slug: string;
  /** The project's folder, without `./` or a slash at the end. */
  readonly root: string;
}

/**
 * The last part of a note's artifact ID, for each project name. Spec 0020 has
 * the first two steps. An ID can hold less than an Nx name can, so any other
 * character turns into `-`. Names that then look the same get a hash.
 */
export function noteSlugs(
  names: readonly string[],
): ReadonlyMap<string, string> {
  const plain = new Map(
    names.map((name) => [
      name,
      name
        .toLowerCase()
        .replaceAll('@', '')
        .replaceAll('/', '-')
        .replace(/[^a-z0-9.-]+/g, '-')
        .split('.')
        .filter(Boolean)
        .join('.') || 'project',
    ]),
  );
  const uses = new Map<string, number>();
  for (const slug of plain.values()) uses.set(slug, (uses.get(slug) ?? 0) + 1);
  return new Map(
    [...plain].map(([name, slug]) => [
      name,
      uses.get(slug) === 1
        ? slug
        : `${slug}-${createHash('sha256').update(name).digest('hex').slice(0, 8)}`,
    ]),
  );
}

function wantsNote(context: AgentsContext, project: AgentProject): boolean {
  if (context.projectNotes === 'none') return false;
  // Laravel's setup only fills an empty folder, and its own files include an
  // AGENTS.md. The note follows once the app is there.
  if (project.awaitsSetup) return false;
  return (
    context.projectNotes === 'all' ||
    project.notes !== undefined ||
    tagValues(project, 'platform').some((platform) =>
      Object.hasOwn(NOTE_PLATFORMS, platform),
    )
  );
}

/**
 * Every project that should have a note. A project at the root of the
 * repository has none: its AGENTS.md is the one with the rules and the map.
 */
export function notedProjects(context: AgentsContext): readonly NotedProject[] {
  const slugs = noteSlugs(context.projects.map(({ name }) => name));
  return mappedProjects(context)
    .filter((project) => wantsNote(context, project))
    .map((project) => ({
      project,
      slug: slugs.get(project.name) ?? '',
      root: noteFolder(project.root),
    }))
    .filter(({ root }) => isSafeArtifactPath(`${root}/${AGENTS_PATH}`))
    .filter(({ root }) => root !== '.' && !root.startsWith('.playstack'))
    .sort((left, right) => compareText(left.root, right.root));
}

export function noteFolder(root: string): string {
  return posix.normalize(root).replace(/\/+$/, '') || '.';
}

/** One line on what the project is. */
function whatItIs(project: AgentProject): string {
  if (project.notes)
    return `${escapeText(project.notes.what)} discovered from ${code(project.notes.from)}.`;
  const app = projectType(project) === 'app';
  const platforms = tagValues(project, 'platform');
  const known = platforms
    .map((platform) =>
      Object.hasOwn(NOTE_PLATFORMS, platform)
        ? NOTE_PLATFORMS[platform]
        : undefined,
    )
    .find((names) => names !== undefined);
  if (known) return `${known[app ? 0 : 1]}.`;
  const tags =
    platforms.length > 0 ? ` for ${platforms.map(code).join(', ')}` : '';
  return `${app ? 'App' : 'Library'}${tags}.`;
}

/** A project and target for `nx run`, quoted when a shell would split it. */
function runArgument(name: string): string {
  const argument = `${name}:<target>`;
  return /^[\w@/.-]+$/.test(name)
    ? argument
    : `'${argument.replaceAll("'", "'\\''")}'`;
}

/** Without the one target per file that some test plugins also add. */
function listedTargets(project: AgentProject): string[] {
  return project.targets
    .filter((target) => {
      const parent = target.split('--')[0];
      return parent === target || !project.targets.includes(parent);
    })
    .sort(compareText);
}

function renderTargets(
  { nx }: AgentsContext,
  project: AgentProject,
): string | undefined {
  const targets = listedTargets(project);
  if (targets.length === 0) return undefined;
  const run = code(`${nx} run ${runArgument(project.name)}`);
  const tools = [...new Set(project.notes?.tools ?? [])];
  return [
    `### Run it through Nx`,
    tools.length > 0
      ? `Use these targets instead of running ${tools.map(code).join(' or ')} yourself: ${run}.`
      : `Use these targets instead of running the tool behind them yourself: ${run}.`,
    targets
      .map((target) => {
        const description = useWhen(project.descriptions?.[target] ?? '');
        return `- ${code(target)}${description ? `: ${escapeText(description)}` : ''}`;
      })
      .join('\n'),
  ].join('\n\n');
}

/** Two plugins that find one project can list the same file. */
function renderFiles(
  title: string,
  files: readonly ProjectNotesFile[] = [],
): string | undefined {
  if (files.length === 0) return undefined;
  const lines = files.map(
    ({ path, why }) => `- ${code(path)}: ${escapeText(why)}`,
  );
  return `### ${title}\n\n${[...new Set(lines)].join('\n')}`;
}

/** The body of a project's section. */
export function renderNote(
  context: AgentsContext,
  { project }: NotedProject,
): string {
  const { nx, specs, docsRoot } = context;
  const accepted = specs?.get(project.name) ?? [];
  const generated = renderFiles("Don't hand-edit", project.notes?.generated);
  const graph = renderFiles(
    'What changes the project graph',
    project.notes?.graph,
  );
  const paths = generated || graph ? ' Paths below start in this folder.' : '';
  const parts = [
    `## Notes for ${code(project.name)}`,
    whatItIs(project),
    `Generated by Megamono. The rules and the repository map are in the \`AGENTS.md\` at the root.${paths} After changing the project by hand, run \`${agentsCommand(nx, hasTarget(context, 'megamono', 'agents'))}\`. Text outside this section is yours.`,
    renderTargets(context, project),
    generated,
    graph && hasTarget(context, 'megamono', 'check')
      ? `${graph}\n\nAfter changing one of these, run \`${nx} run megamono:check\`.`
      : graph,
    accepted.length > 0
      ? `### Specs\n\nAccepted: ${accepted.map(code).join(', ')}. ${code(`${docsRoot}/INDEX.md`)} at the root says where they are.`
      : undefined,
  ];
  return sectionBody(parts.filter((part) => part !== undefined).join('\n\n'));
}
