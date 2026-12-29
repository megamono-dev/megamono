/**
 * Prerelease repositories, made with the packages people got from npm, upgrade
 * to this version with `nx migrate` and pass `megamono:check --ci` with no
 * manual edits. Then the same with edited files, twice, and back again.
 *
 * node packages/plugin/e2e/upgrade.e2e.mjs [lane...]
 * A lane is version:package-manager:new|adopted, for example
 * 0.1.0-next.1:npm:new.
 *
 * Only a registry on this machine gets the packages under test. It fetches the
 * published prereleases from npm.
 */
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { basename, delimiter, join, resolve, sep } from 'node:path';
import { resolveConsumerNpmCli } from '../../../tools/consumer-npm.mjs';

const workspace = resolve(import.meta.dirname, '../../..');
const lanes = process.argv.slice(2);
if (lanes.length === 0)
  lanes.push(
    '0.1.0-next.1:npm:new',
    '0.1.0-next.0:npm:new',
    '0.1.0-next.1:pnpm:new',
    '0.1.0-next.0:pnpm:new',
    '0.1.0-next.1:pnpm:adopted',
  );
// The prereleases refuse any other Node.
assert.match(process.version, /^v24\./, 'Run this with Node 24.');

const readJson = (path) => JSON.parse(readFileSync(path, 'utf8'));
const built = readJson(join(workspace, 'packages/plugin/package.json')).version;
// A prerelease is tested as the release it leads to.
const target = built.split('-')[0];
const PACKAGES = [
  ...['cli', 'plugin', 'nx-apple', 'nx-cargo', 'nx-cloudflare'],
  ...['nx-extension', 'nx-laravel', 'nx-nativephp', 'nx-render'],
];

const root = realpathSync(mkdtempSync(join(tmpdir(), 'megamono-upgrade-')));
// Nx keeps gigabytes of temporary installs, so they have to go with the rest.
const temporary = join(root, 'tmp');
mkdirSync(temporary);
// A socket's path can have 95 characters, which leaves no room for the above.
const sockets = mkdtempSync('/tmp/megamono-');
const npmCli = resolveConsumerNpmCli();
const port = await new Promise((done, fail) => {
  const server = createServer();
  server.once('error', fail);
  server.listen(0, '127.0.0.1', () => {
    const address = server.address();
    server.close(() => done(address.port));
  });
});
const registry = `http://127.0.0.1:${port}/`;
const env = {
  ...Object.fromEntries(
    Object.entries(process.env).filter(
      // Nx and create-nx-workspace behave differently for agents.
      ([key]) => !/^(NX_|CLAUDE|AI_AGENT|CODEX|CURSOR|JAM_|npm_)/i.test(key),
    ),
  ),
  CI: 'false',
  PLAYWRIGHT_BROWSERS_PATH: join(root, 'browsers'),
  NX_DAEMON: 'false',
  NX_DEFAULT_OUTPUT_STYLE: 'static',
  NX_NO_CLOUD: 'true',
  NX_SOCKET_DIR: sockets,
  TMPDIR: temporary,
  npm_config_cache: process.env.MEGAMONO_NPM_CACHE ?? join(root, 'npm-cache'),
  npm_config_userconfig: join(root, 'npmrc'),
  npm_config_audit: 'false',
  npm_config_fund: 'false',
  // The packages under test were published a moment ago.
  pnpm_config_minimum_release_age: '0',
};

function run(command, args, cwd, environment = {}) {
  assert.ok(cwd === root || cwd.startsWith(root + sep), `${cwd} isn't ours`);
  const { status, error, stdout, stderr } = spawnSync(command, args, {
    cwd,
    env: { ...env, ...environment },
    encoding: 'utf8',
    timeout: 900_000,
    maxBuffer: 64_000_000,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (error) throw error;
  // eslint-disable-next-line no-control-regex
  const output = `${stdout}\n${stderr}`.replace(/\u001b\[[0-9;]*m/g, '');
  return { status, output };
}
function passes(...command) {
  const { status, output } = run(...command);
  assert.equal(status, 0, `${command[0]} ${command[1].join(' ')}\n${output}`);
  return output;
}
function fails(...command) {
  const { status, output } = run(...command);
  assert.notEqual(
    status,
    0,
    `${command[0]} ${command[1].join(' ')}\n${output}`,
  );
  return output;
}
const npm = (args, cwd, environment) =>
  passes(process.execPath, [npmCli, ...args], cwd, environment);

const NOWHERE = 'http://127.0.0.1:9';
const publishing = {
  npm_config_registry: registry,
  // Nothing outside this machine can be reached, whatever the settings say.
  npm_config_proxy: NOWHERE,
  npm_config_https_proxy: NOWHERE,
  npm_config_noproxy: '127.0.0.1',
};

const copyPackage = (from, to) =>
  cpSync(from, to, {
    recursive: true,
    filter: (path) =>
      !path.split(sep).includes('node_modules') && basename(path) !== '.npmrc',
  });

/** Copy what was built, to publish it to the registry on this machine. */
function prepare(name) {
  const folder = join(root, 'packages', name);
  copyPackage(join(workspace, 'packages', name), folder);
  for (const file of ['package.json', 'compatibility.json']) {
    const path = join(folder, file);
    if (!existsSync(path)) continue;
    const content = JSON.parse(
      readFileSync(path, 'utf8').replaceAll(built, target),
    );
    // It names npm's own registry, and wins over every other setting.
    if (file === 'package.json') delete content.publishConfig;
    writeFileSync(path, `${JSON.stringify(content, null, 2)}\n`);
  }
  return folder;
}

/** What npm would use in a folder, which can have settings of its own. */
function assertLocalRegistry(folder) {
  for (const key of ['registry', '@megamono:registry'])
    assert.equal(
      npm(['config', 'get', key], folder, publishing).trim().split('\n')[0],
      registry,
      `${key} in ${folder}`,
    );
}

/** The check has to stop for an .npmrc, and the copy has to leave it out. */
function assertChecksWork() {
  const folder = join(root, 'npmrc-source');
  mkdirSync(folder);
  writeFileSync(join(folder, 'package.json'), '{"name":"@megamono/fixture"}');
  writeFileSync(
    join(folder, '.npmrc'),
    '@megamono:registry=https://registry.invalid/\n',
  );
  assert.throws(() => assertLocalRegistry(folder), {
    code: 'ERR_ASSERTION',
    actual: 'https://registry.invalid/',
  });
  const copy = join(root, 'npmrc-copy');
  copyPackage(folder, copy);
  assert.equal(existsSync(join(copy, '.npmrc')), false);
  assertLocalRegistry(copy);
}

function publish(folder) {
  assertLocalRegistry(folder);
  const output = npm(
    [
      ...['publish', '--access=public', '--provenance=false', '--tag=latest'],
      ...['--ignore-scripts', `--registry=${registry}`],
    ],
    folder,
    publishing,
  );
  assert.ok(output.includes(`Publishing to ${registry}`), output);
}

/** The package managers a prerelease pins, installed for its lanes only. */
function toolsFor(version) {
  const tools = join(root, `tools-${version}`);
  if (!existsSync(tools)) {
    const install = ['install', '-g', '--prefix', tools];
    npm([...install, `create-megamono@${version}`], root);
    const { packageManagers } = readJson(
      join(tools, 'lib/node_modules/create-megamono/compatibility.json'),
    );
    npm(
      [
        ...install,
        `npm@${packageManagers.npm}`,
        `pnpm@${packageManagers.pnpm}`,
      ],
      root,
    );
  }
  return join(tools, 'bin');
}

function lane(name) {
  const [version, pm, kind] = name.split(':');
  const started = Date.now();
  const step = (message) =>
    console.log(
      `[${name}] ${message} (${Math.round((Date.now() - started) / 1000)}s)`,
    );
  const PATH = [toolsFor(version), process.env.PATH].join(delimiter);
  const repo = join(root, 'acme');
  const command = (file, args, cwd = repo) => [file, args, cwd, { PATH }];
  const nx = (...args) =>
    pm === 'npm'
      ? command('npm', ['exec', '--', 'nx', ...args])
      : command(pm, ['exec', 'nx', ...args]);
  const git = (...args) => passes(...command('git', args));
  const text = (path) => readFileSync(join(repo, path), 'utf8');
  const write = (path, content) => writeFileSync(join(repo, path), content);
  const json = (path) => JSON.parse(text(path));
  const changes = () => git('status', '--porcelain', '-uall').trim();
  const check = nx('run', 'megamono:check', '--ci');
  const install = () => passes(...command(pm, ['install']));
  const installed = () =>
    json('node_modules/@megamono/plugin/package.json').version;
  const commit = (message) => {
    git('add', '-A');
    git('commit', '-qm', message, '--allow-empty');
    return git('rev-parse', 'HEAD').trim();
  };
  const start = () => {
    if (!existsSync(join(repo, '.git'))) git('init', '-q', '-b', 'main');
    // GitHub's machines have no global Git settings.
    git('config', '--local', 'user.name', 'Fixture');
    git('config', '--local', 'user.email', 'fixture@example.com');
    git('config', '--local', 'commit.gpgsign', 'false');
  };
  /** The commands from the docs, and nothing else. */
  const upgrade = () => {
    passes(...nx('migrate', `@megamono/plugin@${target}`));
    install();
    const output = passes(...nx('migrate', '--run-migrations'));
    install();
    return output;
  };

  if (kind === 'new') {
    passes(
      ...command(
        'create-megamono',
        [
          ...['acme', 'web', 'api', '--interactive=false'],
          ...[`--package-manager=${pm}`, '--service-runner=none'],
        ],
        root,
      ),
    );
    start();
  } else {
    // An Nx repository that adopted two modules and has a NativePHP app.
    npm(
      [
        ...['exec', '--yes', '--', 'create-nx-workspace@23.1.1', 'acme'],
        ...['--interactive=false', '--nxCloud=skip', '--aiAgents=none'],
        ...[`--packageManager=${pm}`, '--preset=ts'],
      ],
      root,
      { PATH },
    );
    start();
    write('AGENTS.md', '# Ours\n\nAsk Sam about billing.\n');
    git('switch', '-qc', 'adopt');
    const manifest = json('package.json');
    for (const name of ['plugin', 'nx-cargo', 'nx-laravel', 'nx-phpnative'])
      manifest.devDependencies[`@megamono/${name}`] = version;
    write('package.json', `${JSON.stringify(manifest, null, 2)}\n`);
    if (pm === 'pnpm') {
      // The renamed package has no entry in the catalog, so it needs a version.
      manifest.devDependencies['@megamono/plugin'] = 'catalog:';
      write('package.json', `${JSON.stringify(manifest, null, 2)}\n`);
      // pnpm waits for the owner to allow or deny each new build script.
      const policy = text('pnpm-workspace.yaml');
      const allowed = /^allowBuilds:$/m.test(policy)
        ? policy.replace(/^allowBuilds:$/m, '$&\n  esbuild: false')
        : `${policy}\nallowBuilds:\n  esbuild: false\n`;
      assert.doesNotMatch(policy, /^catalog:/m);
      write(
        'pnpm-workspace.yaml',
        `${allowed.trimEnd()}\ncatalog:\n  '@megamono/plugin': ${version}\n`,
      );
    }
    install();
    const nxJson = json('nx.json');
    nxJson.plugins = [...(nxJson.plugins ?? []), '@megamono/nx-cargo'];
    write('nx.json', `${JSON.stringify(nxJson, null, 2)}\n`);
    commit('Add the Megamono plugin');
    passes(
      ...nx(
        ...['g', '@megamono/nx-phpnative:application', '--name=mobile'],
        ...['--platform=mobile', '--appId=com.example.mobile'],
        '--interactive=false',
      ),
    );
    commit('Add a mobile app');
    passes(
      ...nx(
        ...['g', '@megamono/plugin:workspace-init', '--only=agents,health'],
        ...['--yes', '--interactive=false'],
      ),
    );
  }
  const before = commit('Start');
  passes(...check);
  step(`made with ${version}`);

  // 1. The upgrade needs no manual edits.
  const output = upgrade();
  assert.equal(installed(), target);
  assert.doesNotMatch(output, /by hand|couldn't/, output);
  passes(...check);
  if (kind === 'new') passes(...nx('run', 'megamono-docs:validate'));
  const agents = text('AGENTS.md');
  assert.match(agents, /megamono map start/);
  const touched = git('diff', '--name-only', 'HEAD');
  assert.doesNotMatch(touched, /^(?:apps|libs|packages)\//m, touched);
  assert.doesNotMatch(touched, /^(?:megamono\.json|eslint\.config)/m, touched);
  if (version === '0.1.0-next.1' && kind === 'new') {
    assert.equal(json('package.json').engines.node, '>=24');
    assert.match(text('.nvmrc'), /^24\.\d+\.\d+\n$/);
  }
  // CI now checks types, and the upgrade says so before it names any changes.
  const ci = '.github/workflows/megamono-ci.yml';
  const notice = output.indexOf(`CI now runs \`typecheck\` too, in \`${ci}\``);
  assert.equal(notice >= 0, kind === 'new', output);
  if (kind === 'new') {
    assert.match(text(ci), /affected -t lint typecheck test build/);
    const types = output.indexOf('use types that');
    assert.ok(types < 0 || notice < types, output);
  }
  // Only a repository with Rust or Apple projects hears about their caches.
  assert.match(output, /0-1-0-explain-native-caches/);
  assert.equal(
    output.includes('Rust tests and Clippy are now cached'),
    kind === 'adopted',
  );
  assert.doesNotMatch(output, /Apple builds now keep/);
  // Tests without the types that they use hear which ones, and that's enough.
  assert.match(output, /0-1-0-explain-test-types/);
  const advice = new Map(
    [
      ...output.matchAll(
        /The tests in `apps\/([\w-]+)-e2e` use types that `([^`]+)` doesn't include: .+ Set `("types": \[[^\]]*\])` in its `compilerOptions`\./g,
      ),
    ].map(([, app, path, types]) => [app, { path, types }]),
  );
  const { types } = json('tsconfig.base.json').compilerOptions ?? {};
  assert.deepEqual(
    [...advice.keys()].sort(),
    kind === 'new' && !types ? ['api', 'web'] : [],
    output,
  );
  if (kind === 'adopted') assert.doesNotMatch(output, /The tests in `/);
  // The theme from next.0 needs an edit by hand. Nobody else hears about it.
  assert.match(output, /0-1-0-explain-theme-types/);
  const theme = output.match(
    /In the `compilerOptions` of `([^`]+)`, set:\n((?:\s*"\w+": .+,\n)+)/,
  );
  assert.equal(
    theme?.[1],
    kind === 'new' && version === '0.1.0-next.0'
      ? 'packages/theme/tsconfig.lib.json'
      : undefined,
    output,
  );
  // The tests left servers running, or stopped somebody else's.
  assert.match(output, /0-1-0-explain-test-servers/);
  const [, playwrightConfig, shutdown] =
    output.match(
      /In the `webServer` of `([^`]+)`, add this line.*:\n\s*(gracefulShutdown: .+,)\n/,
    ) ?? [];
  const [, e2eProject, e2eTarget] =
    output.match(
      /In `([^`]+)`, set these in the `e2e` target:\n\n((?: {4}.+\n)+)/,
    ) ?? [];
  const [, teardown] =
    output.match(/In `([^`]+)`, remove the `killPort` import/) ?? [];
  assert.deepEqual(
    [playwrightConfig, e2eProject, teardown],
    [
      // Nx's own executors ran the app and its tests in next.0.
      kind === 'new' && version === '0.1.0-next.1'
        ? 'apps/web-e2e/playwright.config.mts'
        : undefined,
      kind === 'new' && version === '0.1.0-next.0'
        ? 'apps/web-e2e/project.json'
        : undefined,
      kind === 'new'
        ? 'apps/api-e2e/src/support/global-teardown.ts'
        : undefined,
    ],
    output,
  );
  // With only that advice, `typecheck` passes in every project.
  const edits = [...advice.values()].map(({ path, types }) => [path, types]);
  if (theme) edits.push([theme[1], theme[2].trim().replace(/,$/, '')]);
  const sources = edits.map(([path, options]) => {
    const source = text(path);
    const config = JSON.parse(source);
    Object.assign((config.compilerOptions ??= {}), JSON.parse(`{${options}}`));
    write(path, `${JSON.stringify(config, null, 2)}\n`);
    return [path, source];
  });
  const change = (path, edit) => {
    const source = text(path);
    write(path, edit(source));
    assert.notEqual(text(path), source, path);
    sources.push([path, source]);
  };
  if (playwrightConfig)
    change(playwrightConfig, (source) =>
      source.replace(/^( *)webServer: \{$/m, `$&\n$1  ${shutdown}`),
    );
  if (e2eProject)
    change(e2eProject, (source) => {
      const project = JSON.parse(source);
      Object.assign(
        project.targets.e2e,
        JSON.parse(`{${e2eTarget.trim().replace(/,$/, '')}}`),
      );
      return `${JSON.stringify(project, null, 2)}\n`;
    });
  if (teardown)
    change(teardown, (source) =>
      source
        .replace(/^import \{ killPort \}.*\n/m, '')
        .replace(/^ *(?:const port = |await killPort\().*\n/gm, ''),
    );
  // The upgrade doesn't sync the project references, so neither does this.
  for (const app of advice.keys())
    passes(...nx('run', `acme-${app}-e2e:typecheck`, '--skip-sync'));
  if (kind === 'new')
    passes(...nx('run-many', '-t', 'typecheck', '--skip-sync'));
  // The tests pass too, and leave no server. Each version has its own advice.
  if (kind === 'new' && pm === 'npm') {
    const [, browsers = 'npm exec playwright -- install'] =
      output.match(/Run `([^`]+)` on each new machine/) ?? [];
    passes(...command('sh', ['-c', `${browsers} chromium`]));
    const skip = ['--skip-sync', '--skip-nx-cache'];
    passes(
      ...nx('run', 'acme-web-e2e:e2e', '--args=--project=chromium', ...skip),
    );
    passes(...nx('run', 'acme-api-e2e:e2e', ...skip));
    for (const used of Object.values(json('megamono.json').ports))
      passes(
        ...command(process.execPath, [
          '-e',
          `require('node:net').connect(${used}, 'localhost').on('connect', () => process.exit(1)).on('error', () => process.exit(0))`,
        ]),
      );
    step('ran the browser and API tests');
  }
  for (const [path, source] of sources) write(path, source);
  if (kind === 'adopted') {
    assert.ok(agents.startsWith('# Ours\n\nAsk Sam about billing.\n'));
    assert.match(output, /nx-phpnative was renamed to @megamono\/nx-nativephp/);
    for (const path of ['package.json', 'nx.json']) {
      assert.doesNotMatch(text(path), /nx-phpnative/);
      assert.match(text(path), /@megamono\/nx-nativephp/);
    }
    // Nothing for the modules this repository never adopted.
    for (const path of [
      ...['docs/specs', '.agents', 'eslint.config.mjs'],
      '.github/workflows/megamono-ci.yml',
    ])
      assert.equal(existsSync(join(repo, path)), false, path);
  }
  step(`upgraded to ${target}`);

  // 2. A second run changes nothing.
  commit('Upgrade Megamono');
  passes(...nx('migrate', '--run-migrations'));
  assert.equal(changes(), '');
  step('ran the migrations again');

  // 3. Git and an install take it back.
  git('reset', '-q', '--hard', before);
  assert.equal(changes(), '');
  install();
  assert.equal(changes(), '');
  assert.equal(installed(), version);
  passes(...check);
  step(`rolled back to ${version}`);

  // 4. Edited files stay as they are, and Megamono says what to do.
  const workflow = '.github/workflows/megamono-health.yml';
  write(workflow, `# Ours\n${text(workflow)}`);
  write(
    'AGENTS.md',
    text('AGENTS.md').replace(/(megamono [\w ]*start -->\n)/, '$1\nOurs.\n'),
  );
  const ours = { [workflow]: text(workflow), agents: text('AGENTS.md') };
  assert.match(ours.agents, /\nOurs\.\n/);
  commit('Edit managed files');
  const report = upgrade();
  assert.equal(text(workflow), ours[workflow]);
  const rules = (source) => source.split('<!-- megamono map start')[0].trim();
  assert.equal(rules(text('AGENTS.md')), rules(ours.agents));
  const eject = report.match(
    /\S+ exec (?:-- )?nx g @megamono\/plugin:workspace-eject --artifact=[\w.-]+\w/g,
  );
  assert.equal(new Set(eject).size, 2, report);
  fails(...check);
  for (const line of new Set(eject)) passes(...command('sh', ['-c', line]));
  passes(...check);
  assert.equal(text(workflow), ours[workflow]);
  step('left edited files alone');
  rmSync(repo, { recursive: true, force: true });
}

let registryLog = '';
let verdaccio;
try {
  writeFileSync(
    join(root, 'npmrc'),
    `@megamono:registry=${registry}\n//127.0.0.1:${port}/:_authToken=fixture\n`,
  );
  writeFileSync(
    join(root, 'verdaccio.json'),
    JSON.stringify({
      storage: join(root, 'storage'),
      uplinks: { npmjs: { url: 'https://registry.npmjs.org/' } },
      packages: {
        '**': { access: '$all', publish: '$all', proxy: 'npmjs' },
      },
      log: { type: 'stdout', format: 'pretty', level: 'warn' },
      publish: { allow_offline: true },
    }),
  );
  verdaccio = spawn(
    process.execPath,
    [
      join(workspace, 'node_modules/verdaccio/bin/verdaccio'),
      ...['--config', join(root, 'verdaccio.json')],
      ...['--listen', `127.0.0.1:${port}`],
    ],
    { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] },
  );
  for (const stream of [verdaccio.stdout, verdaccio.stderr])
    stream.on('data', (chunk) => (registryLog += chunk));
  for (let attempt = 0; ; attempt++) {
    if (
      await fetch(registry).then(
        ({ ok }) => ok,
        () => false,
      )
    )
      break;
    assert.ok(attempt < 200 && verdaccio.exitCode === null, registryLog);
    await new Promise((done) => setTimeout(done, 100));
  }
  assertChecksWork();
  const folders = PACKAGES.map(prepare);
  // All of them, before the first one is published.
  for (const folder of folders) assertLocalRegistry(folder);
  for (const folder of folders) publish(folder);
  for (const name of lanes) lane(name);
  // Otherwise they went to the machine's own folder, and would stay there.
  assert.ok(
    readdirSync(temporary).length > 0,
    `Nx's temporary installs aren't in ${temporary}`,
  );
} finally {
  verdaccio?.kill();
  rmSync(sockets, { recursive: true, force: true });
  if (process.env.MEGAMONO_KEEP_FIXTURE) console.log(`Kept ${root}`);
  else rmSync(root, { recursive: true, force: true });
}
