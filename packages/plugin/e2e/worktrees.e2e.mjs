/**
 * `megamono worktree` and `megamono cache` from packed packages, in a repository
 * with a remote, a main checkout and worktrees. Everything has its own home
 * folder, because these commands delete things and Nx's cache is in there.
 */
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  appendFileSync,
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { resolveConsumerNpmCli } from '../../../tools/consumer-npm.mjs';

const workspace = resolve(import.meta.dirname, '../../..');
const require = createRequire(join(workspace, 'package.json'));
const base = realpathSync(mkdtempSync(join(tmpdir(), 'megamono-wt-e2e-')));
const root = join(base, 'shop');
const home = join(base, 'home');
const temporary = join(base, 'tmp');
const bin = join(base, 'bin');
const npmCli = resolveConsumerNpmCli();
const SECRET = 'do-not-print-this-value';

const env = {
  ...Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !/^(?:NX_|GIT_)/.test(key)),
  ),
  PATH: `${bin}:${process.env.PATH}`,
  HOME: home,
  TMPDIR: temporary,
  GIT_CONFIG_GLOBAL: join(base, 'gitconfig'),
  GIT_CONFIG_NOSYSTEM: '1',
  CI: 'false',
  NX_DAEMON: 'false',
  NX_NO_CLOUD: 'true',
  npm_config_cache: process.env.MEGAMONO_NPM_CACHE ?? join(base, 'npm-cache'),
  npm_config_legacy_peer_deps: 'true',
  npm_config_ignore_scripts: 'true',
  npm_config_audit: 'false',
  npm_config_fund: 'false',
};
const execute = (file, args, cwd = root, extra = {}) =>
  execFileSync(file, args, {
    cwd,
    env: { ...env, ...extra },
    encoding: 'utf8',
    timeout: 900_000,
    maxBuffer: 64_000_000,
    stdio: 'pipe',
  });
const npm = (args, cwd = root) =>
  execute(process.execPath, [npmCli, ...args], cwd);
const git = (args, cwd = root) => execute('git', args, cwd);
const nx = (args, cwd, extra) =>
  execute(
    process.execPath,
    [join(cwd, 'node_modules/nx/dist/bin/nx.js'), ...args],
    cwd,
    extra,
  );
const put = (path, value, folder = root) => {
  mkdirSync(dirname(join(folder, path)), { recursive: true });
  writeFileSync(
    join(folder, path),
    typeof value === 'string' ? value : `${JSON.stringify(value, null, 2)}\n`,
  );
};
const commit = (message, cwd = root) => {
  git(['add', '-A'], cwd);
  git(['commit', '-q', '-m', message], cwd);
};

function megamono(args, cwd = root, extra = {}) {
  const { status, stdout, stderr } = spawnSync(
    process.execPath,
    [join(root, 'node_modules/@megamono/cli/dist/bin.js'), ...args],
    {
      cwd,
      env: { ...env, ...extra },
      encoding: 'utf8',
      timeout: 900_000,
      maxBuffer: 64_000_000,
    },
  );
  assert.ok(!`${stdout}${stderr}`.includes(SECRET), 'a value was printed');
  return { status, stdout, stderr, output: `${stdout}\n${stderr}` };
}
/** The JSON has to be all there is on stdout. */
function json(args, cwd, extra) {
  const { status, stdout, output } = megamono([...args, '--json'], cwd, extra);
  try {
    return { exit: status, ...JSON.parse(stdout) };
  } catch {
    throw new Error(`megamono ${args.join(' ')} printed no JSON:\n${output}`);
  }
}

/** Every file, folder and link in a folder, with its size and times. */
function snapshot(folder, skip = []) {
  const entries = {};
  const visit = (path) => {
    for (const name of readdirSync(join(folder, path)).sort()) {
      if (skip.includes(name)) continue;
      const entry = join(path, name);
      const stats = lstatSync(join(folder, entry));
      entries[entry] = stats.isDirectory()
        ? `${stats.mode}`
        : `${stats.mode} ${stats.mtimeMs} ${stats.size}`;
      if (stats.isDirectory()) visit(entry);
    }
  };
  visit('');
  return entries;
}
const isAlive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const reasons = ({ refused }) =>
  refused.flatMap((entry) => entry.reasons.map(({ code }) => code));
const step = (name) => console.log(`- ${name}`);

try {
  for (const folder of [root, home, temporary, bin]) mkdirSync(folder);
  assert.notEqual(realpathSync(homedir()), home);
  writeFileSync(
    join(base, 'gitconfig'),
    '[user]\n\tname = Fixture\n\temail = fixture@example.com\n[commit]\n\tgpgsign = false\n[init]\n\tdefaultBranch = main\n',
  );
  writeFileSync(
    join(bin, 'npm'),
    `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(npmCli)} "$@"\n`,
    { mode: 0o755 },
  );

  step('a repository with a remote');
  const packed = Object.fromEntries(
    ['plugin', 'cli'].map((name) => [
      `@megamono/${name}`,
      `file:${join(
        base,
        JSON.parse(
          npm(
            ['pack', '--ignore-scripts', '--json', '--pack-destination', base],
            join(workspace, 'packages', name),
          ),
        )[0].filename,
      )}`,
    ]),
  );
  put('package.json', {
    name: '@fixture/shop',
    private: true,
    packageManager: `npm@${npm(['--version'], base).trim()}`,
    scripts: { dev: 'echo dev' },
    devDependencies: {
      ...packed,
      ...Object.fromEntries(
        ['nx', '@nx/devkit', '@nx/js', 'typescript'].map((name) => [
          name,
          require(`${name}/package.json`).version,
        ]),
      ),
    },
  });
  put('.gitignore', 'node_modules\n.nx\n.env.local\ndist\n');
  put('nx.json', { defaultBase: 'main' });
  put('megamono.json', {
    version: 1,
    conventions: {},
    worktrees: { copy: ['.env.local', 'apps/api/.env.local', 'missing.txt'] },
  });
  put('apps/api/project.json', {
    name: 'api',
    targets: {
      make: {
        command:
          "node -e \"require('fs').mkdirSync('dist',{recursive:true});require('fs').writeFileSync('dist/api.txt','made')\"",
        cache: true,
        inputs: ['{projectRoot}/src/**/*'],
        outputs: ['{workspaceRoot}/dist'],
      },
    },
  });
  put('apps/api/src/index.txt', 'api\n');
  put('apps/api/env.contract.json', {
    files: ['.env.local'],
    variables: {
      DATABASE_URL: { required: true, secret: true },
      SESSION_KEY: { required: true, secret: true },
    },
  });
  npm(['install']);
  git(['init', '-q', '-b', 'main']);
  commit('Start');
  git(['init', '-q', '--bare', join(base, 'remote.git')], base);
  git(['remote', 'add', 'origin', join(base, 'remote.git')]);
  git(['push', '-q', '-u', 'origin', 'main']);
  put('.env.local', `TOKEN=${SECRET}\n`);
  put('apps/api/.env.local', `SESSION_KEY=${SECRET}\n`);

  step('worktree add makes one that is ready to use');
  const added = megamono(['worktree', 'add', 'feat/one']);
  assert.equal(added.status, 0, added.output);
  console.log(added.stdout);
  const one = join(base, 'shop.worktrees/feat/one');
  assert.match(added.stdout, /Shared by every checkout of this repository/);
  assert.match(added.stdout, /DATABASE_URL to apps\/api\/\.env\.local/);
  assert.match(added.stdout, /npm run dev/);
  assert.equal(git(['branch', '--show-current'], one).trim(), 'feat/one');
  for (const path of ['.env.local', 'apps/api/.env.local'])
    assert.equal(
      readFileSync(join(one, path), 'utf8'),
      readFileSync(join(root, path), 'utf8'),
    );
  assert.ok(existsSync(join(one, 'node_modules/nx/package.json')));
  const second = json(['worktree', 'add', 'two']);
  assert.equal(second.exit, 0, JSON.stringify(second));
  assert.equal(second.status, 'ok');
  assert.equal(second.setup.created, 'new-branch');
  assert.equal(second.setup.base, 'origin/main');
  assert.deepEqual(second.setup.notCopied, [
    { path: 'missing.txt', why: "it isn't in the main checkout" },
  ]);
  const two = join(base, 'shop.worktrees/two');
  assert.equal(second.setup.path, two);

  step('setup again changes nothing, and never overwrites');
  put('.env.local', 'TOKEN=changed-here\n', two);
  const before = { two: snapshot(two), home: snapshot(home) };
  const again = json(['worktree', 'setup', two]);
  assert.equal(again.exit, 0, JSON.stringify(again));
  assert.equal(again.setup.install.status, 'up-to-date');
  assert.deepEqual(again.setup.copied, []);
  assert.deepEqual({ two: snapshot(two), home: snapshot(home) }, before);

  step('a task run in one worktree is a hit in the other');
  assert.match(
    nx(['run', 'api:make'], one),
    /0\/1 hit|1 succeeded\b(?!, 1 cached)/,
  );
  assert.match(nx(['run', 'api:make'], two), /1\/1 hit/);
  assert.equal(readFileSync(join(two, 'dist/api.txt'), 'utf8'), 'made');
  const statuses = [root, one, two].map((folder) =>
    json(['cache', 'status'], folder),
  );
  for (const status of statuses) {
    assert.equal(status.exit, 0, JSON.stringify(status));
    assert.equal(status.location.shared, true);
    assert.equal(status.location.cache, statuses[0].location.cache);
    assert.equal(status.size.entries, 1);
  }
  const { cache } = statuses[0].location;
  assert.ok(cache.startsWith(join(home, '.nx')), cache);

  step('cache verify finds a result without files, and changes nothing');
  assert.equal(json(['cache', 'verify']).exit, 0);
  const [hash] = readdirSync(cache).filter((name) => /^\d+$/.test(name));
  const kept = join(base, 'kept');
  execute('mv', [join(cache, hash), kept]);
  const homeBefore = snapshot(home);
  const broken = json(['cache', 'verify']);
  // This Nx sees it, and runs the task again.
  assert.equal(broken.exit, 0);
  assert.deepEqual(
    broken.check.missing.map(({ hash, runsAgain }) => [hash, runsAgain]),
    [[hash, true]],
  );
  assert.deepEqual(snapshot(home), homeBefore);
  execute('mv', [kept, join(cache, hash)]);

  step('status says what gives a checkout its own cache');
  put('nx.json', { defaultBase: 'main', cacheDirectory: '.nx/cache' }, two);
  const set = json(['cache', 'status'], two);
  assert.equal(set.exit, 1);
  assert.equal(set.location.shared, false);
  assert.deepEqual(
    set.findings.map(({ id }) => id),
    ['nx-cache-directory-set'],
  );
  const notReady = json(['worktree', 'setup'], two);
  assert.equal(notReady.exit, 1, JSON.stringify(notReady));
  assert.match(notReady.error.message, /doesn't share Nx's cache/);
  git(['checkout', '-q', '--', 'nx.json'], two);
  put('.env', 'NX_CACHE_DIRECTORY=/somewhere/else\n', two);
  git(['add', '.env'], two);
  const byEnv = json(['cache', 'status'], two);
  assert.deepEqual(
    byEnv.findings.map(({ id, source, committed }) => [id, source, committed]),
    [['nx-cache-env-set', '.env', true]],
  );
  git(['rm', '-q', '-f', '.env'], two);

  step('a home folder that cannot be written to');
  const readOnly = join(base, 'read-only');
  mkdirSync(readOnly);
  chmodSync(readOnly, 0o500);
  const fallback = json(['cache', 'status'], root, { HOME: readOnly });
  assert.deepEqual(
    fallback.findings.map(({ id }) => id),
    ['nx-cache-fallback'],
  );
  assert.equal(fallback.exit, 1);

  step('remove leaves work alone');
  put('apps/api/src/more.txt', 'work\n', one);
  const dirty = json(['worktree', 'remove', 'feat/one', '--yes']);
  assert.equal(dirty.exit, 3);
  assert.deepEqual(reasons(dirty), ['uncommitted-changes']);
  commit('More', one);
  const unpushed = json(['worktree', 'remove', one, '--yes']);
  assert.equal(unpushed.exit, 3);
  assert.deepEqual(reasons(unpushed), ['unpushed-commits']);
  assert.ok(existsSync(join(one, 'apps/api/src/more.txt')));
  assert.deepEqual(reasons(json(['worktree', 'remove', 'main', '--yes'])), [
    'main-checkout',
  ]);
  assert.deepEqual(
    reasons(json(['worktree', 'remove', 'two', '--yes'], join(two, 'apps'))),
    // Its .env.local was edited above.
    ['current-folder', 'local-settings'],
  );

  step('list says what each worktree is and costs');
  git(['push', '-q', '-u', 'origin', 'feat/one'], one);
  const { worktrees } = json(['worktree', 'list']);
  assert.deepEqual(
    worktrees.map(({ branch, merged, uncommitted, unpushed: left }) => [
      branch,
      merged,
      uncommitted,
      left,
    ]),
    [
      ['main', null, 0, 0],
      ['feat/one', 'no', 0, 0],
      ['two', 'no-commits', 0, 0],
    ],
  );
  assert.ok(worktrees[1].disk.byKind.installs > 1_000_000);
  console.log(megamono(['worktree', 'list']).stdout);

  step('remove stops the daemon and deletes what the plan says');
  nx(['daemon', '--start'], one, { NX_DAEMON: 'true' });
  nx(['show', 'projects'], one, { NX_DAEMON: 'true' });
  nx(['daemon', '--start'], two, { NX_DAEMON: 'true' });
  const daemonOf = (folder) =>
    JSON.parse(
      readFileSync(
        join(folder, '.nx/workspace-data/d/server-process.json'),
        'utf8',
      ),
    );
  const [mine, other] = [one, two].map(daemonOf);
  assert.ok(isAlive(mine.processId) && isAlive(other.processId));
  const sockets = [
    join(
      dirname(dirname(mine.socketPath)),
      createHash('sha256').update(one.toLowerCase()).digest('hex').slice(0, 8),
    ),
    dirname(mine.socketPath),
  ].map((path) => join(realpathSync(dirname(path)), path.split('/').at(-1)));
  git(['merge', '-q', '--squash', 'feat/one']);
  git(['commit', '-q', '-m', 'One (#1)']);
  git(['push', '-q']);
  const planned = json(['worktree', 'prune', '--merged', '--delete-branch']);
  assert.equal(planned.exit, 0);
  assert.equal(planned.status, 'planned');
  assert.equal(planned.plan.length, 1, JSON.stringify(planned));
  const [removal] = planned.plan;
  assert.equal(removal.daemon, mine.processId);
  assert.equal(removal.merged, 'yes');
  const paths = removal.paths.map(({ path }) => path);
  assert.deepEqual(
    paths.filter((path) => !sockets.includes(path)),
    [one, join(root, '.git/worktrees/one'), dirname(one)],
  );
  assert.ok(paths.includes(sockets[1]), JSON.stringify({ paths, sockets }));
  assert.ok(paths.every((path) => existsSync(path)));
  assert.ok(isAlive(mine.processId), 'the plan stopped the daemon');
  const outside = snapshot(two, ['.nx']);
  const text = megamono([
    'worktree',
    'prune',
    '--merged',
    '--delete-branch',
    '--yes',
  ]);
  assert.equal(text.status, 0, text.output);
  console.log(text.stdout);
  assert.ok(paths.every((path) => !existsSync(path)));
  assert.ok(!isAlive(mine.processId));
  assert.ok(isAlive(other.processId), "another worktree's daemon was stopped");
  assert.deepEqual(snapshot(two, ['.nx']), outside);
  assert.equal(git(['branch', '--list', 'feat/one']).trim(), '');
  assert.ok(existsSync(join(cache, hash)), 'the shared cache lost a result');

  step('files that are only in a worktree are named');
  const edited = megamono(['worktree', 'remove', 'two', '--yes']);
  assert.equal(edited.status, 3);
  assert.match(
    edited.output,
    /\.env\.local \(differs from the one in the main/,
  );
  assert.doesNotMatch(edited.output, /changed-here/);
  assert.ok(existsSync(join(two, '.env.local')));
  put('.env.local', readFileSync(join(root, '.env.local'), 'utf8'), two);
  const last = json(['worktree', 'remove', 'two']);
  assert.deepEqual(last.plan[0].onlyHere, ['dist/']);
  assert.equal(json(['worktree', 'remove', 'two', '--yes']).status, 'applied');
  assert.ok(!existsSync(two));
  assert.ok(!isAlive(other.processId));
  assert.equal(git(['branch', '--list', 'two']).trim(), 'two');

  step('cache prune only deletes what its plan lists');
  appendFileSync(join(root, '.gitignore'), '');
  const fallbackCache = join(root, '.nx/cache');
  mkdirSync(join(fallbackCache, '123'), { recursive: true });
  const prunePlan = json(['cache', 'prune', '--fallbacks']);
  assert.equal(prunePlan.status, 'planned');
  assert.ok(existsSync(fallbackCache));
  const pruned = json(['cache', 'prune', '--fallbacks', '--yes']);
  assert.equal(pruned.exit, 0, JSON.stringify(pruned));
  assert.deepEqual(
    pruned.deleted,
    prunePlan.plan.map(({ path }) => path),
  );
  assert.ok(existsSync(join(cache, hash)));

  step(
    'doctor, health and tidy find the old cache folder, and tidy removes it',
  );
  put('.megamono/project.json', {
    name: 'megamono',
    targets: Object.fromEntries(
      ['check', 'health'].map((name) => [
        name,
        { executor: `@megamono/plugin:${name}`, cache: false },
      ]),
    ),
  });
  appendFileSync(join(root, '.gitignore'), '.megamono/health.*\n');
  commit('Add check and health');
  const healthStates = (extra) => {
    const report = join(root, '.megamono/health.json');
    rmSync(report, { force: true });
    // Its exit code is about everything else in this small repository.
    const { output } = megamono(
      ['health', '--output-style=static'],
      root,
      extra,
    );
    assert.ok(existsSync(report), output);
    return JSON.parse(readFileSync(report, 'utf8'))
      .findings.map(({ state }) => state)
      .filter((state) => state.startsWith('nx-cache'));
  };
  const nxJson = readFileSync(join(root, 'nx.json'), 'utf8');
  // This one machine can't share the cache, and that's not the repository's.
  chmodSync(readOnly, 0o500);
  assert.deepEqual(healthStates({ HOME: readOnly }), []);
  put('nx.json', { defaultBase: 'main', cacheDirectory: '.nx/cache' });
  commit('Set a cache folder');
  assert.deepEqual(healthStates(), ['nx-cache-directory-set']);
  const { results } = json(['doctor']);
  assert.ok(
    results.some(
      ({ category, id, status }) =>
        category === 'cache' &&
        id === 'nx-cache-directory-set:nx.json' &&
        status === 'warning',
    ),
    JSON.stringify(results),
  );
  const tidied = json(['tidy', '--only=cache']);
  assert.deepEqual(
    tidied.items.map(({ fix, safe }) => [fix, safe]),
    [['remove-legacy-cache-directory', true]],
  );
  const fixed = megamono(['tidy', '--only=cache', '--yes']);
  assert.equal(fixed.status, 0, fixed.output);
  assert.equal(readFileSync(join(root, 'nx.json'), 'utf8'), nxJson);
  assert.equal(json(['cache', 'status']).location.shared, true);

  step('the rules for agents name commands and options that exist');
  const { RULE_PARTS } = createRequire(join(root, 'package.json'))(
    './node_modules/@megamono/plugin/dist/lib/agents/rules.js',
  );
  const rules = RULE_PARTS.flatMap(({ lines }) => lines)
    .filter(({ id }) =>
      ['worktree-start', 'no-nx-reset', 'cache-fallback'].includes(id),
    )
    .map(({ text }) => text({}));
  assert.equal(rules.length, 3);
  const named = [
    ...rules.join('\n').matchAll(/`megamono ([a-z ]+?)(?: <(\w+)>)?`/g),
  ];
  assert.deepEqual(
    named.map(([, name]) => name),
    ['worktree add', 'worktree setup', 'cache status'],
  );
  for (const [, name, argument] of named) {
    const help = json([...name.split(' '), '--help']);
    assert.equal(help.exit, 0, name);
    assert.equal(help.name, `megamono ${name}`);
    if (argument)
      assert.ok(help.arguments.some((entry) => entry.name === argument));
  }

  console.log('Worktrees and cache: all checks passed.');
} finally {
  if (existsSync(join(base, 'read-only')))
    chmodSync(join(base, 'read-only'), 0o700);
  // A daemon ends by itself when its workspace is gone.
  rmSync(base, { recursive: true, force: true, maxRetries: 5 });
}
