import { createProjectGraphAsync, logger, type ProjectGraph } from '@nx/devkit';
import { spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  hashArtifactBytes,
  readArtifactRegistryFromDisk,
  writeArtifactRegistryToDisk,
} from '../managed-artifacts';
import { isWorkspaceProjectRoot } from '../resolved-projects';
import { readAgentsContext, workspaceFilesOnDisk } from './context';
import {
  applyAgentsSections,
  renderAgentsSections,
  type AgentsSectionId,
} from './sections';
import { AGENTS_PATH } from './types';

const RULES_ONLY: readonly AgentsSectionId[] = ['agents.instructions'];
const REFRESH_WARNING = `Nx couldn't resolve the project graph after setup, so the repository map in ${AGENTS_PATH} may be incomplete. Fix the graph, then run workspace-init --only=agents again.`;

/**
 * Render both sections again from the workspace on disk. Only registered
 * sections are touched, by the same rules as any other run. Returns whether
 * anything changed.
 */
export async function refreshAgentsSections(
  workspaceRoot: string,
  loadGraph: () => Promise<ProjectGraph> = () =>
    createProjectGraphAsync({ exitOnError: false }),
): Promise<boolean> {
  if (workspaceFilesOnDisk(workspaceRoot).read(AGENTS_PATH) === null)
    return false;
  let graph: ProjectGraph;
  try {
    graph = await loadGraph();
  } catch {
    logger.warn(REFRESH_WARNING);
    return false;
  }
  const projects = new Map(
    Object.entries(graph.nodes)
      .filter(([, { data }]) => isWorkspaceProjectRoot(data.root))
      .map(([name, { data }]) => [name, data]),
  );
  return writeRegisteredSections(workspaceRoot, projects);
}

/**
 * Render only the rules again, after a setting they print has changed. They
 * don't use the projects, so this needs no graph and leaves the map alone.
 */
export function refreshAgentsRules(workspaceRoot: string): boolean {
  return writeRegisteredSections(workspaceRoot, new Map(), RULES_ONLY);
}

export type AgentsRulesOutlook =
  'updated' | 'current' | 'edited' | 'ejected' | 'absent';

/**
 * What `refreshAgentsRules` would do once `config` is the text of
 * megamono.json. It writes nothing.
 */
export function agentsRulesOutlook(
  workspaceRoot: string,
  config?: string,
): AgentsRulesOutlook {
  const disk = workspaceFilesOnDisk(workspaceRoot);
  const { registry, original, source, warnings } = renderRegisteredSections(
    workspaceRoot,
    new Map(),
    RULES_ONLY,
    {
      ...disk,
      read: (path) =>
        path === 'megamono.json' && config !== undefined
          ? config
          : disk.read(path),
    },
  );
  const entry = registry.artifacts.find(({ id }) => id === RULES_ONLY[0]);
  if (original === null || !entry) return 'absent';
  if (entry.state === 'ejected') return 'ejected';
  if (source !== original) return 'updated';
  return warnings.length > 0 ? 'edited' : 'current';
}

/** Render the registered sections into the text of AGENTS.md, without writing. */
function renderRegisteredSections(
  workspaceRoot: string,
  projects: Parameters<typeof readAgentsContext>[1],
  only?: readonly AgentsSectionId[],
  files = workspaceFilesOnDisk(workspaceRoot),
) {
  const original = files.read(AGENTS_PATH);
  const registry = readArtifactRegistryFromDisk(workspaceRoot);
  if (original === null)
    return {
      registry,
      original,
      source: original,
      hashes: new Map<string, string>(),
      warnings: [],
    };
  const sections = renderAgentsSections(
    readAgentsContext(files, projects),
  ).filter(
    ({ id }) =>
      registry.artifacts.some((artifact) => artifact.id === id) &&
      (only?.includes(id) ?? true),
  );
  const { source, written, warnings } = applyAgentsSections(
    original,
    sections,
    registry.artifacts,
  );
  const hashes = new Map<string, string>(
    sections
      .filter(({ id }) => written.has(id))
      .map(({ id, body }) => [id, hashArtifactBytes(body)]),
  );
  return { registry, original, source, hashes, warnings };
}

function writeRegisteredSections(
  workspaceRoot: string,
  projects: Parameters<typeof readAgentsContext>[1],
  only?: readonly AgentsSectionId[],
): boolean {
  const { registry, original, source, hashes } = renderRegisteredSections(
    workspaceRoot,
    projects,
    only,
  );
  if (source === null || source === original) return false;
  writeFileSync(join(workspaceRoot, AGENTS_PATH), source, 'utf8');
  writeArtifactRegistryToDisk(workspaceRoot, {
    ...registry,
    artifacts: registry.artifacts.map((artifact) => {
      const hash = hashes.get(artifact.id);
      return hash
        ? { ...artifact, templateHash: hash, installedHash: hash }
        : artifact;
    }),
  });
  return true;
}

/**
 * `workspace-init` runs this last. It can register plugins and lint
 * configuration, and the projects and targets those infer only appear once its
 * files and packages are in place.
 *
 * It needs a new process: the one running the generator keeps the file list Nx
 * read at the start, so its graph misses every project the run has just added.
 */
export function refreshAgentsSectionsAfterSetup(workspaceRoot: string): void {
  const script =
    'require(process.argv[1]).refreshAgentsSections(process.argv[2]).then(() => process.exit(0), () => process.exit(1))';
  const { status } = spawnSync(
    process.execPath,
    ['-e', script, __filename, workspaceRoot],
    {
      cwd: workspaceRoot,
      env: { ...process.env, NX_DAEMON: 'false' },
      stdio: ['ignore', 'ignore', 'inherit'],
    },
  );
  if (status !== 0) logger.warn(REFRESH_WARNING);
}
