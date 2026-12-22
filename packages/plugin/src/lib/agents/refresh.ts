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
  return writeRegisteredSections(workspaceRoot, projects).changed;
}

/**
 * Render only the rules again, after a setting they print has changed. They
 * don't use the projects, so this needs no graph and leaves the map alone.
 */
export function refreshAgentsRules(workspaceRoot: string): boolean {
  const { changed, warnings } = writeRegisteredSections(
    workspaceRoot,
    new Map(),
    ['agents.instructions'],
  );
  for (const warning of warnings) logger.warn(warning);
  return changed;
}

function writeRegisteredSections(
  workspaceRoot: string,
  projects: Parameters<typeof readAgentsContext>[1],
  only?: readonly AgentsSectionId[],
): { readonly changed: boolean; readonly warnings: readonly string[] } {
  const files = workspaceFilesOnDisk(workspaceRoot);
  const original = files.read(AGENTS_PATH);
  if (original === null) return { changed: false, warnings: [] };
  const registry = readArtifactRegistryFromDisk(workspaceRoot);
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
  if (source === original) return { changed: false, warnings };
  writeFileSync(join(workspaceRoot, AGENTS_PATH), source, 'utf8');
  const hashes = new Map(
    sections
      .filter(({ id }) => written.has(id))
      .map(({ id, body }) => [id as string, hashArtifactBytes(body)]),
  );
  writeArtifactRegistryToDisk(workspaceRoot, {
    ...registry,
    artifacts: registry.artifacts.map((artifact) => {
      const hash = hashes.get(artifact.id);
      return hash
        ? { ...artifact, templateHash: hash, installedHash: hash }
        : artifact;
    }),
  });
  return { changed: true, warnings };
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
