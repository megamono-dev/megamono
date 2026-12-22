import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const workspace = fileURLToPath(new URL('..', import.meta.url));

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'megamono-release-policy-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'tools'));
  copyFileSync(
    join(workspace, 'tools/check-release-policy.mjs'),
    join(root, 'tools/check-release-policy.mjs'),
  );
  copyFileSync(join(workspace, 'nx.json'), join(root, 'nx.json'));
  copyFileSync(join(workspace, 'README.md'), join(root, 'README.md'));
  for (const name of readdirSync(join(workspace, 'packages'))) {
    const directory = join('packages', name);
    const manifest = JSON.parse(
      readFileSync(join(workspace, directory, 'package.json'), 'utf8'),
    );
    if (manifest.publishConfig?.access !== 'public') continue;
    mkdirSync(join(root, directory), { recursive: true });
    for (const file of ['package.json', 'LICENSE', 'README.md']) {
      copyFileSync(
        join(workspace, directory, file),
        join(root, directory, file),
      );
    }
  }
  return root;
}

function check(root) {
  return spawnSync(
    process.execPath,
    [join(root, 'tools/check-release-policy.mjs')],
    {
      encoding: 'utf8',
    },
  );
}

test('accepts the current ten-package release inventory and listing metadata', (t) => {
  const result = check(fixture(t));
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /all 10 Megamono packages/);
});

test('rejects invalid listing metadata on packages added after the original PR', (t) => {
  const root = fixture(t);
  const path = join(root, 'packages/nx-extension/package.json');
  const manifest = JSON.parse(readFileSync(path, 'utf8'));
  Object.assign(manifest, {
    license: 'UNLICENSED',
    description: ' ',
    homepage: null,
    author: '',
    bugs: {},
    keywords: ['nx', ' '],
  });
  writeFileSync(path, JSON.stringify(manifest));
  const result = check(root);
  assert.equal(result.status, 1);
  for (const field of [
    'license',
    'description',
    'homepage',
    'author',
    'bugs.url',
    'keywords',
  ]) {
    assert.ok(
      result.stderr.includes(`@megamono/nx-extension: ${field}`),
      result.stderr,
    );
  }
});

test('rejects missing package documentation and license files together', (t) => {
  const root = fixture(t);
  rmSync(join(root, 'packages/create-megamono/README.md'));
  rmSync(join(root, 'packages/nx-nativephp/LICENSE'));
  const result = check(root);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /create-megamono: README.md is missing/);
  assert.match(result.stderr, /@megamono\/nx-nativephp: LICENSE is missing/);
});

test('rejects empty package documentation even when the file exists', (t) => {
  const root = fixture(t);
  writeFileSync(join(root, 'packages/nx-render/README.md'), '\n');
  const result = check(root);
  assert.equal(result.status, 1);
  assert.match(
    result.stderr,
    /@megamono\/nx-render: README.md must not be empty/,
  );
});

const canonicalDescription =
  'Megamono keeps Nx monorepos organized for people and agents, with a clear place for every app, library and decision.';
const sharedKeywords = ['megamono', 'nx', 'nx-plugin', 'monorepo'];

/** Read packages/ itself, so a package missing from every release list is still checked. */
function listingProblems(root) {
  const problems = [];
  for (const directory of readdirSync(join(root, 'packages'))) {
    const {
      name,
      private: unpublished,
      description = '',
      keywords = [],
    } = JSON.parse(
      readFileSync(join(root, 'packages', directory, 'package.json'), 'utf8'),
    );
    if (unpublished) continue;
    if (!description.startsWith(canonicalDescription)) {
      problems.push(`${name}: description must open with the canonical one`);
    } else if (
      !/^ \S.*\.$/.test(description.slice(canonicalDescription.length))
    ) {
      problems.push(`${name}: description must also say what the package does`);
    }
    for (const keyword of sharedKeywords) {
      if (!keywords.includes(keyword)) {
        problems.push(`${name}: keywords must include ${keyword}`);
      }
    }
    if (!keywords.some((keyword) => !sharedKeywords.includes(keyword))) {
      problems.push(`${name}: keywords must include the package's own words`);
    }
  }
  return problems;
}

test('every published package has the canonical description and shared keywords', () => {
  assert.deepEqual(listingProblems(workspace), []);
});

test('reports a new package without the canonical description or shared keywords', (t) => {
  const root = fixture(t);
  const add = (directory, manifest) => {
    mkdirSync(join(root, 'packages', directory));
    writeFileSync(
      join(root, 'packages', directory, 'package.json'),
      JSON.stringify({ name: `@megamono/${directory}`, ...manifest }),
    );
  };
  add('nx-bare', {});
  add('nx-copied', {
    description: canonicalDescription,
    keywords: sharedKeywords,
  });
  add('internal', { private: true });
  assert.deepEqual(listingProblems(root), [
    '@megamono/nx-bare: description must open with the canonical one',
    ...sharedKeywords.map(
      (keyword) => `@megamono/nx-bare: keywords must include ${keyword}`,
    ),
    "@megamono/nx-bare: keywords must include the package's own words",
    '@megamono/nx-copied: description must also say what the package does',
    "@megamono/nx-copied: keywords must include the package's own words",
  ]);
});

test('rejects early-build wording in any README outside the channels note', (t) => {
  const root = fixture(t);
  const append = (path, text) =>
    writeFileSync(
      join(root, path),
      `${readFileSync(join(root, path), 'utf8')}${text}\n`,
    );
  append('packages/cli/README.md', 'npm install --global @megamono/cli@next');
  append('packages/nx-cargo/README.md', 'Install the public prerelease.');
  // The channels note is allowed once, and only in the root README.
  append('README.md', 'For early builds, add `@next` again.');
  append('packages/plugin/README.md', 'For early builds, add `@next`.');
  mkdirSync(join(root, 'docs/guides'), { recursive: true });
  writeFileSync(join(root, 'docs/guides/README.md'), 'Pre-release builds\n');
  const result = check(root);
  assert.equal(result.status, 1);
  for (const pattern of [
    /packages\/cli\/README\.md:\d+: "@next"/,
    /packages\/nx-cargo\/README\.md:\d+: "prerelease"/,
    /- README\.md:\d+: "@next"/,
    /packages\/plugin\/README\.md:\d+: "@next"/,
    /docs\/guides\/README\.md:1: "Pre-release"/,
  ]) {
    assert.match(result.stderr, pattern);
  }
  assert.equal(result.stderr.match(/channels note/g).length, 5);
});

test('ignores npm scopes and installed or generated READMEs', (t) => {
  const root = fixture(t);
  writeFileSync(
    join(root, 'packages/plugin/README.md'),
    'Uses `@next/eslint-plugin-next`.\n',
  );
  for (const directory of ['node_modules/example', 'tmp/example']) {
    mkdirSync(join(root, directory), { recursive: true });
    writeFileSync(join(root, directory, 'README.md'), 'example@next\n');
  }
  const result = check(root);
  assert.equal(result.status, 0, result.stderr);
});
