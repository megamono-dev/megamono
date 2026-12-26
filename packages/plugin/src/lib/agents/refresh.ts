import { createProjectGraphAsync, logger, type ProjectGraph } from '@nx/devkit';
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  ARTIFACT_REGISTRY_PATH,
  readArtifactRegistryFromDisk,
  renderArtifactRegistryForDisk,
  type ManagedArtifactRegistry,
} from '../managed-artifacts';
import { workspaceFilesOnDisk } from './context';
import {
  agentsFreshness,
  agentsLinkProblem,
  agentsProjectsInGraph,
  hasUneditedAgentsSection,
  type AgentsFreshness,
} from './freshness';
import { AGENTS_SECTIONS, type AgentsSectionId } from './sections';
import { AGENTS_PATH } from './types';

const RULES_ONLY: readonly AgentsSectionId[] = ['agents.instructions'];
const REFRESH_WARNING = `Nx couldn't resolve the project graph, so the repository map in ${AGENTS_PATH} may be out of date. Fix the graph, then run the megamono:agents target.`;

/**
 * Write what `agentsFreshness` worked out. Both files change or neither does:
 * a section without its hash would look edited from then on. Neither does when a
 * link leads outside the repository.
 */
export function writeAgentsSections(
  workspaceRoot: string,
  { original, source, registry }: AgentsFreshness,
): boolean {
  if (source === null || source === original) return false;
  const problem = agentsLinkProblem(workspaceRoot);
  if (problem) {
    logger.warn(`${problem}, then run the megamono:agents target.`);
    return false;
  }
  const files = [
    { path: AGENTS_PATH, content: source },
    {
      path: ARTIFACT_REGISTRY_PATH,
      content: renderArtifactRegistryForDisk(workspaceRoot, registry),
    },
  ].map(({ path, content }) => {
    const file = join(workspaceRoot, path);
    return { file, content, before: readFileSync(file) };
  });
  try {
    for (const { file, content } of files) writeFileSync(file, content, 'utf8');
  } catch (error) {
    for (const { file, before } of files)
      try {
        writeFileSync(file, before);
      } catch {
        // The first error says what is wrong.
      }
    throw error;
  }
  return true;
}

/**
 * Render both sections again from the workspace on disk. Only registered
 * sections are touched, by the same rules as any other run. Returns whether
 * anything changed.
 */
export async function refreshAgentsSections(
  workspaceRoot: string,
  loadGraph: () => Promise<ProjectGraph> = () =>
    createProjectGraphAsync({ exitOnError: false }),
  only?: readonly AgentsSectionId[],
): Promise<boolean> {
  if (!canRefresh(workspaceRoot, only)) return false;
  let graph: ProjectGraph;
  try {
    graph = await loadGraph();
  } catch {
    logger.warn(REFRESH_WARNING);
    return false;
  }
  // Read the files after the graph, so an edit made meanwhile isn't lost.
  return writeAgentsSections(
    workspaceRoot,
    agentsFreshness(
      workspaceFilesOnDisk(workspaceRoot),
      readArtifactRegistryFromDisk(workspaceRoot),
      agentsProjectsInGraph(graph),
      only,
    ),
  );
}

/** Whether AGENTS.md has a section that Megamono may write. */
function canRefresh(
  workspaceRoot: string,
  only?: readonly AgentsSectionId[],
): boolean {
  const files = workspaceFilesOnDisk(workspaceRoot);
  try {
    return hasUneditedAgentsSection(
      files,
      readArtifactRegistryFromDisk(workspaceRoot),
      only,
    );
  } catch {
    // The check reports a missing or unreadable registry.
    return false;
  }
}

/**
 * Render only the rules again, after a setting they print has changed. They
 * don't use the projects, so this needs no graph and leaves the map alone.
 * Returns undefined when nothing changes, and writes nothing.
 */
export function renderAgentsRules(
  workspaceRoot: string,
):
  | { readonly source: string; readonly registry: ManagedArtifactRegistry }
  | undefined {
  const { original, source, registry } = agentsFreshness(
    workspaceFilesOnDisk(workspaceRoot),
    readArtifactRegistryFromDisk(workspaceRoot),
    new Map(),
    RULES_ONLY,
  );
  return source === null || source === original
    ? undefined
    : { source, registry };
}

export type AgentsRulesOutlook =
  'updated' | 'current' | 'edited' | 'ejected' | 'absent';

/**
 * What `renderAgentsRules` would do once `config` is the text of
 * megamono.json.
 */
export function agentsRulesOutlook(
  workspaceRoot: string,
  config?: string,
): AgentsRulesOutlook {
  const disk = workspaceFilesOnDisk(workspaceRoot);
  const { sections, original } = agentsFreshness(
    {
      ...disk,
      read: (path) =>
        path === 'megamono.json' && config !== undefined
          ? config
          : disk.read(path),
    },
    readArtifactRegistryFromDisk(workspaceRoot),
    new Map(),
    RULES_ONLY,
  );
  const [rules] = sections;
  // An ejected section stays ejected without its file, but there's no text to
  // say anything about.
  if (original === null || !rules || rules.state === 'missing') return 'absent';
  return rules.state === 'stale' ? 'updated' : rules.state;
}

/**
 * Generators run this last, once their files and packages are in place. The
 * projects and targets that plugins infer only appear then.
 *
 * It needs a new process: the one running the generator keeps the file list Nx
 * read at the start, so its graph misses every project the run has just added.
 */
export function refreshAgentsSectionsAfterSetup(
  workspaceRoot: string,
  only?: readonly AgentsSectionId[],
): void {
  if (!canRefresh(workspaceRoot, only)) return;
  const script =
    'require(process.argv[1]).refreshAgentsSections(process.argv[2], undefined, JSON.parse(process.argv[3])).then(() => process.exit(0), () => process.exit(1))';
  const { status } = spawnSync(
    process.execPath,
    [
      '-e',
      script,
      __filename,
      workspaceRoot,
      JSON.stringify(only ?? AGENTS_SECTIONS.map(({ id }) => id)),
    ],
    {
      cwd: workspaceRoot,
      env: { ...process.env, NX_DAEMON: 'false' },
      stdio: ['ignore', 'ignore', 'inherit'],
    },
  );
  if (status !== 0) logger.warn(REFRESH_WARNING);
}
