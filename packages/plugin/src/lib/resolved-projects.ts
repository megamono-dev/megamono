import {
  createProjectGraphAsync,
  getProjects,
  type ProjectConfiguration,
  type ProjectGraph,
  type Tree,
} from '@nx/devkit';

/** Graph nodes can include installed or linked packages, which aren't ours. */
export function isWorkspaceProjectRoot(root: string): boolean {
  return !root
    .split('/')
    .some((part) => ['node_modules', '.yalc', '..'].includes(part));
}

/** Resolve inferred targets for validation; never persist graph-derived targets. */
export async function resolvedProjects(
  tree: Tree,
  loadGraph?: () => Promise<ProjectGraph>,
): Promise<Map<string, ProjectConfiguration>> {
  const explicit = getProjects(tree);
  // Nx's in-memory test trees have no on-disk workspace to infer. Tests can
  // supply a graph loader to exercise the production merge and failure paths.
  if (tree.root === '/virtual' && !loadGraph) return explicit;
  let graph: ProjectGraph;
  try {
    graph = await (
      loadGraph ?? (() => createProjectGraphAsync({ exitOnError: false }))
    )();
  } catch (cause) {
    throw new Error(
      'Cannot resolve the complete Nx project graph for target validation. Repair the graph before adoption.',
      { cause },
    );
  }
  const projects = new Map<string, ProjectConfiguration>();
  for (const [name, node] of Object.entries(graph.nodes)) {
    const root = node.data.root;
    if (!isWorkspaceProjectRoot(root)) continue;
    if (root === '.' || tree.children(root).length)
      projects.set(name, node.data);
  }
  for (const [name, project] of explicit) {
    const inferred = graph.nodes[name]?.data;
    const targets = {
      ...(inferred?.root === project.root ? inferred.targets : {}),
    };
    for (const [target, configuration] of Object.entries(project.targets ?? {}))
      targets[target] = { ...targets[target], ...configuration };
    // What a plugin says about the project isn't in the project's own file.
    const metadata = {
      ...(inferred?.root === project.root ? inferred.metadata : {}),
      ...project.metadata,
    };
    projects.set(name, {
      ...project,
      targets,
      ...(Object.keys(metadata).length > 0 ? { metadata } : {}),
    });
  }
  return projects;
}
