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
const requireSelect = createRequire(requireSvgo.resolve('css-select'));

const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><style>.a{fill:red}.b>path{stroke:blue}#k:not(.z){opacity:.5}rect:nth-child(2n+1){fill:green}a:hover .q{fill:gold}</style><g class="b"><path class="a" d="M0 0 L10 10"/><rect id="k" width="5" height="5"/><rect data-x="1" width="2" height="2"/></g><a><circle class="q" r="2"/></a></svg>`;
// Recorded from svgo 4.1.0 with its declared css-what 7.0.0.
const expected = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><style>a:hover .q{fill:gold}</style><g class="b"><path d="M0 0 L10 10" style="fill:red;stroke:blue"/><rect width="5" height="5" style="opacity:.5"/><rect data-x="1" height="2" style="fill:green"/></g><a><circle class="q" r="2"/></a></svg>`;
const config = {
  plugins: [
    'inlineStyles',
    {
      name: 'removeAttributesBySelector',
      params: { selector: "[data-x='1']", attributes: ['width'] },
    },
  ],
};

async function cssWhat(require) {
  let directory = dirname(realpathSync(require.resolve('css-what')));
  while (!directory.endsWith(join('node_modules', 'css-what')))
    directory = dirname(directory);
  return JSON.parse(await readFile(join(directory, 'package.json'), 'utf8'));
}

test('svgo and css-select resolve the qualified css-what', async () => {
  for (const require of [requireSvgo, requireSelect])
    assert.equal((await cssWhat(require)).version, '8.1.0');
});

test('svgo keeps selector matching and inlining through its CJS and ESM entries', async () => {
  const esm = await import(pathToFileURL(join(svgoRoot, 'lib/svgo-node.js')));
  for (const { optimize } of [requireSvgo('svgo'), esm])
    assert.equal(optimize(svg, config).data, expected);
});

test('deeply nested selectors no longer exhaust the parser or serializer stack', () => {
  const { parse, stringify } = requireSvgo('css-what');
  const depth = 20_000;
  const selector = `${':not('.repeat(depth)}a${')'.repeat(depth)}`;
  assert.equal(stringify(parse(selector)), selector);
});
