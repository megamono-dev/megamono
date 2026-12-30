import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { join } from 'node:path';

// Resolve all three libraries in the consumer, including its version of Nx.
const require = createRequire(join(process.cwd(), 'package.json'));
const { createTreeWithEmptyWorkspace } = require('@nx/devkit/testing');
const { getProjects, readJson, writeJson } = require('@nx/devkit');
const {
  DEFAULT_MEGAMONO_CONFIG,
  libraryGenerator,
} = require('@megamono/plugin');
const tree = createTreeWithEmptyWorkspace();
writeJson(tree, 'package.json', require('./package.json'));
writeJson(tree, 'megamono.json', DEFAULT_MEGAMONO_CONFIG);
await libraryGenerator(tree, {
  name: 'billing',
  scope: 'demo',
  yes: true,
  skipInstall: true,
});
assert.equal(getProjects(tree).get('demo-billing')?.root, 'libs/billing');
assert.equal(readJson(tree, 'libs/billing/package.json').name, '@demo/billing');
assert(tree.exists('libs/billing/src/index.ts'));
