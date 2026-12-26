import { readFile } from 'node:fs/promises';
import { posix } from 'node:path';

export const expectedGraph = JSON.parse(
  await readFile(new URL('./expected-graph.json', import.meta.url), 'utf8'),
);

const difference = (left, right) =>
  [...left].filter((value) => !right.has(value)).sort();

/**
 * Compare an Nx project graph (`nx graph --file`) with the example's expected
 * one. Projects are matched by folder, so the names in the graph don't matter.
 *
 * Every edge between two projects counts. The e2e projects that come with the
 * web, site and API generators are listed in `expected.e2e`: each may depend on
 * the app it tests and nothing else. Projects outside apps/, libs/ and
 * packages/, such as the repository root and docs/, may not have edges at all.
 */
export function compareGraph(file, expected = expectedGraph) {
  const graph = file.graph ?? file;
  const problems = [];
  const folders = new Map(
    Object.entries(graph.nodes).map(([name, node]) => [
      name,
      posix.normalize(node.data.root || '.'),
    ]),
  );
  const tags = new Map(
    Object.entries(graph.nodes).map(([name, node]) => [
      folders.get(name),
      node.data.tags ?? [],
    ]),
  );
  const e2e = expected.e2e ?? {};

  const wantedProjects = new Set([
    ...Object.keys(expected.projects),
    ...Object.keys(e2e),
  ]);
  const actualProjects = new Set(
    [...folders.values()].filter((folder) =>
      /^(?:apps|libs|packages)\//.test(folder),
    ),
  );
  for (const folder of difference(wantedProjects, actualProjects))
    problems.push(`missing project: ${folder}`);
  for (const folder of difference(actualProjects, wantedProjects))
    problems.push(`unexpected project: ${folder}`);

  for (const [folder, wanted] of Object.entries(expected.projects))
    for (const tag of tags.has(folder) ? wanted : [])
      if (!tags.get(folder).includes(tag))
        problems.push(`missing tag: ${folder} has no ${tag}`);

  const edge = ([from, to]) => `${from} -> ${to}`;
  const wantedEdges = new Set([
    ...expected.edges.map(edge),
    ...Object.entries(e2e).map(edge),
  ]);
  const actualEdges = new Set();
  for (const [source, dependencies] of Object.entries(graph.dependencies))
    for (const { target } of dependencies)
      if (folders.has(source) && folders.has(target) && source !== target)
        actualEdges.add(edge([folders.get(source), folders.get(target)]));
  for (const value of difference(wantedEdges, actualEdges))
    problems.push(`missing edge: ${value}`);
  for (const value of difference(actualEdges, wantedEdges))
    problems.push(`unexpected edge: ${value}`);

  return { problems, edges: [...actualEdges].sort() };
}
