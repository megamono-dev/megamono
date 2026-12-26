import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { devNull, tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { publishAcme } from './publish.mjs';

// A machine with no Git settings, like a runner's.
for (const key of Object.keys(process.env))
  if (/^GIT_|^EMAIL$/.test(key)) delete process.env[key];
process.env.GIT_CONFIG_GLOBAL = devNull;
process.env.GIT_CONFIG_NOSYSTEM = '1';
// Git opens an editor for a tag that someone's settings say to sign.
process.env.GIT_EDITOR = 'false';

const testIdentity = [
  ...['-c', 'user.name=Test'],
  ...['-c', 'user.email=test@example.com'],
];

function fixture(t, registry = 'https://registry.npmjs.org') {
  const folder = mkdtempSync(join(tmpdir(), 'acme-publish-test-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const git = (cwd, ...args) =>
    execFileSync('git', [...testIdentity, ...args], {
      cwd,
      encoding: 'utf8',
      stdio: 'pipe',
    }).trim();
  const from = join(folder, 'built');
  const remote = join(folder, 'remote.git');
  git(folder, 'init', '--quiet', '--initial-branch=main', from);
  git(folder, 'init', '--quiet', '--bare', '--initial-branch=main', remote);
  writeFileSync(
    join(from, 'package.json'),
    JSON.stringify({ devDependencies: { '@megamono/plugin': '0.1.0' } }),
  );
  writeFileSync(
    join(from, 'package-lock.json'),
    JSON.stringify({
      packages: {
        'node_modules/@megamono/plugin': {
          resolved: `${registry}/@megamono/plugin/-/plugin-0.1.0.tgz`,
        },
      },
    }),
  );
  writeFileSync(join(from, 'README.md'), 'one\n');
  git(from, 'add', '.');
  git(from, 'commit', '--quiet', '-m', 'built');
  const lines = [];
  return {
    from,
    remote,
    git,
    lines,
    publish: (options) =>
      publishAcme({
        from,
        remote,
        log: (line) => lines.push(line),
        ...options,
      }),
  };
}

test('a dry run lists the files and pushes nothing', async (t) => {
  const { publish, git, remote } = fixture(t);
  const result = await publish();
  assert.equal(result.pushed, false);
  assert.match(result.changes, /^A\tREADME\.md$/m);
  assert.equal(git(remote, 'for-each-ref'), '');
});

test('a dry run works before the repository exists', async (t) => {
  const { publish, from, lines } = fixture(t);
  const result = await publish({ remote: join(from, '../missing.git') });
  assert.equal(result.pushed, false);
  assert.match(lines[0], /can't be read/);
});

test('publishing replaces the tree with one commit and a tag', async (t) => {
  const { publish, git, remote, from } = fixture(t);
  await publish({ push: true });
  assert.equal(
    git(remote, 'ls-tree', '--name-only', 'megamono@0.1.0'),
    'README.md\npackage-lock.json\npackage.json',
  );

  git(from, 'rm', '--quiet', 'README.md');
  writeFileSync(
    join(from, 'package.json'),
    JSON.stringify({ devDependencies: { '@megamono/plugin': '0.2.0' } }),
  );
  git(from, 'commit', '--quiet', '-am', 'rebuilt');
  const { changes } = await publish({ push: true });
  assert.match(changes, /^D\tREADME\.md$/m);
  assert.equal(git(remote, 'rev-list', '--count', 'main'), '2');
});

test('commits are from Megamono, whoever publishes them', async (t) => {
  const { publish, git, remote, from } = fixture(t);
  const author = () =>
    git(remote, 'log', '-1', '--format=%an <%ae> %cn <%ce> %G?', 'main');
  const megamono = 'Megamono <noreply@megamono.com>';
  await publish({ push: true });
  assert.equal(author(), `${megamono} ${megamono} N`);

  // Someone who has a name, and signs their own commits and tags.
  const config = join(from, '../gitconfig');
  writeFileSync(
    config,
    '[user]\nname = Someone\nemail = someone@example.com\nsigningkey = none\n[commit]\ngpgsign = true\n[tag]\ngpgsign = true\n',
  );
  writeFileSync(
    join(from, 'package.json'),
    JSON.stringify({ devDependencies: { '@megamono/plugin': '0.2.0' } }),
  );
  git(from, 'commit', '--quiet', '-am', 'rebuilt');
  process.env.GIT_CONFIG_GLOBAL = config;
  t.after(() => (process.env.GIT_CONFIG_GLOBAL = devNull));
  await publish({ push: true });
  assert.equal(git(remote, 'rev-list', '--count', 'main'), '2');
  assert.equal(author(), `${megamono} ${megamono} N`);
});

test('a build from local packages is never pushed', async (t) => {
  const { publish, git, remote } = fixture(t, 'http://127.0.0.1:4873');
  await assert.rejects(publish({ push: true }), /built from local packages/);
  assert.equal(git(remote, 'for-each-ref'), '');
});

test('uncommitted changes are never pushed', async (t) => {
  const { publish, from } = fixture(t);
  writeFileSync(join(from, 'README.md'), 'two\n');
  await assert.rejects(publish({ push: true }), /uncommitted changes/);
});
