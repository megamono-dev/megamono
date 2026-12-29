import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  copyPackage,
  publishLocally,
  requireRegistry,
} from '../local-registry.mjs';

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
    NpM_ConFig_PRoVENANce: 'true',
    NpM_COnFiG_UsErCoNfiG: npmrc,
    NPM_CONFIG_HTTPS_PROXY: 'https://proxy.invalid/',
    'npm_config_@playstack:registry': 'https://playstack.invalid/',
    NPM_CONFIG_USERCONFIG: npmrc,
    NPM_CONFIG_GLOBALCONFIG: npmrc,
    NPM_CONFIG_REGISTRY: 'https://registry.invalid/',
    'NPM_CONFIG_@megamono:registry': 'https://scoped.invalid/',
  });
  const url = await emptyRegistry(t);
  const from = join(folder, 'from');
  makePackage(from, 'scoped', '@megamono/scoped');
  makePackage(from, 'plain', 'plain');
  makePackage(from, 'playstack', '@playstack/fixture');
  const output = await publishLocally({
    url,
    directory: join(folder, 'publish'),
    sources: [
      join(from, 'scoped'),
      join(from, 'plain'),
      join(from, 'playstack'),
    ],
    dryRun: true,
  });
  assert.equal(output.length, 3);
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
  for (const other of [
    'https://registry.invalid',
    'http://registry.invalid',
    'http://127.0.0.1:4873@registry.invalid',
    'http://127.0.0.1:4873/elsewhere',
    'https://127.0.0.1:4873/',
    'http://127.0.0.1:0',
  ])
    await assert.rejects(
      publishLocally({
        url: other,
        directory: folder,
        sources: [],
        dryRun: true,
      }),
      /isn't a registry on this machine/,
    );
});

test('a packed extension goes through the same checks as a directory', async (t) => {
  const { folder } = fixture(t);
  const url = await emptyRegistry(t);
  makePackage(folder, 'package', '@megamono/nx-extension');
  const tarball = join(folder, 'extension.tgz');
  execFileSync('tar', ['-czf', tarball, 'package'], { cwd: folder });
  const directory = join(folder, 'staging');
  const [output] = await publishLocally({
    url,
    directory,
    sources: [tarball],
    dryRun: true,
  });
  assert.ok(output.includes(`Publishing to ${url} `), output);
  assert.doesNotMatch(output, /\.invalid|\.npmrc/);
  assert.deepEqual(readdirSync(directory), []);
});

test('a bad package stops the whole batch before npm attempts the first publish', async (t) => {
  const { folder } = fixture(t);
  const from = join(folder, 'from');
  makePackage(from, 'first', 'plain');
  makePackage(from, 'second', '@other/fixture');
  const directory = join(folder, 'staging');
  // Port 9 has no registry. Even a dry run would fail looking up the first package.
  await assert.rejects(
    publishLocally({
      url,
      directory,
      sources: [join(from, 'first'), join(from, 'second')],
      dryRun: true,
    }),
    /No local registry configured for @other/,
  );
  assert.deepEqual(readdirSync(directory), []);
});

test('a linked manifest cannot redirect a write to the original package', async (t) => {
  const { folder } = fixture(t);
  makePackage(folder, 'original', 'plain');
  const manifest = join(folder, 'original/package.json');
  const source = join(folder, 'linked');
  mkdirSync(source);
  symlinkSync(manifest, join(source, 'package.json'));
  await assert.rejects(copyPackage(source, join(folder, 'copy')), /symlink/);
  assert.ok(JSON.parse(readFileSync(manifest, 'utf8')).publishConfig);
});

test('all fixture publishers use the local registry helper', () => {
  const root = join(import.meta.dirname, '../..');
  const scripts = execFileSync(
    'git',
    ['ls-files', '-z', 'packages/*/e2e/*', 'tools/*'],
    { cwd: root, encoding: 'utf8' },
  ).split('\0');
  const guarded = [];
  for (const path of scripts) {
    if (
      !/\.(?:[cm]?[jt]s|sh)$/.test(path) ||
      path === 'tools/local-registry.mjs' ||
      path === 'tools/acme/registry.test.mjs'
    )
      continue;
    // yalc writes to a private folder. These two calls don't run npm.
    const source = readFileSync(join(root, path), 'utf8')
      .replace(/\b(?:realYalc|yalc),\s*\[\s*'publish'/g, '')
      .replace(/tool === 'yalc' && args\[0\] === 'publish'/g, '');
    assert.doesNotMatch(
      source,
      /['"`]publish['"`]|\b(?:npm|pnpm|yarn|bun)\s+publish\b/,
      path,
    );
    if (/await publishLocally\(/.test(source)) {
      assert.match(
        source,
        /from ['"][./]+(?:tools\/)?local-registry\.mjs['"]/,
        path,
      );
      guarded.push(path);
    }
  }
  assert.deepEqual(guarded, [
    'packages/cli/e2e/local-packages.e2e.mjs',
    'packages/create-megamono/e2e/add-equivalence-local-registry.e2e.mjs',
    'packages/create-megamono/e2e/apple-local-registry.e2e.mjs',
    'packages/create-megamono/e2e/selection-matrix-local-registry.e2e.mjs',
    'packages/nx-apple/e2e/local-registry.e2e.mjs',
    'packages/nx-cargo/e2e/local-registry.e2e.mjs',
    'packages/nx-cloudflare/e2e/local-registry.e2e.mjs',
    'packages/nx-extension/e2e/local-registry.e2e.mjs',
    'packages/plugin/e2e/adopt-then-add.e2e.mjs',
    'packages/plugin/e2e/collections-local-registry.e2e.mjs',
    'packages/plugin/e2e/convert-local-registry.e2e.mjs',
    'packages/plugin/e2e/upgrade.e2e.mjs',
    'tools/acme/registry.mjs',
  ]);
});
