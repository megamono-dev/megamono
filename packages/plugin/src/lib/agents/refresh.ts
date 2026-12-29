import { createProjectGraphAsync, logger, type ProjectGraph } from '@nx/devkit';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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
  agentsFileProblem,
  agentsProjectsInGraph,
  mayUpdateAgents,
  type AgentsFreshness,
  type AgentsPart,
} from './freshness';
import { AGENTS_PATH } from './types';

const RULES_ONLY: readonly AgentsPart[] = ['agents.instructions'];
const REFRESH_WARNING = `Nx couldn't resolve the project graph, so the repository map in ${AGENTS_PATH} may be out of date. Fix the graph, then run the megamono:agents target.`;

/**
 * Write what `agentsFreshness` worked out. Every file changes or none does:
 * a section without its hash would look edited from then on. None does when a
 * link leads outside the repository.
 */
export function writeAgentsSections(
  workspaceRoot: string,
  { original, source, noteFiles, registry, changed }: AgentsFreshness,
): boolean {
  if (!changed) return false;
  const problem = agentsFileProblem(workspaceRoot);
  if (problem) {
    logger.warn(`${problem}, then run the megamono:agents target.`);
    return false;
  }
  const files = [
    ...(source !== null && source !== original
      ? [{ path: AGENTS_PATH, source }]
      : []),
    ...noteFiles,
    {
      path: ARTIFACT_REGISTRY_PATH,
      source: renderArtifactRegistryForDisk(workspaceRoot, registry),
    },
  ].map(({ path, source }) => {
    const file = join(workspaceRoot, path);
    return {
      file,
      source,
      before: existsSync(file) ? readFileSync(file) : undefined,
    };
  });
  const put = (file: string, content: string | Buffer | null | undefined) =>
    content === null || content === undefined
      ? rmSync(file, { force: true })
      : writeFileSync(file, content);
  try {
    for (const { file, source } of files) put(file, source);
  } catch (error) {
    for (const { file, before } of files)
      try {
        put(file, before);
      } catch {
        // The first error says what is wrong.
      }
    throw error;
  }
  return true;
}

/**
 * Render the sections and notes again from the workspace on disk. An edited or
 * ejected one stays as it is, by the same rules as any other run. Returns whether
 * anything changed.
 */
export async function refreshAgentsSections(
  workspaceRoot: string,
  loadGraph: () => Promise<ProjectGraph> = () =>
    createProjectGraphAsync({ exitOnError: false }),
  only?: readonly AgentsPart[],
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

/** Whether there's a section or a note that Megamono may write. */
function canRefresh(
  workspaceRoot: string,
  only?: readonly AgentsPart[],
): boolean {
  const files = workspaceFilesOnDisk(workspaceRoot);
  try {
    return mayUpdateAgents(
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
  'updated' | 'current' | 'edited' | 'ejected' | 'unreadable' | 'absent';

/**
 * What `renderAgentsRules` would do once `config` is the text of
 * megamono.json.
 */
export function agentsRulesOutlook(
  workspaceRoot: string,
  config?: string,
): AgentsRulesOutlook {
  const disk = workspaceFilesOnDisk(workspaceRoot);
  const { sections, original, source } = agentsFreshness(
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
  if (rules.state !== 'stale') return rules.state;
  return source === original ? 'unreadable' : 'updated';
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
  only?: readonly AgentsPart[],
): void {
  if (!canRefresh(workspaceRoot, only)) return;
  const script =
    'require(process.argv[1]).refreshAgentsSections(process.argv[2], undefined, JSON.parse(process.argv[3]) ?? undefined).then(() => process.exit(0), () => process.exit(1))';
  const { status } = spawnSync(
    process.execPath,
    ['-e', script, __filename, workspaceRoot, JSON.stringify(only ?? null)],
    {
      cwd: workspaceRoot,
      env: { ...process.env, NX_DAEMON: 'false' },
      stdio: ['ignore', 'ignore', 'inherit'],
    },
  );
  if (status !== 0) logger.warn(REFRESH_WARNING);
}
