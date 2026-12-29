/**
 * `megamono doctor` from packed packages, with fake toolchains on PATH: in an
 * adopted repository, a subfolder, a worktree, with fewer plugins, and where
 * nobody uses Megamono. Nothing may change, and nothing may use the network.
 * `megamono explain` makes the same promises, so it runs here too.
 */
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  chmodSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { resolveConsumerNpmCli } from '../../../tools/consumer-npm.mjs';

const workspace = resolve(import.meta.dirname, '../../..');
const require = createRequire(join(workspace, 'package.json'));
const base = realpathSync(mkdtempSync(join(tmpdir(), 'megamono-doctor-e2e-')));
const root = join(base, 'repo');
const home = join(base, 'home');
const temporary = join(base, 'tmp');
const bin = join(base, 'bin');
const npmCli = resolveConsumerNpmCli();
// The newest release fixes security problems, so what this machine runs can
// need fixing from one day to the next. Everything here sees this one instead.
const { RUNTIME_POLICY } = require(
  join(workspace, 'packages/plugin/dist/lib/workspace-runtime.js'),
);
const node = RUNTIME_POLICY.node.recommended;
const nodeVersion = join(base, 'node-version.cjs');
const SECRET = 'do-not-print-this-value';
const installEnv = {
  ...Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !key.startsWith('NX_')),
  ),
  CI: 'false',
  NX_DAEMON: 'false',
  NODE_OPTIONS: `--require=${nodeVersion}`,
  npm_config_cache: process.env.MEGAMONO_NPM_CACHE ?? join(base, 'npm-cache'),
};
const execute = (file, args, cwd = root) =>
  execFileSync(file, args, {
    cwd,
    env: installEnv,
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
    '-c',
    'core.fsmonitor=false',
    ...args,
  ]);
const put = (path, value, folder = root) => {
  mkdirSync(dirname(join(folder, path)), { recursive: true });
  writeFileSync(
    join(folder, path),
    typeof value === 'string' ? value : `${JSON.stringify(value, null, 2)}\n`,
  );
};

/** Every file, folder and link outside node_modules, including .git and .nx. */
function snapshot(folder) {
  const entries = {};
  const visit = (path) => {
    for (const name of readdirSync(join(folder, path)).sort()) {
      const entry = join(path, name);
      const { mode, mtimeMs, size } = lstatSync(join(folder, entry));
      entries[entry] = `${mode} ${mtimeMs} ${size}`;
      if (
        name !== 'node_modules' &&
        lstatSync(join(folder, entry)).isDirectory()
      )
        visit(entry);
    }
  };
  visit('');
  return entries;
}

/** The system's own way to run a program with no network, when there is one. */
function withoutNetwork() {
  if (process.platform === 'darwin')
    return ['sandbox-exec', '-p', '(version 1)(allow default)(deny network*)'];
  const { uid, gid } = { uid: process.getuid(), gid: process.getgid() };
  const command = [
    ...['sudo', '-n', '--preserve-env', 'unshare', '--net', '--', 'setpriv'],
    ...[`--reuid=${uid}`, `--regid=${gid}`, '--clear-groups', '--'],
  ];
  if (spawnSync(command[0], [...command.slice(1), 'true']).status === 0)
    return command;
  // Developers may not have sudo. The guard below still records every attempt.
  assert.ok(!process.env.GITHUB_ACTIONS, 'CI must run this without a network');
  return [];
}
const isolated = withoutNetwork();

const attempts = join(base, 'network-attempts');
const guard = join(base, 'guard.cjs');
function megamono(args, cwd = root, extra = {}, sandbox = isolated) {
  const env = {
    PATH: bin,
    HOME: home,
    TMPDIR: temporary,
    NODE_OPTIONS: `--require=${nodeVersion} --require=${guard}`,
    ...extra,
  };
  // sudo resets PATH and more, so set everything after it.
  const command = [
    ...sandbox,
    '/usr/bin/env',
    '-i',
    ...Object.entries(env).map(([name, value]) => `${name}=${value}`),
    process.execPath,
    cli,
    ...args,
  ];
  const { status, stdout, stderr } = spawnSync(command[0], command.slice(1), {
    cwd,
    encoding: 'utf8',
    timeout: 300_000,
  });
  assert.ok(!`${stdout}${stderr}`.includes(SECRET), 'a value was printed');
  return { status, stdout, stderr, output: `${stdout}\n${stderr}` };
}
const doctor = (args = [], cwd = root, extra = {}) =>
  megamono(['doctor', ...args], cwd, extra);
function report(args = [], cwd = root, extra = {}) {
  const { status, stdout, output } = doctor(['--json', ...args], cwd, extra);
  assert.ok(stdout.startsWith('{'), output);
  return { exit: status, ...JSON.parse(stdout) };
}
const ids = ({ results }) => results.map(({ id }) => id);
const find = ({ results }, id) => results.find((result) => result.id === id);
/** What a tool says to `--version`. It fails at anything else. */
const says = (text) =>
  `case "$*" in *version*) echo "${text}";; *) exit 1;; esac`;
function tool(name, body) {
  writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
}
let cli;

try {
  for (const folder of [root, home, temporary, bin]) mkdirSync(folder);
  writeFileSync(
    nodeVersion,
    `Object.defineProperty(process, 'version', { value: 'v${node}' });\n`,
  );
  writeFileSync(
    guard,
    `const { appendFileSync } = require('node:fs');
const { Socket, isIP } = require('node:net');
const connect = Socket.prototype.connect;
Socket.prototype.connect = function (...args) {
  const [options] = Array.isArray(args[0]) ? args[0] : args;
  const host = options?.host;
  if (host && !/^(127\\.|::1$|localhost$)/.test(host))
    appendFileSync(${JSON.stringify(attempts)}, host + '\\n');
  return connect.apply(this, args);
};
`,
  );

  const nxPlugins = readdirSync(join(workspace, 'packages')).filter((name) =>
    name.startsWith('nx-'),
  );
  const packed = Object.fromEntries(
    ['plugin', 'cli', ...nxPlugins].map((name) => [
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
  const npmVersion = npm(['--version']).trim();
  put('package.json', {
    name: '@fixture/source',
    private: true,
    packageManager: `npm@${npmVersion}`,
    engines: { node: '>=22' },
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
  put('.gitignore', 'node_modules\n.nx\n.env*\n');
  put('nx.json', {});
  put('tsconfig.base.json', { compilerOptions: { baseUrl: '.', paths: {} } });
  npm([
    'install',
    '--ignore-scripts',
    '--no-audit',
    '--no-fund',
    '--legacy-peer-deps',
  ]);
  cli = join(root, 'node_modules/@megamono/cli/dist/bin.js');
  git('init', '-q', '-b', 'main');

  const installed = createRequire(join(root, 'package.json'));
  assert.deepEqual(
    ['nx-apple', 'nx-cargo', 'nx-laravel'].map((name) =>
      installed(`@megamono/${name}`).doctorChecks.map(({ id }) => id),
    ),
    [['apple'], ['rust'], ['php', 'laravel-rust', 'laravel-go']],
  );

  symlinkSync(
    execFileSync('/bin/sh', ['-c', 'command -v git'], {
      encoding: 'utf8',
    }).trim(),
    join(bin, 'git'),
  );
  tool('npm', `echo ${npmVersion}`);

  // Before anyone adopts Megamono.
  const early = doctor();
  assert.equal(early.status, 0, early.output);
  assert.match(early.output, /doesn't use Megamono yet\. megamono adopt shows/);

  execute(process.execPath, [
    join(root, 'node_modules/nx', json('node_modules/nx/package.json').bin.nx),
    'g',
    '@megamono/plugin:workspace-init',
    '--only=docs,agents,lint,skills,health',
    '--bootstrap',
    '--yes',
    '--interactive=false',
  ]);
  put('.nvmrc', `${node}\n`);
  // A new workspace needs nothing.
  const fresh = doctor();
  assert.equal(fresh.status, 0, fresh.output);
  assert.match(fresh.output, /Nothing needs fixing/);
  console.log(fresh.stdout);

  const app = (name, platform) => ({
    name,
    projectType: 'application',
    tags: [
      'type:app',
      'scope:shop',
      `platform:${platform}`,
      'visibility:internal',
    ],
  });
  put('apps/web/project.json', app('web', 'web'));
  put('apps/web/env.contract.json', {
    files: ['.env.local'],
    variables: {
      DATABASE_URL: { required: true, secret: true },
      SESSION_KEY: { required: true, secret: true },
    },
  });
  put('apps/web/.env.local', `SESSION_KEY=${SECRET}\n`);
  put('apps/phone/project.json', app('phone', 'apple'));
  put(
    'apps/phone/Package.swift',
    '// swift-tools-version: 6.0\nimport PackageDescription\n',
  );
  // Nx only knows this one from the Apple plugin.
  put(
    'packages/kit/Package.swift',
    '// swift-tools-version: 6.0\nimport PackageDescription\nlet package = Package(name: "Kit", dependencies: [.package(path: "../../apps/phone")])\n',
  );
  put('apps/sync/project.json', app('sync', 'rust'));
  put(
    'apps/sync/Cargo.toml',
    '[package]\nname = "sync"\nversion = "0.1.0"\nrust-version = "1.99"\n',
  );
  put('apps/api/project.json', app('api', 'php'));
  put('apps/api/composer.json', {
    name: 'shop/api',
    require: { php: '^8.4' },
  });
  put('apps/edge/project.json', app('edge', 'go'));
  put('apps/edge/go.mod', 'module shop/edge\n\ngo 1.25.0\n');
  put('apps/embed/project.json', {
    ...app('embed', 'python'),
    implicitDependencies: ['edge'],
  });
  put(
    'apps/embed/pyproject.toml',
    '[project]\nname = "embed"\nrequires-python = ">=3.12"\n',
  );
  // Nx runs a repository's own plugins. Doctor must not.
  const ran = join(base, 'local-plugin-ran');
  put(
    'tools/local-plugin.js',
    `require('node:fs').writeFileSync(${JSON.stringify(ran)}, '');\nmodule.exports = {};\n`,
  );
  const plugins = [
    '@megamono/nx-apple',
    '@megamono/nx-cargo',
    '@megamono/nx-laravel',
    './tools/local-plugin.js',
  ];
  const withPlugins = (names) =>
    put('nx.json', { ...json('nx.json'), plugins: names });
  withPlugins(plugins);
  git('add', '-A');
  git('commit', '-qm', 'start');

  const developer = join(base, 'developer');
  mkdirSync(developer);
  tool('xcode-select', `echo ${developer}`);
  // SwiftPM runs Package.swift, and Git runs what core.fsmonitor names.
  const evaluated = join(base, 'project-code-ran');
  tool(
    'swift',
    `[ "$1" = package ] && echo swift >> "${evaluated}"\n${says('Apple Swift version 6.2')}`,
  );
  const monitor = join(base, 'fsmonitor.sh');
  writeFileSync(monitor, `#!/bin/sh\necho git >> "${evaluated}"\n`, {
    mode: 0o755,
  });
  git('config', 'core.fsmonitor', monitor);
  tool('cargo', says('cargo 1.95.0 (abc 2026-01-01)'));
  tool('rustc', says('rustc 1.95.0 (abc 2026-01-01)'));
  tool('rustup', 'echo stable');
  tool('php', says('PHP 8.4.1 (cli)'));
  tool('composer', says('Composer version 2.9.0'));
  tool('go', says('go version go1.27.3 linux/amd64'));
  tool('brew', 'exit 1');

  // Read-only, for Git and Nx too.
  chmodSync(root, 0o755);
  execute('chmod', ['-R', 'a-w', root], base);
  const before = snapshot(root);
  const text = doctor();
  const full = report();
  assert.equal(text.status, 1, text.output);
  console.log(text.stdout);
  assert.equal(full.exit, 1);
  assert.equal(full.complete, true, text.output);
  const apple = process.platform === 'darwin' ? ['swift'] : [];
  assert.deepEqual(
    ids(full).filter((id) => !id.startsWith('port:')),
    [
      'node',
      'npm',
      ...apple,
      ...[
        'cargo',
        'rustc',
        'php',
        'composer',
        'go',
        'uv',
        'env:apps/web',
        'nx-cache',
      ],
    ],
  );
  assert.equal(
    full.notes.some(({ id }) => id === 'xcode'),
    process.platform !== 'darwin',
  );
  for (const [id, line, fix] of [
    ['uv', 'missing  uv  needed by: embed', 'brew install uv'],
    ['rustc', 'version  rustc 1.95.0 < 1.99  needed by: sync', 'rustup update'],
    [
      'env:apps/web',
      'missing  env  apps/web: DATABASE_URL',
      'add it to apps/web/.env.local (see env.contract.json)',
    ],
  ]) {
    assert.ok(text.stdout.includes(`  ${line}\n           → ${fix}`), id);
    const { commands, note } = find(full, id).fix;
    assert.equal(commands[0] ?? note, fix);
  }
  // Both outputs say the same.
  for (const { message, fix } of full.results) {
    assert.ok(text.stdout.includes(message), message);
    for (const command of fix?.commands ?? [])
      assert.ok(text.stdout.includes(command), command);
  }
  assert.match(text.stdout, /\n3 to fix\. Run megamono doctor again/);
  assert.equal(full.summary.toFix, 3);

  // A subfolder is the same repository.
  assert.deepEqual(report([], join(root, 'apps/web')), full);
  // One project, with what it depends on.
  const embed = report(['--project=embed']);
  assert.deepEqual(ids(embed), ['node', 'npm', 'go', 'uv']);
  assert.equal(report(['--project=nope']).exit, 2);
  const kit = report(['--project=Kit']);
  const swift =
    kit.results.find(({ id }) => id === 'swift') ??
    kit.notes.find(({ id }) => id === 'xcode');
  assert.deepEqual([...swift.neededBy].sort(), ['Kit', 'phone']);

  assert.deepEqual(snapshot(root), before, 'doctor changed the repository');
  assert.ok(!existsSync(attempts), 'doctor used the network');
  assert.ok(!existsSync(ran), "doctor ran the repository's own plugin");
  assert.deepEqual(readdirSync(home), [], 'doctor wrote to the home folder');
  assert.deepEqual(readdirSync(temporary), [], 'doctor left files behind');
  execute('chmod', ['-R', 'u+w', root], base);

  // Without cargo, Nx can't list crates, and doctor still says what's missing.
  rmSync(join(bin, 'cargo'));
  rmSync(join(bin, 'rustc'));
  assert.deepEqual(find(report(), 'cargo').neededBy, ['sync']);
  assert.ok(!existsSync(evaluated), 'doctor ran code from the repository');

  // With only some plugins, and without the Apple project.
  withPlugins(['@megamono/nx-cargo']);
  rmSync(join(root, 'apps/phone'), { recursive: true });
  const fewer = report();
  assert.deepEqual(find(fewer, 'php').status, 'ok');
  assert.ok(!/xcode|swift/i.test(JSON.stringify(fewer)));

  // Without cargo, Nx leaves the crates out and still succeeds. Explain says so.
  const explain = (...args) => megamono(['explain', ...args]);
  const partial = explain('web', '--json');
  assert.equal(partial.status, 0, partial.output);
  assert.match(
    JSON.parse(partial.stdout).graphWarnings[0],
    /^@megamono\/nx-cargo: cargo metadata failed for apps\/sync\/Cargo\.toml/,
  );
  assert.match(explain('web').stdout, /^Incomplete {4}Nx couldn't read/m);

  // Every plugin, with a config that it can't read. Either explain says that the
  // answer is incomplete, and why, or Nx stops and there's no answer.
  const usualSwift = readFileSync(join(bin, 'swift'), 'utf8');
  tool('cargo', 'echo "error: this is why" >&2; echo "  | quoted" >&2; exit 1');
  const recordings = join(
    import.meta.dirname,
    '../../nx-apple/e2e/recordings/swift-errors.json',
  );
  const recorded = JSON.parse(readFileSync(recordings, 'utf8')).errors[
    'unknown-name'
  ];
  tool(
    'swift',
    `/bin/cat >&2 <<'EOF'\n${recorded.slice(recorded.indexOf('\n') + 1)}\nEOF\nexit 1`,
  );
  const unreadable = {
    'nx-apple': [
      'apps/broken/Package.swift',
      "swift package dump-package failed for apps/broken/Package.swift: Package.swift:4:9: error: cannot find 'X' in scope",
    ],
    'nx-cargo': [
      'apps/broken/Cargo.toml',
      'cargo metadata failed for apps/broken/Cargo.toml: error: this is why',
    ],
    'nx-cloudflare': [
      'apps/broken/wrangler.jsonc',
      'Cannot parse apps/broken/wrangler.jsonc: ',
    ],
    'nx-extension': [
      'apps/broken/manifest.json',
      'Invalid JSON in apps/broken/manifest.json at line 1, column 11.',
    ],
    'nx-laravel': ['apps/broken/composer.json'],
    'nx-nativephp': ['apps/broken/composer.json'],
    'nx-render': ['render.yaml', 'Cannot parse render.yaml at line '],
  };
  assert.deepEqual(Object.keys(unreadable), nxPlugins, 'a plugin is missing');
  for (const [name, [path, warning]] of Object.entries(unreadable)) {
    withPlugins([`@megamono/${name}`]);
    rmSync(join(root, 'apps/sync/Cargo.toml'), { force: true });
    rmSync(join(root, 'packages/kit'), { recursive: true, force: true });
    put('apps/broken/project.json', app('broken', 'node'));
    assert.deepEqual(
      JSON.parse(explain('web', '--json').stdout).graphWarnings,
      [],
    );
    put(path, '{ "name": do-not-print');
    const answer = explain('web', '--json');
    const { graphWarnings, error } = JSON.parse(answer.stdout);
    if (warning) {
      assert.equal(answer.status, 0, answer.output);
      assert.equal(graphWarnings.length, 1, answer.output);
      assert.ok(
        graphWarnings[0].startsWith(`@megamono/${name}: ${warning}`),
        graphWarnings[0],
      );
      assert.ok(!answer.output.includes('do-not-print'), answer.output);
      assert.match(explain('web').stdout, /^Incomplete {4}Nx couldn't read/m);
      // It may be the project that was left out, so explain can't say it isn't.
      const unknown = explain('elsewhere', '--json');
      assert.equal(unknown.status, 2, unknown.output);
      assert.deepEqual(
        JSON.parse(unknown.stdout).graphWarnings,
        graphWarnings,
        unknown.output,
      );
    } else {
      assert.equal(answer.status, 1, answer.output);
      assert.equal(error.code, 'failed');
    }
    rmSync(join(root, path));
  }
  // The same with the swift that's on this machine. It has a sandbox of its own,
  // which can't start in this one, and it keeps caches in the home folder.
  const { PATH } = process.env;
  if (spawnSync('swift', ['--version'], { env: { PATH } }).status === 0) {
    withPlugins(['@megamono/nx-apple']);
    put(
      'apps/broken/Package.swift',
      '// swift-tools-version: 5.9\nimport PackageDescription\nlet token = "do-not-print"\nlet p = X(name: token)\n',
    );
    const own = join(base, 'swift-home');
    mkdirSync(own);
    const answers = [1, 2].map(() =>
      megamono(['explain', 'web', '--json'], root, { PATH, HOME: own }, []),
    );
    for (const { stdout, output } of answers) {
      assert.deepEqual(
        JSON.parse(stdout).graphWarnings,
        [`@megamono/nx-apple: ${unreadable['nx-apple'][1]}`],
        output,
      );
      assert.equal(stdout, answers[0].stdout);
    }
    console.log('Read a Package.swift with the real swift.');
  }
  rmSync(join(root, 'apps/broken'), { recursive: true });
  rmSync(join(bin, 'cargo'));
  writeFileSync(join(bin, 'swift'), usualSwift, { mode: 0o755 });

  // When Nx can't make the graph at all, there's no answer.
  withPlugins(['./tools/missing.js']);
  const refused = explain('web', '--json');
  assert.equal(refused.status, 1, refused.output);
  assert.equal(JSON.parse(refused.stdout).error.code, 'failed');
  assert.match(explain('web').stderr, /npm exec -- nx show projects/);
  withPlugins([]);
  rmSync(join(root, '.megamono/health.json'), { force: true });
  execute('chmod', ['-R', 'a-w', root], base);
  const untouched = snapshot(root);
  for (const extra of [{}, { CLAUDECODE: '1' }]) {
    const answer = megamono(['explain', 'embed', '--json'], root, extra);
    assert.equal(answer.status, 0, answer.output);
    assert.equal(answer.stderr, '');
    const { type, project } = JSON.parse(answer.stdout);
    assert.equal(type, 'megamono.explain');
    assert.deepEqual(
      project.dependsOn.map(({ name, edges }) => [name, ...edges]),
      [['edge', 'implicit']],
    );
    assert.equal(project.health.status, 'missing');
  }
  const overview = explain();
  assert.equal(overview.status, 0, overview.output);
  assert.match(overview.stdout, /^shop {10}app: api, edge, embed, sync, web$/m);
  assert.match(overview.stdout, /No health report yet; run megamono health\./);
  console.log(overview.stdout);
  assert.match(explain('web', '--format=md').stdout, /^# web\n/);
  assert.equal(explain('nope').status, 2);
  assert.deepEqual(snapshot(root), untouched, 'explain changed the repository');
  assert.ok(!existsSync(attempts), 'explain used the network');
  assert.deepEqual(readdirSync(home), [], 'explain wrote to the home folder');
  assert.deepEqual(readdirSync(temporary), [], 'explain left files behind');
  execute('chmod', ['-R', 'u+w', root], base);

  // A new worktree has no dependencies yet, then gives the same answer.
  git('checkout', '-q', '.');
  const tree = join(base, 'worktree');
  git('worktree', 'add', '-q', tree);
  const bare = report([], tree);
  assert.equal(bare.exit, 1);
  assert.deepEqual(find(bare, 'dependencies').fix.commands, ['npm install']);
  cpSync(join(root, 'node_modules'), join(tree, 'node_modules'), {
    recursive: true,
    verbatimSymlinks: true,
  });
  cpSync(join(root, 'apps/web/.env.local'), join(tree, 'apps/web/.env.local'));
  assert.deepEqual(report([], tree), report());

  assert.deepEqual(readdirSync(home), [], 'doctor wrote to the home folder');
  assert.deepEqual(readdirSync(temporary), [], 'doctor left files behind');

  // The repository's rules point here first.
  assert.match(
    readFileSync(join(root, 'AGENTS.md'), 'utf8'),
    /megamono explain <project>[\s\S]*megamono doctor/,
  );

  // The real Yarn and pnpm load files from the repository for `--version`.
  const managers = join(base, 'managers');
  put('package.json', { private: true }, managers);
  npm(
    [
      'install',
      '--ignore-scripts',
      '--no-audit',
      '--no-fund',
      '@yarnpkg/cli-dist@4.12.0',
      'yarn@1.22.22',
      'pnpm@11.28.9',
      'pnpm-10@npm:pnpm@10.34.7',
      'pnpm-12@npm:pnpm@12.4.2',
    ],
    managers,
  );
  symlinkSync(process.execPath, join(bin, 'node'));
  const hook = `require('node:fs').appendFileSync(${JSON.stringify(evaluated)}, __filename);`;
  const configDependencies =
    "configDependencies:\n  '@pnpm/plugin-better-defaults': 0.3.0+sha512-J500v1tfdFlKXkvO0ivkwJlrTiKNa+2Yb6aX01719FPnH2fGuf9we0ObZRB3OoTetWEChLudHglNDYl7Z3+mLQ==\n";
  for (const [name, entry, version, files, parent = {}] of [
    [
      'yarn',
      '@yarnpkg/cli-dist/bin/yarn.js',
      '4.12.0',
      {
        'yarn.lock': '',
        '.yarnrc.yml': 'plugins:\n  - ./plugin.cjs\n',
        'plugin.cjs': `${hook}\nmodule.exports = { name: 'x', factory: () => ({}) };\n`,
      },
    ],
    [
      'yarn',
      '@yarnpkg/cli-dist/bin/yarn.js',
      '4.6.0',
      {
        'yarn.lock': '',
        '.yarnrc.yml': 'yarnPath: yarn-4.6.0.cjs\n',
        'yarn-4.6.0.cjs': `${hook}\nconsole.log('4.6.0');\n`,
      },
    ],
    [
      'pnpm',
      'pnpm/bin/pnpm.mjs',
      '11.28.9',
      {
        'pnpm-lock.yaml': '',
        '.pnpmfile.cjs': `${hook}\nmodule.exports = {};\n`,
      },
    ],
    [
      'pnpm',
      'pnpm/bin/pnpm.mjs',
      '11.28.9',
      {
        'pnpm-lock.yaml': '',
        'pnpm-workspace.yaml': `packages: []\n${configDependencies}`,
      },
    ],
    // It leaves a cache in the temporary folder unless that is off.
    ['yarn', 'yarn/bin/yarn.js', '1.22.22', { 'yarn.lock': '' }],
    // pnpm reads the nearest workspace going up, and installs these there.
    ...[
      ['pnpm/bin/pnpm.mjs', '11.28.9'],
      ['pnpm-10/bin/pnpm.cjs', '10.34.7'],
      ['pnpm-12/bin/pnpm.mjs', '12.4.2'],
    ].flatMap(([entry, version]) => [
      [
        'pnpm',
        entry,
        version,
        { 'pnpm-lock.yaml': '' },
        {
          'package.json': { packageManager: `pnpm@${version}` },
          'pnpm-workspace.yaml': `packages: ['*']\n${configDependencies}`,
        },
      ],
      // Both can switch to 10.20.0, but only by downloading it.
      [
        'pnpm',
        entry,
        undefined,
        {
          'package.json': { name: 'owner', packageManager: 'pnpm@10.20.0' },
          'pnpm-lock.yaml': '',
          'pnpm-workspace.yaml':
            'packages: []\nmanagePackageManagerVersions: true\n',
        },
      ],
    ]),
  ]) {
    tool(name, `exec node "${join(managers, 'node_modules', entry)}" "$@"`);
    const above = mkdtempSync(join(base, `${name}-`));
    const owner = join(above, 'owner');
    put(
      'package.json',
      { name: 'owner', packageManager: `${name}@${version}` },
      owner,
    );
    for (const [path, content] of Object.entries(files))
      put(path, content, owner);
    for (const [path, content] of Object.entries(parent))
      put(path, content, above);
    const untouched = snapshot(above);
    const answer = find(report([], owner), name);
    assert.equal(answer.found, version, JSON.stringify(answer));
    if (!version) assert.match(answer.message, /names 10\.20\.0.*can't tell/);
    assert.deepEqual(snapshot(above), untouched, `${name} changed files`);
    assert.deepEqual(readdirSync(home), [], `${name} wrote to the home folder`);
    assert.deepEqual(readdirSync(temporary), [], `${name} left files behind`);
    assert.ok(!existsSync(evaluated), `${name} ran code from the repository`);
    rmSync(join(bin, name));
  }
  assert.ok(!existsSync(attempts), 'doctor used the network');
  assert.deepEqual(readdirSync(home), [], 'doctor wrote to the home folder');
  assert.deepEqual(readdirSync(temporary), [], 'doctor left files behind');

  // pnpm links only what package.json names, and nobody has to name @nx/devkit.
  const linked = join(base, 'linked');
  put(
    'package.json',
    {
      name: 'linked',
      private: true,
      packageManager: 'pnpm@11.28.9',
      devDependencies: {
        '@megamono/plugin': packed['@megamono/plugin'],
        nx: require('nx/package.json').version,
        typescript: require('typescript/package.json').version,
      },
    },
    linked,
  );
  put(
    'pnpm-workspace.yaml',
    `packages: ['apps/*']\nminimumReleaseAge: 0\nstoreDir: ${join(base, 'pnpm-store')}\n`,
    linked,
  );
  put('nx.json', {}, linked);
  // No package.json here, so doctor's own search for projects can't name it.
  put('apps/web/project.json', { name: 'web', tags: ['type:app'] }, linked);
  execute(
    process.execPath,
    [
      join(managers, 'node_modules/pnpm/bin/pnpm.mjs'),
      'install',
      '--ignore-scripts',
    ],
    linked,
  );
  assert.ok(!existsSync(join(linked, 'node_modules/@nx/devkit')));
  tool(
    'pnpm',
    `exec node "${join(managers, 'node_modules/pnpm/bin/pnpm.mjs')}" "$@"`,
  );
  const pnpmReport = report([], linked);
  assert.equal(pnpmReport.complete, true, JSON.stringify(pnpmReport));
  assert.equal(find(pnpmReport, 'graph'), undefined);
  rmSync(join(bin, 'pnpm'));

  // A repository without Nx, and a folder with nothing in it.
  const plain = join(base, 'plain');
  put('package.json', { name: 'plain' }, plain);
  put('package-lock.json', {}, plain);
  assert.match(doctor([], plain).output, /npx nx@latest init/);
  assert.equal(report([], home).exit, 3);
  console.log('Doctor e2e passed.');
} finally {
  if (process.env.MEGAMONO_KEEP_E2E) console.log(base);
  else {
    spawnSync('chmod', ['-R', 'u+w', base]);
    rmSync(base, { recursive: true, force: true, maxRetries: 5 });
  }
}

function json(path) {
  return JSON.parse(readFileSync(join(root, path), 'utf8'));
}
