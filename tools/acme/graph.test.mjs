import assert from 'node:assert/strict';
import test from 'node:test';
import { compareGraph, expectedGraph } from './graph.mjs';

const nameOf = (folder) => `any-name-${folder.replaceAll('/', '-')}`;

/** A graph that matches, with names that have nothing to do with acme's. */
function matching() {
  const nodes = {
    root: { data: { root: '.', tags: [] } },
    docs: { data: { root: 'docs', tags: [] } },
  };
  const dependencies = {
    root: [{ target: 'npm:nx' }],
    docs: [],
  };
  const add = (folder, tags, targets) => {
    nodes[nameOf(folder)] = { data: { root: folder, tags } };
    dependencies[nameOf(folder)] = targets.map((target) => ({
      target: nameOf(target),
    }));
  };
  for (const [folder, tags] of Object.entries(expectedGraph.projects))
    add(
      folder,
      tags,
      expectedGraph.edges
        .filter(([from]) => from === folder)
        .map(([, to]) => to),
    );
  for (const [folder, app] of Object.entries(expectedGraph.e2e))
    add(folder, [], [app]);
  return { graph: { nodes, dependencies } };
}

test('the expected edges are the ones /platforms shows', () => {
  assert.deepEqual(
    expectedGraph.edges.map(([from, to]) => `${from} -> ${to}`),
    [
      'apps/site -> libs/ui',
      'apps/web -> libs/ui',
      'apps/web -> libs/api-client',
      'apps/edge -> libs/api-client',
      'apps/syncd -> libs/sync-core',
    ],
  );
  assert.equal(Object.keys(expectedGraph.projects).length, 9);
});

test('projects match by folder, whatever they are called', () => {
  assert.deepEqual(compareGraph(matching()).problems, []);
});

test('a missing edge is a problem', () => {
  const file = matching();
  file.graph.dependencies[nameOf('apps/syncd')] = [];
  assert.deepEqual(compareGraph(file).problems, [
    'missing edge: apps/syncd -> libs/sync-core',
  ]);
});

test('an extra edge is a problem, even from an e2e project or docs', () => {
  const file = matching();
  file.graph.dependencies[nameOf('apps/api')].push({
    target: nameOf('libs/api-client'),
  });
  file.graph.dependencies[nameOf('apps/web-e2e')].push({
    target: nameOf('libs/ui'),
  });
  file.graph.dependencies.docs.push({ target: nameOf('apps/site') });
  assert.deepEqual(compareGraph(file).problems, [
    'unexpected edge: apps/api -> libs/api-client',
    'unexpected edge: apps/web-e2e -> libs/ui',
    'unexpected edge: docs -> apps/site',
  ]);
});

test('a missing or extra project is a problem', () => {
  const file = matching();
  delete file.graph.nodes[nameOf('apps/edge')];
  file.graph.nodes.extra = { data: { root: 'packages/nest-home', tags: [] } };
  assert.deepEqual(compareGraph(file).problems, [
    'missing project: apps/edge',
    'unexpected project: packages/nest-home',
    'missing edge: apps/edge -> libs/api-client',
  ]);
});

test('a missing tag is a problem', () => {
  const file = matching();
  file.graph.nodes[nameOf('libs/ui')].data.tags = [];
  assert.deepEqual(compareGraph(file).problems, [
    'missing tag: libs/ui has no type:ui',
  ]);
});
