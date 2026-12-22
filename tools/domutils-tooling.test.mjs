import assert from 'node:assert/strict';
import { realpathSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { createToolingLayout } from './tooling-lock.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const [svgoRoot] = createToolingLayout(root).packageRoots('svgo');
const requireSvgo = createRequire(join(svgoRoot, 'package.json'));
const requireSelect = createRequire(
  realpathSync(requireSvgo.resolve('css-select')),
);
const { is, selectAll, selectOne } = requireSvgo('css-select');
const { Document, Element, Text } = requireSelect('domhandler');

// svgo publishes CJS and ESM; both have to load the ESM-only css-select 7.
const svgoBuilds = [
  requireSvgo('svgo'),
  await import(pathToFileURL(join(svgoRoot, 'lib/svgo-node.js'))),
];

const svg = `<svg id="s" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 9 9"><g id="a"><path id="p" class="x" d="M0 0"/><path id="q" class="y" d="M1 1"/></g><g id="b"><g id="c"><rect id="r" class="x" width="5" height="5"/></g><circle id="o" r="2"/></g><text id="t">Needle</text></svg>`;
// Recorded from svgo 4.1.0 with css-select 6.0.0 and domutils 3.2.2.
const expected = {
  'g > .x': ['p', 'r'],
  'path + path': ['q'],
  '.x ~ .y': ['q'],
  'g:has(> g) rect': ['r'],
  'svg > g:not(#a)': ['b'],
  ':is(circle, text)': ['o', 't'],
  'svg > :nth-child(3)': ['t'],
  'rect:only-child': ['r'],
  '[width="5"]': ['r'],
  'text:contains("Needle")': ['t'],
};

async function installedVersion(require, name) {
  let directory = dirname(realpathSync(require.resolve(name)));
  while (!directory.endsWith(join('node_modules', name)))
    directory = dirname(directory);
  const manifest = await readFile(join(directory, 'package.json'), 'utf8');
  return JSON.parse(manifest).version;
}

/** Hand svgo's parsed tree to a plugin, the way svgo's own plugins receive it. */
function parseWithSvgo({ optimize }) {
  let tree;
  optimize(svg, {
    plugins: [{ name: 'capture', fn: (node) => void (tree = node) }],
  });
  return tree;
}

/** Copy svgo's tree into the DOM that css-select's default adapter, domutils, reads. */
function toDom(node) {
  if (node.type === 'text') return new Text(node.value);
  const children = node.children.map(toDom);
  const parent =
    node.type === 'root'
      ? new Document(children)
      : new Element(node.name, { ...node.attributes }, children);
  children.forEach((child, index) => {
    child.parent = parent;
    child.prev = children[index - 1] ?? null;
    child.next = children[index + 1] ?? null;
  });
  return parent;
}

test('svgo resolves the qualified css-select, domutils, and serializer', async () => {
  assert.equal(await installedVersion(requireSvgo, 'css-select'), '7.0.0');
  assert.equal(await installedVersion(requireSelect, 'domutils'), '4.1.2');
  const requireUtils = createRequire(
    realpathSync(requireSelect.resolve('domutils')),
  );
  assert.equal(await installedVersion(requireUtils, 'dom-serializer'), '3.2.0');
});

test('svgo selects the same elements through its CJS and ESM entries', () => {
  for (const svgo of svgoBuilds) {
    const tree = parseWithSvgo(svgo);
    for (const [selector, ids] of Object.entries(expected))
      assert.deepEqual(
        svgo.querySelectorAll(tree, selector).map((node) => node.attributes.id),
        ids,
        selector,
      );
  }
});

test('css-select selects the same elements through domutils, its default adapter', () => {
  const dom = toDom(parseWithSvgo(svgoBuilds[0]));
  for (const [selector, ids] of Object.entries(expected)) {
    const found = selectAll(selector, dom);
    assert.deepEqual(
      found.map((node) => node.attribs.id),
      ids,
      selector,
    );
    assert.equal(selectOne(selector, dom), found[0], selector);
    assert.ok(is(found[0], selector), selector);
  }
});

test('matching text in a deeply nested document no longer exhausts the stack', () => {
  let node = new Text('needle');
  for (let depth = 0; depth < 20_000; depth++) {
    const parent = new Element('g', {}, [node]);
    node.parent = parent;
    node = parent;
  }
  assert.ok(is(node, ':contains(needle)'));
});
