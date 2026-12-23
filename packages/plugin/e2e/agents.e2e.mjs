/**
 * The Megamono sections of AGENTS.md from packed packages: Megamono's own
 * generator keeps the map current, `@nx/js:library` leaves it stale and the
 * check says so, and a hand edit or an ejected map stays as it is.
 */
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { resolveConsumerNpmCli } from '../../../tools/consumer-npm.mjs';

const workspace = resolve(import.meta.dirname, '../../..');
const require = createRequire(join(workspace, 'package.json'));
const root = realpathSync(mkdtempSync(join(tmpdir(), 'megamono-agents-')));
const npmCli = resolveConsumerNpmCli();
const env = {
  ...Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !key.startsWith('NX_')),
  ),
  CI: 'false',
  NX_DAEMON: 'false',
  NX_ISOLATE_PLUGINS: 'false',
  // The default hides what a task that passes has printed.
  NX_DEFAULT_OUTPUT_STYLE: 'static',
  npm_config_cache: process.env.MEGAMONO_NPM_CACHE ?? join(root, 'npm-cache'),
};
const execute = (file, args, cwd = root) =>
  execFileSync(file, args, {
    cwd,
    env,
    encoding: 'utf8',
    timeout: 900_000,
    maxBuffer: 16_000_000,
    stdio: 'pipe',
  });
const npm = (args, cwd = root) =>
  execute(process.execPath, [npmCli, ...args], cwd);
const git = (...args) =>
  execute('git', [
    '-c',
    'user.name=Fixture',
    '-c',
    'user.email=fixture@example.com',
    '-c',
    'commit.gpgsign=false',
    ...args,
  ]);
const commit = (message) => {
  git('add', '-A');
  git('commit', '-qm', message);
};
const text = (path) => readFileSync(join(root, path), 'utf8');
const put = (path, value) =>
  writeFileSync(
    join(root, path),
    typeof value === 'string' ? value : `${JSON.stringify(value, null, 2)}\n`,
  );

try {
  const packed = Object.fromEntries(
    ['plugin', 'nx-cloudflare'].map((name) => [
      `@megamono/${name}`,
      `file:./${
        JSON.parse(
          npm(
            ['pack', '--ignore-scripts', '--json', '--pack-destination', root],
            join(workspace, 'packages', name),
          ),
        )[0].filename
      }`,
    ]),
  );
  put('package.json', {
    name: '@fixture/source',
    private: true,
    devDependencies: {
      ...packed,
      ...Object.fromEntries(
        ['nx', '@nx/devkit', '@nx/js', '@nx/eslint', 'typescript'].map(
          (name) => [name, require(`${name}/package.json`).version],
        ),
      ),
    },
  });
  put('.gitignore', 'node_modules\nnpm-cache\n.nx\n*.tgz\n');
  put('nx.json', {});
  put('tsconfig.base.json', { compilerOptions: { baseUrl: '.', paths: {} } });
  npm([
    'install',
    '--ignore-scripts',
    '--no-audit',
    '--no-fund',
    '--legacy-peer-deps',
  ]);
  git('init', '-q', '-b', 'work');
  // CI has no default of its own, and workspace-init asks for one.
  git('config', '--local', 'init.defaultBranch', 'main');
  // The worker generator wants its own exact version here, not a tarball.
  const manifest = JSON.parse(text('package.json'));
  manifest.devDependencies['@megamono/nx-cloudflare'] = JSON.parse(
    text('node_modules/@megamono/nx-cloudflare/package.json'),
  ).version;
  put('package.json', manifest);

  const nxManifest = join(root, 'node_modules/nx/package.json');
  const nxBin = resolve(
    dirname(nxManifest),
    JSON.parse(readFileSync(nxManifest, 'utf8')).bin.nx,
  );
  const nx = (args, environment = {}) => {
    const { status, stdout, stderr } = spawnSync(
      process.execPath,
      [nxBin, ...args],
      {
        cwd: root,
        env: { ...env, ...environment },
        encoding: 'utf8',
        timeout: 900_000,
      },
    );
    return { status, output: `${stdout}\n${stderr}` };
  };
  const passes = (...args) => {
    const { status, output } = nx(args);
    assert.equal(status, 0, output);
    return output;
  };
  const fails = (...args) => {
    const { status, output } = nx(args);
    assert.notEqual(status, 0, output);
    return output;
  };
  const unchanged = () => assert.equal(git('status', '--porcelain'), '');

  passes(
    'g',
    '@megamono/plugin:workspace-init',
    '--only=docs,agents',
    '--defaultScope=acme',
    '--bootstrap',
    '--yes',
    '--interactive=false',
  );
  commit('init');
  passes('run', 'megamono:agents', '--check');
  passes('run', 'megamono:agents');
  unchanged();

  // 1. Megamono's own generator updates the map, and a dry run shows how.
  const library = [
    'g',
    '@megamono/plugin:library',
    '--name=dates',
    '--scope=acme',
    '--testRunner=none',
    '--skipInstall',
    '--interactive=false',
  ];
  const row = '| acme-dates | libs/dates | util | — | — |';
  assert.ok(passes(...library, '--yes', '--dry-run').includes(`+ ${row}`));
  unchanged();
  passes(...library, '--yes');
  assert.ok(text('AGENTS.md').includes(row));
  passes('run', 'megamono:agents', '--check');
  commit('dates');

  // A platform package finds the map in the workspace's @megamono/plugin.
  assert.match(
    passes(
      'g',
      '@megamono/nx-cloudflare:worker',
      '--name=edge',
      '--scope=acme',
      '--interactive=false',
      '--dry-run',
    ),
    /\+ \| \S*edge \| apps\/edge \|/,
  );
  unchanged();

  // 2. Another generator doesn't, and the check says what to run.
  passes(
    'g',
    '@nx/js:library',
    'libs/plain',
    '--name=plain',
    '--bundler=none',
    '--linter=none',
    '--unitTestRunner=none',
    '--no-interactive',
  );
  assert.ok(!text('AGENTS.md').includes('| plain |'));
  commit('plain');
  const finding = /agents-map-stale[^]*nx run megamono:agents/;
  assert.match(passes('run', 'megamono:check'), finding);
  assert.match(fails('run', 'megamono:check', '--ci'), finding);
  assert.match(
    fails('run', 'megamono:agents', '--check'),
    /The repository map in AGENTS\.md is out of date/,
  );
  unchanged();
  passes('run', 'megamono:agents');
  assert.ok(text('AGENTS.md').includes('| plain | libs/plain |'));
  assert.doesNotMatch(passes('run', 'megamono:check'), /agents-map/);
  commit('agents');

  // 3. A hand edit is kept, and named.
  put('AGENTS.md', text('AGENTS.md').replace('| plain |', '| plain, ours |'));
  commit('edit');
  const command = /workspace-eject --artifact=agents\.map/;
  assert.match(passes('run', 'megamono:agents'), command);
  assert.match(fails('run', 'megamono:agents', '--check'), command);
  unchanged();

  // 4. An ejected map is never mentioned.
  passes('g', '@megamono/plugin:workspace-eject', '--artifact=agents.map');
  rmSync(join(root, 'libs/plain'), { recursive: true });
  commit('eject');
  for (const args of [
    ['run', 'megamono:agents'],
    ['run', 'megamono:agents', '--check'],
    ['run', 'megamono:check'],
  ])
    assert.doesNotMatch(passes(...args), /repository map|agents-map/i);
  unchanged();

  console.log(
    'Packed agents sections stay current, report other tools’ changes, and keep edited and ejected text.',
  );
} catch (error) {
  console.error(error.stdout?.toString(), error.stderr?.toString());
  throw error;
} finally {
  if (process.env.MEGAMONO_E2E_KEEP === 'true')
    console.error(`Retained agents fixture: ${root}`);
  else rmSync(root, { recursive: true, force: true });
}
