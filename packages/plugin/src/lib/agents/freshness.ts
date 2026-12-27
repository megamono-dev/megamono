import type { ProjectConfiguration, ProjectGraph } from '@nx/devkit';
import type { MegamonoConfig } from '../config';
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
import { outsideLinkProblem } from '../workspace-links';
import { readAgentsContext, workspaceFilesOnDisk } from './context';
import {
  AGENTS_SECTIONS,
  applyAgentsSections,
  renderAgentsSections,
  type AgentsSectionId,
} from './sections';
import { AGENTS_PATH, agentsCommand, type WorkspaceFiles } from './types';

export type AgentsProjects = ReadonlyMap<
  string,
  Pick<ProjectConfiguration, 'root' | 'projectType' | 'tags' | 'targets'>
>;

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
  readonly registry: ManagedArtifactRegistry;
}

/** How findings and commands name each section. */
export const AGENTS_FINDINGS: Readonly<
  Record<
    AgentsSectionId,
    {
      readonly code: 'agents-map-stale' | 'agents-instructions-outdated';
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

/** Whether any section can be out of date, which is quick to tell. */
export function hasUneditedAgentsSection(
  files: WorkspaceFiles,
  registry: ManagedArtifactRegistry,
  only: readonly AgentsSectionId[] = AGENTS_SECTIONS.map(({ id }) => id),
): boolean {
  let original: string | null | undefined;
  return AGENTS_SECTIONS.some((section) => {
    const entry = registry.artifacts.find(({ id }) => id === section.id);
    if (!entry || !only.includes(section.id)) return false;
    original ??= files.read(AGENTS_PATH);
    return installedState(entry, original, section) === 'unedited';
  });
}

/**
 * Compare the registered sections with what Megamono would write now. This is
 * the one comparison behind the generators, `megamono:agents`, the check,
 * health and tidy. It writes nothing.
 */
export function agentsFreshness(
  files: WorkspaceFiles,
  registry: ManagedArtifactRegistry,
  projects: AgentsProjects,
  only?: readonly AgentsSectionId[],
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
  const rendered = new Map(
    installed.some(({ state }) => state === 'unedited')
      ? renderAgentsSections(readAgentsContext(files, projects)).map(
          (section) => [section.id, section] as const,
        )
      : [],
  );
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
  if (original === null || stale.length === 0)
    return { sections, original, source: original, registry };
  const { source } = applyAgentsSections(original, stale, registry.artifacts);
  const hashes = new Map<string, string>(
    stale.map(({ id, body }) => [id, hashManagedText(body)]),
  );
  const sourceVersion = readPluginVersion();
  return {
    sections,
    original,
    source,
    registry: {
      ...registry,
      artifacts: registry.artifacts.map((artifact) => {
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
    },
  };
}

/** Why the two files can't be written, as `outsideLinkProblem` says it. */
export function agentsLinkProblem(workspaceRoot: string): string | undefined {
  return (
    outsideLinkProblem(workspaceRoot, AGENTS_PATH) ??
    outsideLinkProblem(workspaceRoot, ARTIFACT_REGISTRY_PATH)
  );
}

/**
 * The sections of a workspace that are out of date, with what to do to update
 * them. `megamono:check` and health report these. A repository that
 * never adopted the sections has none, and neither does one whose registry
 * can't be read, which the check reports by itself.
 */
export function staleAgentsSections(
  workspaceRoot: string,
  graph: ProjectGraph,
  config: MegamonoConfig,
): readonly { readonly id: AgentsSectionId; readonly advice: string }[] {
  const disk = workspaceFilesOnDisk(workspaceRoot);
  let registry: ManagedArtifactRegistry;
  try {
    registry = readArtifactRegistryFromDisk(workspaceRoot);
  } catch {
    return [];
  }
  if (!hasUneditedAgentsSection(disk, registry)) return [];
  // The caller has read the configuration, maybe from another path.
  const files: WorkspaceFiles = {
    ...disk,
    read: (path) =>
      path === 'megamono.json' ? JSON.stringify(config) : disk.read(path),
  };
  const projects = agentsProjectsInGraph(graph);
  const command = agentsCommand(
    packageManagerAdapter(config.conventions.packageManager).agentNx,
    Boolean(projects.get('megamono')?.targets?.agents),
  );
  const problem = agentsLinkProblem(workspaceRoot);
  const advice = problem
    ? `${problem}, then run ${command}.`
    : `Run ${command}.`;
  return agentsFreshness(files, registry, projects)
    .sections.filter(({ state }) => state === 'stale')
    .map(({ id }) => ({ id, advice }));
}
