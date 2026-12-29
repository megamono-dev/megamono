import type { ProjectGraph } from '@nx/devkit';
import { megamonoConfigSchema, type MegamonoConfig } from '../config';
import {
  extractManagedSection,
  hashManagedText,
  readArtifactRegistryFromDisk,
  type ManagedArtifactEntry,
  type ManagedArtifactRegistry,
  hasMarkers,
  ejectCommand,
  lostMarkersMessage,
  ARTIFACT_REGISTRY_PATH,
} from '../managed-artifacts';
import { readPluginVersion } from '../managed-skills';
import { packageManagerAdapter } from '../package-manager';
import { isWorkspaceProjectRoot } from '../resolved-projects';
import { encodingProblem, isReadable } from '../readable-text';
import { outsideLinkProblem } from '../workspace-links';
import {
  readAgentsContext,
  workspaceFilesOnDisk,
  type AgentsProjectSource,
} from './context';
import {
  isNoteEntry,
  planNotes,
  withNoteEntries,
  type NoteFile,
  type NoteStatus,
  type NotesPlan,
} from './note-files';
import { NOTE_MARKERS } from './notes';
import {
  AGENTS_SECTIONS,
  applyAgentsSections,
  renderAgentsSections,
  type AgentsSection,
  type AgentsSectionId,
} from './sections';
import { AGENTS_PATH, agentsCommand, type WorkspaceFiles } from './types';

export type AgentsProjects = ReadonlyMap<string, AgentsProjectSource>;

/** The notes of every project, next to the sections of the root AGENTS.md. */
export const PROJECT_NOTES_PART = 'agents.project';
export type AgentsPart = AgentsSectionId | typeof PROJECT_NOTES_PART;
/** What shows the structure of the repository. The rules don't. */
export const STRUCTURE_PARTS: readonly AgentsPart[] = [
  'agents.map',
  PROJECT_NOTES_PART,
];

/**
 * - `current` and `stale`: nobody edited the section, and it matches what
 *   Megamono would write now, or doesn't.
 * - `edited`: its text changed, or its delimiters are gone or repeated.
 * - `missing`: the registry has the section, but there is no AGENTS.md.
 * - `ejected`: the section is the repository's.
 */
export type AgentsSectionState =
  'current' | 'stale' | 'edited' | 'missing' | 'ejected';

export interface AgentsSectionStatus {
  readonly id: AgentsSectionId;
  readonly state: AgentsSectionState;
}

/** What AGENTS.md and the registry hold now, and what they should hold. */
export interface AgentsFreshness {
  /** Only sections that are registered. A repository without any has none. */
  readonly sections: readonly AgentsSectionStatus[];
  readonly original: string | null;
  readonly source: string | null;
  /** The notes of each project, and the CLAUDE.md files that point to them. */
  readonly notes: readonly NoteStatus[];
  readonly noteFiles: readonly NoteFile[];
  readonly registry: ManagedArtifactRegistry;
  /**
   * Whether any file, or the registry, should change. `source` is still the same
   * as `original` when AGENTS.md isn't UTF-8.
   */
  readonly changed: boolean;
}

/** How findings and commands name each section. */
export const AGENTS_FINDINGS: Readonly<
  Record<
    AgentsPart,
    {
      readonly code:
        | 'agents-map-stale'
        | 'agents-instructions-outdated'
        | 'agents-notes-stale';
      readonly fingerprint: string;
      readonly label: string;
      readonly message: string;
    }
  >
> = {
  'agents.map': {
    code: 'agents-map-stale',
    fingerprint: 'agents-map:stale',
    label: 'the repository map',
    message: `The repository map in ${AGENTS_PATH} is out of date`,
  },
  'agents.instructions': {
    code: 'agents-instructions-outdated',
    fingerprint: 'agents-instructions:outdated',
    label: 'the Megamono rules',
    message: `The Megamono rules in ${AGENTS_PATH} are out of date`,
  },
  [PROJECT_NOTES_PART]: {
    code: 'agents-notes-stale',
    fingerprint: 'agents-notes:stale',
    label: 'the project notes',
    message: 'Project notes are out of date',
  },
};

/** What to do about a section that Megamono leaves alone. */
export function editedSectionMessage(
  id: AgentsSectionId,
  nx: string,
  original: string | null,
): string {
  const section = AGENTS_SECTIONS.find((candidate) => candidate.id === id);
  if (section && !hasMarkers(original, section))
    return lostMarkersMessage(
      { ...section, target: AGENTS_PATH, ejectable: true },
      nx,
    );
  return `Someone edited ${AGENTS_FINDINGS[id].label} in ${AGENTS_PATH} by hand, so Megamono leaves that section alone. To make it yours, run ${ejectCommand({ id, ejectable: true }, nx)}. To go back to Megamono's version, restore the section from Git.`;
}

/**
 * What to do about a note that Megamono leaves alone, or undefined when there's
 * nothing to say. A stale one has its own finding, unless something blocks it.
 */
export function noteProblem(
  { id, kind, path, state, problem }: NoteStatus,
  nx: string,
  read: (path: string) => string | null,
): string | undefined {
  const markers = { ...NOTE_MARKERS, id, target: path, ejectable: true };
  const what = kind === 'note' ? 'the project notes' : "Megamono's pointer";
  switch (state) {
    case 'stale':
    case 'blocked':
    case 'unlisted':
      if (state === 'unlisted' && !problem && kind === 'note')
        return `Nx doesn't list a project in ${path.slice(0, -AGENTS_PATH.length - 1)} now, so its notes stay as they are. If a tool is missing on this machine, install it. If the project is gone, you can take Megamono's section out of that file.`;
      return problem
        ? `${problem}, then run ${nx} run megamono:agents.`
        : undefined;
    case 'edited':
      return kind === 'note' && !hasMarkers(read(path), NOTE_MARKERS)
        ? lostMarkersMessage(markers, nx)
        : `Someone edited ${what} in ${path} by hand, so Megamono leaves ${kind === 'note' ? 'that section' : 'the file'} alone. To make it yours, run ${ejectCommand(markers, nx)}. To go back to Megamono's version, restore it from Git.`;
    case 'missing':
      return `There is no ${path} to hold ${what}. Restore the file from Git, or run ${agentsCommand(nx, false)} to write a new one.`;
    default:
      return undefined;
  }
}

export function agentsProjectsInGraph(graph: ProjectGraph): AgentsProjects {
  return new Map(
    Object.entries(graph.nodes)
      .filter(([, { data }]) => isWorkspaceProjectRoot(data.root))
      .map(([name, { data }]) => [name, data]),
  );
}

/** The state of a section, before comparing it with a render. */
function installedState(
  entry: ManagedArtifactEntry,
  original: string | null,
  { startDelimiter, endDelimiter }: (typeof AGENTS_SECTIONS)[number],
): Exclude<AgentsSectionState, 'current' | 'stale'> | 'unedited' {
  if (entry.state === 'ejected') return 'ejected';
  if (original === null) return 'missing';
  const body = extractManagedSection(original, startDelimiter, endDelimiter);
  return body !== undefined && hashManagedText(body) === entry.installedHash
    ? 'unedited'
    : 'edited';
}

/** Whether any part can be out of date, which is quick to tell. */
export function mayUpdateAgents(
  files: WorkspaceFiles,
  registry: ManagedArtifactRegistry,
  only?: readonly AgentsPart[],
): boolean {
  let original: string | null | undefined;
  return (
    AGENTS_SECTIONS.some((section) => {
      const entry = registry.artifacts.find(({ id }) => id === section.id);
      if (!entry || !(only?.includes(section.id) ?? true)) return false;
      original ??= files.read(AGENTS_PATH);
      return installedState(entry, original, section) === 'unedited';
    }) ||
    ((only?.includes(PROJECT_NOTES_PART) ?? true) &&
      mayHaveNotes(files, registry))
  );
}

/** Notes belong to the `agents` module, also after both sections are ejected. */
function writesNotes(registry: ManagedArtifactRegistry): boolean {
  return AGENTS_SECTIONS.some((section) =>
    registry.artifacts.some(({ id }) => id === section.id),
  );
}

function mayHaveNotes(
  files: WorkspaceFiles,
  registry: ManagedArtifactRegistry,
): boolean {
  if (!writesNotes(registry)) return false;
  if (registry.artifacts.some(isNoteEntry)) return true;
  try {
    const config = megamonoConfigSchema.parse(
      JSON.parse(files.read('megamono.json') ?? 'null'),
    );
    return config.agents?.projectNotes !== 'none';
  } catch {
    // Whatever reads the configuration next says what's wrong with it.
    return false;
  }
}

/**
 * Compare the registered sections, and the notes, with what Megamono would write
 * now. This is the one comparison behind the generators, `megamono:agents`, the
 * check, health and tidy. It writes nothing. Pass `prune: false` when the
 * projects may be incomplete, or when nothing may be deleted.
 */
export function agentsFreshness(
  files: WorkspaceFiles,
  registry: ManagedArtifactRegistry,
  projects: AgentsProjects,
  only?: readonly AgentsPart[],
  { prune = true }: { readonly prune?: boolean } = {},
): AgentsFreshness {
  const registered = AGENTS_SECTIONS.flatMap((section) => {
    const entry = registry.artifacts.find(({ id }) => id === section.id);
    return entry && (only?.includes(section.id) ?? true)
      ? [{ section, entry }]
      : [];
  });
  const original = registered.length > 0 ? files.read(AGENTS_PATH) : null;
  const installed = registered.map(({ section, entry }) => ({
    id: section.id,
    entry,
    state: installedState(entry, original, section),
  }));
  const withNotes =
    (only?.includes(PROJECT_NOTES_PART) ?? true) &&
    mayHaveNotes(files, registry);
  let notes: NotesPlan | undefined;
  let rendered: ReadonlyMap<AgentsSectionId, AgentsSection> = new Map();
  if (withNotes || installed.some(({ state }) => state === 'unedited')) {
    const context = readAgentsContext(files, projects);
    // The map links the notes, also when it's the only part to write.
    if (withNotes || (only?.includes('agents.map') ?? true))
      notes = planNotes(files, registry, context, { prune });
    rendered = new Map(
      renderAgentsSections({ ...context, notePaths: notes?.paths }).map(
        (section) => [section.id, section] as const,
      ),
    );
  }
  const sections = installed.map(({ id, entry, state }) => ({
    id,
    state:
      state !== 'unedited'
        ? state
        : hashManagedText(rendered.get(id)?.body ?? '') === entry.installedHash
          ? ('current' as const)
          : ('stale' as const),
  }));
  const stale = sections.flatMap(({ id, state }) => {
    const section = rendered.get(id);
    return state === 'stale' && section ? [section] : [];
  });
  const planned = withNotes ? notes : undefined;
  let source = original;
  let next = planned ? withNoteEntries(registry, planned) : registry;
  // Nobody can write text back that didn't decode, so the sections stay stale.
  if (original !== null && stale.length > 0 && isReadable(files, AGENTS_PATH)) {
    ({ source } = applyAgentsSections(original, stale, registry.artifacts));
    const hashes = new Map<string, string>(
      stale.map(({ id, body }) => [id, hashManagedText(body)]),
    );
    const sourceVersion = readPluginVersion();
    next = {
      ...next,
      artifacts: next.artifacts.map((artifact) => {
        const hash = hashes.get(artifact.id);
        return hash
          ? {
              ...artifact,
              sourceVersion,
              templateHash: hash,
              installedHash: hash,
            }
          : artifact;
      }),
    };
  }
  return {
    sections,
    original,
    source,
    notes: planned?.statuses ?? [],
    noteFiles: planned?.files ?? [],
    registry: next,
    changed: next !== registry || stale.length > 0,
  };
}

/** The note files that are out of date, and anything `megamono:agents` removes. */
export function staleNotes(
  notes: readonly NoteStatus[],
): readonly NoteStatus[] {
  return notes.filter(({ state }) => state === 'stale' || state === 'leftover');
}

/** Why the two files can't be written, as `outsideLinkProblem` says it. */
export function agentsFileProblem(workspaceRoot: string): string | undefined {
  return (
    outsideLinkProblem(workspaceRoot, AGENTS_PATH) ??
    outsideLinkProblem(workspaceRoot, ARTIFACT_REGISTRY_PATH) ??
    (isReadable(workspaceFilesOnDisk(workspaceRoot), AGENTS_PATH)
      ? undefined
      : encodingProblem(AGENTS_PATH))
  );
}

/** A part that's out of date, as `megamono:check` and health report it. */
export interface StaleAgentsPart {
  readonly id: AgentsPart;
  readonly message: string;
  /** What to do about it. */
  readonly advice: string;
  /** The files it's about. */
  readonly paths: readonly string[];
  /** IDs in the registry that the same command corrects. */
  readonly artifacts: readonly string[];
}

/**
 * The parts of a workspace that are out of date, with what to do to update
 * them. `megamono:check` and health report these. A repository that
 * never adopted the sections has none, and neither does one whose registry
 * can't be read, which the check reports by itself.
 */
export function staleAgentsParts(
  workspaceRoot: string,
  graph: ProjectGraph,
  config: MegamonoConfig,
): readonly StaleAgentsPart[] {
  const disk = workspaceFilesOnDisk(workspaceRoot);
  let registry: ManagedArtifactRegistry;
  try {
    registry = readArtifactRegistryFromDisk(workspaceRoot);
  } catch {
    return [];
  }
  // The caller has read the configuration, maybe from another path.
  const files: WorkspaceFiles = {
    ...disk,
    read: (path) =>
      path === 'megamono.json' ? JSON.stringify(config) : disk.read(path),
  };
  if (!mayUpdateAgents(files, registry)) return [];
  const projects = agentsProjectsInGraph(graph);
  const command = agentsCommand(
    packageManagerAdapter(config.conventions.packageManager).agentNx,
    Boolean(projects.get('megamono')?.targets?.agents),
  );
  const advice = (problem: string | undefined) =>
    problem ? `${problem}, then run ${command}.` : `Run ${command}.`;
  const { sections, notes } = agentsFreshness(files, registry, projects);
  const stale = staleNotes(notes);
  return [
    ...sections
      .filter(({ state }) => state === 'stale')
      .map(({ id }) => ({
        id,
        message: AGENTS_FINDINGS[id].message,
        advice: advice(agentsFileProblem(workspaceRoot)),
        paths: [AGENTS_PATH],
        artifacts: [],
      })),
    ...(stale.length > 0
      ? [
          {
            id: PROJECT_NOTES_PART,
            message: `${AGENTS_FINDINGS[PROJECT_NOTES_PART].message}: ${listPaths(stale)}`,
            advice: advice(
              stale.find(({ problem }) => problem)?.problem ??
                outsideLinkProblem(workspaceRoot, ARTIFACT_REGISTRY_PATH),
            ),
            paths: stale.map(({ path }) => path),
            artifacts: stale.map(({ id }) => id),
          } as const,
        ]
      : []),
  ];
}

const MAX_PATHS = 3;

/** The first few paths, and how many more there are. */
export function listPaths(notes: readonly NoteStatus[]): string {
  const paths = notes.map(({ path }) => path);
  const more = paths.length - MAX_PATHS;
  return more > 0
    ? `${paths.slice(0, MAX_PATHS).join(', ')} and ${more} more`
    : paths.join(', ');
}
