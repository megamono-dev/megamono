import { createProjectGraphAsync, logger, type ProjectGraph } from '@nx/devkit';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  hashArtifactBytes,
  readArtifactRegistryFromDisk,
  writeArtifactRegistryToDisk,
} from '../managed-artifacts';
import { isWorkspaceProjectRoot } from '../resolved-projects';
import { readAgentsContext, workspaceFilesOnDisk } from './context';
import { applyAgentsSections, renderAgentsSections } from './sections';
import { AGENTS_PATH } from './types';

/**
 * Render both sections again from the workspace on disk. `workspace-init` runs
 * this last: it can register plugins and lint configuration, and the projects
 * and targets those infer only appear once its files and packages are in place.
 *
 * Only registered sections are touched, by the same rules as any other run.
 * Returns whether anything changed.
 */
export async function refreshAgentsSections(
  workspaceRoot: string,
  loadGraph: () => Promise<ProjectGraph> = () =>
    createProjectGraphAsync({ exitOnError: false, resetDaemonClient: true }),
): Promise<boolean> {
  const files = workspaceFilesOnDisk(workspaceRoot);
  const original = files.read(AGENTS_PATH);
  const registry = readArtifactRegistryFromDisk(workspaceRoot);
  const registered = (id: string) =>
    registry.artifacts.some((artifact) => artifact.id === id);
  if (original === null) return false;
  let graph: ProjectGraph;
  try {
    graph = await loadGraph();
  } catch {
    logger.warn(
      `Nx couldn't resolve the project graph after setup, so the repository map in ${AGENTS_PATH} may be incomplete. Fix the graph, then run workspace-init --only=agents again.`,
    );
    return false;
  }
  const projects = new Map(
    Object.entries(graph.nodes)
      .filter(([, { data }]) => isWorkspaceProjectRoot(data.root))
      .map(([name, { data }]) => [name, data]),
  );
  const sections = renderAgentsSections(
    readAgentsContext(files, projects),
  ).filter(({ id }) => registered(id));
  const { source, written } = applyAgentsSections(
    original,
    sections,
    registry.artifacts,
  );
  if (source === original) return false;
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
  return true;
}
