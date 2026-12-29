import {
  getProjects,
  logger,
  type ProjectConfiguration,
  type Tree,
} from '@nx/devkit';
import { resolvedProjects } from '../resolved-projects';
import type { WorkspaceFiles } from './types';

export function workspaceFilesInTree(tree: Tree): WorkspaceFiles {
  return {
    root: tree.root,
    read: (path) => tree.read(path, 'utf8'),
    bytes: (path) => tree.read(path),
    children: (path) => tree.children(path),
  };
}

/**
 * The resolved graph, as `megamono:check` reads it, with this run's own changes
 * on top. A graph that doesn't resolve shouldn't stop anyone adopting Megamono,
 * so the map then lists the projects that have their own configuration.
 */
export async function projectsForAgents(
  tree: Tree,
): Promise<ReadonlyMap<string, ProjectConfiguration>> {
  try {
    return await resolvedProjects(tree);
  } catch {
    logger.warn(
      "Nx couldn't resolve the project graph, so the repository map in AGENTS.md may leave out projects and targets that plugins infer. Fix the graph, then run the megamono:agents target.",
    );
    return getProjects(tree);
  }
}
