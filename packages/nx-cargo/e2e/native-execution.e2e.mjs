import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
  rmSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { createRequire } from 'node:module';
import { setTimeout } from 'node:timers/promises';
import { resolveConsumerNpmCli } from '../../../tools/consumer-npm.mjs';

const workspace = resolve(import.meta.dirname, '../../..');
const require = createRequire(join(workspace, 'package.json'));
const root = mkdtempSync(join(tmpdir(), "megamono native & space's-"));
const npmCli = resolveConsumerNpmCli();
const env = {
  ...process.env,
  NX_DAEMON: 'false',
  NX_ISOLATE_PLUGINS: 'false',
  npm_config_cache: process.env.MEGAMONO_NPM_CACHE ?? join(root, 'npm-cache'),
};
for (const key of Object.keys(env))
  if (
    key.startsWith('NX_') &&
    !['NX_DAEMON', 'NX_ISOLATE_PLUGINS'].includes(key)
  )
    delete env[key];
const run = (file, args, cwd = root, more = {}) =>
  execFileSync(file, args, {
    cwd,
    env: { ...env, ...more },
    encoding: 'utf8',
    timeout: 180000,
    maxBuffer: 8000000,
  });
const npm = (args, cwd = root) => run(process.execPath, [npmCli, ...args], cwd);
const put = (path, value) => {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(
    join(root, path),
    typeof value === 'string' ? value : JSON.stringify(value),
  );
};
try {
  const [{ filename }] = JSON.parse(
    npm(
      ['pack', '--ignore-scripts', '--json', '--pack-destination', root],
      join(workspace, 'packages/nx-cargo'),
    ),
  );
  put('package.json', {
    private: true,
    workspaces: ['apps/*'],
    dependencies: {
      nx: require('nx/package.json').version,
      '@nx/devkit': require('@nx/devkit/package.json').version,
      '@megamono/nx-cargo': `file:./${filename}`,
    },
  });
  npm(['install', '--ignore-scripts', '--no-audit', '--no-fund']);
  put('nx.json', {
    plugins: [
      {
        plugin: '@megamono/nx-cargo',
        options: {
          buildTargetName: 'rust-build',
          testTargetName: 'rust-test',
          lintTargetName: 'rust-lint',
          tauriTargetName: 'tauri-build',
          locked: true,
          allTargets: true,
          denyWarnings: true,
        },
      },
    ],
  });
  put('apps/desktop space/package.json', {
    name: 'desktop',
    private: true,
    scripts: { tauri: 'node -e "process.exit(0)"' },
    devDependencies: { '@tauri-apps/cli': '0.0.0' },
  });
  put(
    'apps/desktop space/src-tauri/Cargo.toml',
    '[package]\nname="desktop"\nversion="0.1.0"\nedition="2021"\n',
  );
  put('apps/desktop space/src-tauri/tauri.conf.json', '{}');
  put(
    'apps/desktop space/src-tauri/src/lib.rs',
    '#[test]\nfn works() { assert_eq!(2 + 2, 4); }\n',
  );
  // This checks the local Node launcher, not a real signed Tauri bundle.
  put('apps/desktop space/node_modules/@tauri-apps/cli/package.json', {
    name: '@tauri-apps/cli',
    version: '0.0.0',
    bin: { tauri: 'tauri.cjs' },
  });
  put(
    'apps/desktop space/node_modules/@tauri-apps/cli/tauri.cjs',
    `require('node:fs').writeFileSync('tauri-args.json', JSON.stringify(process.argv.slice(2)));`,
  );
  run('cargo', [
    'generate-lockfile',
    '--manifest-path',
    'apps/desktop space/src-tauri/Cargo.toml',
  ]);
  const nxPackage = join(root, 'node_modules/nx/package.json');
  const nxBin = resolve(
    dirname(nxPackage),
    JSON.parse(readFileSync(nxPackage, 'utf8')).bin.nx,
  );
  const nx = (args, more) =>
    run(process.execPath, [nxBin, ...args], root, more);
  const project = JSON.parse(nx(['show', 'project', 'desktop', '--json']));
  assert.equal(project.root, 'apps/desktop space');
  assert(project.targets.tauri, 'Existing npm target must remain');
  for (const name of ['rust-build', 'rust-test', 'rust-lint', 'tauri-build']) {
    // A pass is cached, and what was built isn't.
    assert.equal(
      project.targets[name].cache,
      ['rust-test', 'rust-lint'].includes(name),
      name,
    );
    nx(['run', `desktop:${name}`]);
  }
  const fromCache = (target, more) =>
    /\[(?:local cache|existing outputs match)/.test(
      nx(['run', `desktop:${target}`, '--output-style=static'], more),
    );
  // The stand-in Tauri command wrote a file into the project.
  nx(['run-many', '-t', 'rust-test', 'rust-lint']);
  rmSync(join(root, '.nx/cargo'), { recursive: true });
  for (const target of ['rust-test', 'rust-lint'])
    assert.equal(fromCache(target), true, `${target} should be a hit`);
  assert.equal(
    existsSync(join(root, '.nx/cargo')),
    false,
    'A hit has no build files to restore.',
  );
  assert.equal(fromCache('rust-build'), false);
  const lockfile = join(root, 'apps/desktop space/src-tauri/Cargo.lock');
  const locked = readFileSync(lockfile, 'utf8');
  writeFileSync(lockfile, `${locked}\n# changed\n`);
  assert.equal(fromCache('rust-test'), false, 'Cargo.lock is an input.');
  writeFileSync(lockfile, locked);
  assert.equal(fromCache('rust-test'), true);
  // Rust's own settings go in through a command that Nx runs.
  assert.equal(fromCache('rust-test', { RUSTFLAGS: '--cfg changed' }), false);
  assert.equal(fromCache('rust-test'), true);

  // The same commands as an Nx before 23.2 runs them. On Windows that one
  // breaks quotes, and Node puts an argument in quotes in the same way.
  const { NEVER_THE_SAME } = require(
    join(root, 'node_modules/@megamono/nx-cargo/dist/lib/result-cache.js'),
  );
  const { runtime: state } = project.targets['rust-test'].inputs.find(
    ({ runtime }) => runtime?.includes('print-rust-state'),
  );
  const windows = process.platform === 'win32';
  const withoutPath = Object.fromEntries(
    Object.entries(env).filter(([name]) => name.toUpperCase() !== 'PATH'),
  );
  const answer = (command, from) => {
    const { status, stdout, stderr } = spawnSync(
      windows ? (process.env.ComSpec ?? 'cmd.exe') : '/bin/sh',
      [windows ? '/C' : '-c', command],
      { cwd: root, env: from, encoding: 'utf8' },
    );
    assert.equal(status, 0, stderr);
    return stdout.trim();
  };
  const now = answer(state, env);
  assert.match(now, /^[0-9a-f]{64}$/);
  assert.equal(answer(state, env), now);
  assert.notEqual(answer(state, { ...env, RUSTFLAGS: '--cfg changed' }), now);
  assert.match(answer(NEVER_THE_SAME.runtime, env), /[0-9]{13}/);
  assert.notEqual(
    answer(NEVER_THE_SAME.runtime, env),
    answer(NEVER_THE_SAME.runtime, env),
  );
  // Without node, the shell has to answer, and never the same.
  const noNode = { ...withoutPath, PATH: join(root, 'no-tools') };
  for (const command of [state, NEVER_THE_SAME.runtime]) {
    const before = answer(command, noNode);
    // The clock of cmd counts in hundredths of a second. Two runs of Nx are
    // further apart than that.
    await setTimeout(100);
    assert.notEqual(answer(command, noNode), before, command);
  }

  const names = JSON.parse(nx(['show', 'projects', '--json']));
  assert.equal(names.filter((name) => name === 'desktop').length, 1);
  assert.deepEqual(
    JSON.parse(
      readFileSync(join(root, 'apps/desktop space/tauri-args.json'), 'utf8'),
    ),
    [
      'build',
      '--ci',
      '--',
      '--package',
      'desktop',
      '--target-dir',
      '../../.nx/cargo/desktop',
    ],
  );
  // A deleted source file belongs to its own project, and to no other.
  put('apps/web/project.json', { name: 'web', targets: {} });
  put('apps/desktop space/src-tauri/src/old.rs', '');
  put('.gitignore', 'node_modules\n.nx\nnpm-cache\n*.tgz\n');
  const git = (...args) =>
    run('git', [
      ...['-c', 'user.name=e2e', '-c', 'user.email=e2e@example.com'],
      ...['-c', 'core.autocrlf=false', '-c', 'commit.gpgsign=false'],
      ...args,
    ]);
  git('init', '-q');
  git('add', '-A');
  git('commit', '-qm', 'before');
  rmSync(join(root, 'apps/desktop space/src-tauri/src/old.rs'));
  assert.deepEqual(
    JSON.parse(
      nx(['show', 'projects', '--affected', '--uncommitted', '--json']),
    ),
    ['desktop'],
  );
  put('apps/desktop space/src-tauri/src/lib.rs', 'fn unused() {}\n');
  assert.throws(
    () => nx(['run', 'desktop:rust-lint']),
    /failed|non-zero|Command failed/,
  );
  console.log(
    `Packed Cargo build/test/strict lint and local Tauri argv passed on ${process.platform}; signed Tauri outputs not qualified.`,
  );
} finally {
  rmSync(root, { recursive: true, force: true });
}
