import assert from 'node:assert/strict';
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { copyPackage, publishLocally, requireRegistry } from './registry.mjs';

// These tests only do dry runs. The registries they have to avoid are
// .invalid, which no machine can look up.
const url = 'http://127.0.0.1:9/';
const elsewhere = [
  'registry=https://registry.invalid/',
  '@megamono:registry=https://scoped.invalid/',
  '//registry.invalid/:_authToken=not-a-token',
  '//scoped.invalid/:_authToken=not-a-token',
  '',
].join('\n');

function fixture(t) {
  const folder = mkdtempSync(join(tmpdir(), 'acme-registry-test-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const npmrc = join(folder, 'someones-npmrc');
  writeFileSync(npmrc, elsewhere);
  return { folder, npmrc };
}

/** A registry that has no packages. npm looks a package up in a dry run too. */
async function emptyRegistry(t) {
  const server = createServer((request, response) => {
    response.writeHead(404, { 'content-type': 'application/json' });
    response.end('{}');
  });
  await new Promise((fulfill) => server.listen(0, '127.0.0.1', fulfill));
  t.after(() => server.close());
  return `http://127.0.0.1:${server.address().port}/`;
}

function makePackage(folder, name, npmName) {
  const root = join(folder, name);
  mkdirSync(root, { recursive: true });
  writeFileSync(
    join(root, 'package.json'),
    JSON.stringify({
      name: npmName,
      version: '0.0.0',
      publishConfig: {
        registry: 'https://registry.invalid/',
        '@megamono:registry': 'https://scoped.invalid/',
      },
    }),
  );
  writeFileSync(join(root, '.npmrc'), elsewhere);
}

function setEnvironment(t, values) {
  for (const [key, value] of Object.entries(values)) {
    const before = process.env[key];
    process.env[key] = value;
    t.after(() => {
      if (before === undefined) delete process.env[key];
      else process.env[key] = before;
    });
  }
}

test('packages only go to the local registry, whatever npm is told', async (t) => {
  const { folder, npmrc } = fixture(t);
  setEnvironment(t, {
    npm_config_userconfig: npmrc,
    NPM_CONFIG_USERCONFIG: npmrc,
    NPM_CONFIG_GLOBALCONFIG: npmrc,
    NPM_CONFIG_REGISTRY: 'https://registry.invalid/',
    'NPM_CONFIG_@megamono:registry': 'https://scoped.invalid/',
  });
  const url = await emptyRegistry(t);
  const from = join(folder, 'from');
  makePackage(from, 'scoped', '@megamono/scoped');
  makePackage(from, 'plain', 'plain');
  const output = await publishLocally({
    url,
    directory: join(folder, 'publish'),
    from,
    names: ['scoped', 'plain'],
    dryRun: true,
  });
  assert.equal(output.length, 2);
  for (const text of output) {
    assert.ok(text.includes(`Publishing to ${url} `), text);
    assert.doesNotMatch(text, /\.invalid/);
  }
});

test('the copy that is published names no registry', async (t) => {
  const { folder } = fixture(t);
  makePackage(folder, 'from', '@megamono/scoped');
  const copy = join(folder, 'copy');
  await copyPackage(join(folder, 'from'), copy);
  assert.deepEqual(readdirSync(copy), ['package.json']);
  assert.deepEqual(
    JSON.parse(readFileSync(join(copy, 'package.json'), 'utf8')),
    { name: '@megamono/scoped', version: '0.0.0' },
  );
});

test('nothing is published if npm would use another registry', async (t) => {
  for (const line of elsewhere.split('\n').slice(0, 2)) {
    const { folder } = fixture(t);
    const npmrc = join(folder, 'publish-npmrc');
    writeFileSync(npmrc, `registry=${url}\n@megamono:registry=${url}\n`);
    writeFileSync(join(folder, 'package.json'), '{}');
    const where = { cwd: folder, env: { npm_config_userconfig: npmrc } };
    await requireRegistry(url, where);
    writeFileSync(join(folder, '.npmrc'), `${line}\n`);
    await assert.rejects(
      requireRegistry(url, where),
      /Nothing was published: .*\.invalid/,
    );
  }
});

test('a registry on another machine is refused', async (t) => {
  const { folder } = fixture(t);
  for (const other of ['https://registry.invalid', 'http://registry.invalid'])
    await assert.rejects(
      publishLocally({
        url: other,
        directory: folder,
        names: [],
        dryRun: true,
      }),
      /isn't a registry on this machine/,
    );
});
