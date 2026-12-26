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
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';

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
  copyFileSync(join(workspace, '.gitignore'), join(root, '.gitignore'));
  const git = spawnSync('git', ['init', '--quiet'], { cwd: root });
  assert.equal(git.status, 0, String(git.stderr));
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

const channelsNote =
  'For early builds, add `@next` to the package name, as in `npx create-megamono@next my-workspace`.';

function write(root, path, text) {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), text);
}

function editRootReadme(root, edit) {
  const path = join(root, 'README.md');
  writeFileSync(path, edit(readFileSync(path, 'utf8')));
}

for (const [text, reported] of [
  ['npm install --global @megamono/cli@next', '@next'],
  ['The `@next` tag', '@next'],
  ['https://unpkg.com/create-megamono@next/', '@next'],
  ['npm install @megamono/cli --tag next', '--tag next'],
  ['npm install @megamono/cli --tag=next', '--tag=next'],
  ['npm install @megamono/cli@0.1.0-next.1', '@megamono/cli@0.1.0-next.1'],
  ['npx create-megamono@^0.2.0-beta.1', 'create-megamono@^0.2.0-beta.1'],
  ['Version 0.1.0-next.1', '0.1.0-next.1'],
  ['Install the public prerelease.', 'prerelease'],
  ['Pre-release builds', 'Pre-release'],
  ['A pre release', 'pre release'],
  ['A preview release', 'preview release'],
  ['A preview\nrelease', 'preview release'],
  [channelsNote, '@next'],
]) {
  test(`rejects ${JSON.stringify(text)} in a package README`, (t) => {
    const root = fixture(t);
    write(root, 'packages/cli/README.md', `# CLI\n\n${text}\n`);
    const result = check(root);
    assert.equal(result.status, 1);
    assert.ok(
      result.stderr.includes(`packages/cli/README.md:3: "${reported}"`),
      result.stderr,
    );
  });
}

test('accepts npm scopes that start with next and ordinary preview wording', (t) => {
  const root = fixture(t);
  write(
    root,
    'packages/cli/README.md',
    'Uses `@next/eslint-plugin-next` and `@next-auth/prisma-adapter`.\nPreview the plan before you release. Nx 23.3.1 is supported.\n',
  );
  const result = check(root);
  assert.equal(result.status, 0, result.stderr);
});

test('allows an exact early version in the root README, but not a second note', (t) => {
  const root = fixture(t);
  editRootReadme(root, (text) => `${text}specifier=0.1.0-next.7\n`);
  assert.equal(check(root).status, 0);
  editRootReadme(root, (text) => `${text}${channelsNote}\n`);
  const result = check(root);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /- README\.md:\d+: "@next"/);
});

for (const [change, edit] of [
  ['deleted', (text) => text.replace(`${channelsNote}\n`, '')],
  [
    'extended',
    (text) => text.replace(channelsNote, `${channelsNote} Try the prerelease.`),
  ],
  ['reworded', (text) => text.replace('For early builds, add', 'Add')],
]) {
  test(`requires the whole channels note when it is ${change}`, (t) => {
    const root = fixture(t);
    editRootReadme(root, edit);
    const result = check(root);
    assert.equal(result.status, 1);
    assert.match(
      result.stderr,
      /README\.md: the channels note is missing or changed/,
    );
  });
}

test('requires the root README itself', (t) => {
  const root = fixture(t);
  rmSync(join(root, 'README.md'));
  const result = check(root);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /README\.md: the channels note is missing/);
});

for (const path of [
  'docs/guides/README.md',
  'packages/cli/README.zh-CN.md',
  '.github/README.md',
  '.agents/skills/example/readme.txt',
]) {
  test(`checks ${path}`, (t) => {
    const root = fixture(t);
    write(root, path, 'example@next\n');
    const result = check(root);
    assert.equal(result.status, 1);
    assert.ok(result.stderr.includes(`- ${path}:1: "@next"`), result.stderr);
  });
}

test('ignores installed and generated READMEs', (t) => {
  const root = fixture(t);
  for (const directory of [
    'node_modules/example',
    'packages/cli/node_modules/example',
    'packages/cli/dist',
    'tmp/example',
    '.nx/cache/example',
    '.yalc/@megamono/cli',
  ]) {
    write(root, `${directory}/README.md`, 'example@next\n');
  }
  const result = check(root);
  assert.equal(result.status, 0, result.stderr);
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
/** The form npm publishes, so it has nothing to rewrite. */
const repositoryFor = (directory) => ({
  type: 'git',
  url: 'git+https://github.com/megamono-dev/megamono.git',
  directory: `packages/${directory}`,
});

/** Read packages/ itself, so a package missing from every release list is still checked. */
function listingProblems(root) {
  const problems = [];
  for (const directory of readdirSync(join(root, 'packages'))) {
    const {
      name,
      private: unpublished,
      description = '',
      keywords = [],
      homepage,
      repository,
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
    if (!/^https:\/\/megamono\.com(?:\/|$)/.test(homepage)) {
      problems.push(`${name}: homepage must be on https://megamono.com`);
    }
    if (!isDeepStrictEqual(repository, repositoryFor(directory))) {
      problems.push(
        `${name}: repository must be this one, with directory packages/${directory}`,
      );
    }
  }
  return problems;
}

test('every published package has the canonical description, shared keywords and links', () => {
  assert.deepEqual(listingProblems(workspace), []);
});

test('reports a new package without the canonical description, shared keywords or links', (t) => {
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
    homepage: 'https://megamono.com.example/docs',
    repository: repositoryFor('nx-cargo'),
  });
  add('internal', { private: true });
  assert.deepEqual(listingProblems(root), [
    '@megamono/nx-bare: description must open with the canonical one',
    ...sharedKeywords.map(
      (keyword) => `@megamono/nx-bare: keywords must include ${keyword}`,
    ),
    "@megamono/nx-bare: keywords must include the package's own words",
    '@megamono/nx-bare: homepage must be on https://megamono.com',
    '@megamono/nx-bare: repository must be this one, with directory packages/nx-bare',
    '@megamono/nx-copied: description must also say what the package does',
    "@megamono/nx-copied: keywords must include the package's own words",
    '@megamono/nx-copied: homepage must be on https://megamono.com',
    '@megamono/nx-copied: repository must be this one, with directory packages/nx-copied',
  ]);
});
