/**
 * An existing Nx repo adopts Megamono, then adds an app and a feature: survey,
 * init, add app, add feature, check. It starts from Nx's own starters and runs the commands that Megamono
 * prints, so a wrong instruction fails here.
 *
 * node packages/plugin/e2e/adopt-then-add.e2e.mjs [lane...]
 * A lane is nx@version:package-manager[@version]:eslint|none, for example
 * 24.1.1:npm:eslint or 23.3.3:pnpm@9.15.9:none.
 */
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
import { resolveConsumerNpmCli } from '../../../tools/consumer-npm.mjs';

const workspace = resolve(import.meta.dirname, '../../..');
const lanes = process.argv.slice(2);
if (lanes.length === 0)
  lanes.push('24.1.1:npm:eslint', '23.3.3:pnpm@9.15.9:none');

const root = realpathSync(mkdtempSync(join(tmpdir(), 'megamono-adopt-add-')));
const tools = join(root, 'tools');
const npmCli = resolveConsumerNpmCli();
const port = await new Promise((done, fail) => {
  const server = createServer();
  server.once('error', fail);
  server.listen(0, '127.0.0.1', () => {
    const address = server.address();
    server.close(() => done(address.port));
  });
});
const registry = `http://127.0.0.1:${port}`;
const env = {
  ...Object.fromEntries(
    Object.entries(process.env).filter(
      // Nx and create-nx-workspace behave differently for agents.
      ([key]) => !/^(NX_|CLAUDE|AI_AGENT|CODEX|CURSOR|JAM_|npm_)/i.test(key),
    ),
  ),
  PATH: [join(tools, 'bin'), process.env.PATH].join(delimiter),
  CI: 'false',
  NX_DAEMON: 'false',
  NX_DEFAULT_OUTPUT_STYLE: 'static',
  NX_NO_CLOUD: 'true',
  npm_config_cache: process.env.MEGAMONO_NPM_CACHE ?? join(root, 'npm-cache'),
  npm_config_userconfig: join(root, 'npmrc'),
  npm_config_audit: 'false',
  npm_config_fund: 'false',
  // The packages under test were published a moment ago.
  pnpm_config_minimum_release_age: '0',
};

function run(command, args, cwd, environment = {}) {
  const { status, error, stdout, stderr } = spawnSync(command, args, {
    cwd,
    env: { ...env, ...environment },
    encoding: 'utf8',
    timeout: 900_000,
    maxBuffer: 64_000_000,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (error) throw error;
  return { status, output: `${stdout}\n${stderr}` };
}
function passes(command, args, cwd, environment) {
  const { status, output } = run(command, args, cwd, environment);
  assert.equal(status, 0, `${command} ${args.join(' ')}\n${output}`);
  return output;
}
function fails(command, args, cwd, environment) {
  const { status, output } = run(command, args, cwd, environment);
  assert.notEqual(status, 0, `${command} ${args.join(' ')}\n${output}`);
  return output;
}

/** Carry out numbered steps literally: commands, a rename, and lines to add. */
function followSteps(message, repo) {
  // eslint-disable-next-line no-control-regex
  const plain = message.replace(/\u001b\[[0-9;]*m/g, '');
  const steps = plain
    .slice(plain.indexOf('add them yourself:'))
    .split(/\n\d+\. /)
    .slice(1);
  assert.equal(steps.length, 5, plain);
  for (const step of steps) {
    const file = /(eslint\.config\.[a-z]+)/.exec(step)?.[1];
    const lines = step
      .slice(step.indexOf('\n\n') + 2)
      .split(/\n\n(?= ?\S*(?: NX |Pass --verbose|If this))/)[0];
    const rename = /change `(.+?)` to `(.+?)`/.exec(step);
    if (!file)
      for (const command of step.match(/^ {2}(?:git|megamono) .+$/gm) ?? [])
        passes('sh', ['-c', command], repo);
    else {
      const path = join(repo, file);
      const source = readFileSync(path, 'utf8');
      if (rename) {
        assert.ok(source.includes(rename[1]));
        writeFileSync(path, source.replace(rename[1], rename[2]));
      } else if (step.startsWith('Add these lines at the top'))
        writeFileSync(path, `${lines.trimEnd()}\n\n${source}`);
      else {
        assert.match(step, /^Add these lines at the end/);
        writeFileSync(path, `${source}\n${lines.trimEnd()}\n`);
      }
    }
  }
}

/** Add a feature to the web app, then carry out the plan's own steps. */
function addFeature({ repo, text, git, megamono, nxRun }) {
  const status = () => git('status', '--porcelain', '-uall').trim();
  // Without --app, it names the apps to choose from.
  const app = /apps here are.*?([\w-]+-web)\b/.exec(
    fails(...megamono('add', 'feature', 'billing')),
  )?.[1];
  assert.ok(app);
  const add = ['add', 'feature', 'billing', `--app=${app}`, '--with=data'];
  const listed = passes(...megamono(...add, '--dry-run'));
  assert.equal(status(), '', 'a dry run writes nothing');
  assert.match(listed, /CREATE.* libs\/billing\/package\.json/);
  // One file where a library's folder goes, and a title too long for a file name.
  mkdirSync(join(repo, 'libs'), { recursive: true });
  writeFileSync(join(repo, 'libs/billing-data'), 'Ours\n');
  git('add', '-A');
  git('commit', '-qm', 'Add a file');
  const blocked = fails(...megamono(...add, `--title=${'x'.repeat(270)}`));
  assert.match(blocked, /libs\/billing-data is in the way/);
  assert.match(blocked, /the limit is 255/);
  assert.equal(status(), '', 'nothing is half written');
  git('rm', '-q', 'libs/billing-data');
  git('commit', '-qm', 'Remove the file');
  passes(...megamono(...add));
  const created = status();
  const record = (folder) =>
    new RegExp(`docs/${folder}/\\S*billing\\.md`).exec(created)?.[0];
  const plan = record('plans');
  assert.ok(record('specs') && plan, created);
  passes(...nxRun('run', 'megamono-docs:validate'));
  passes(...nxRun('run', 'megamono:check'));
  git('add', '-A');
  git('commit', '-qm', 'Add billing');
  assert.match(fails(...megamono(...add)), /Nothing was written/);
  assert.equal(status(), '', 'a second run changes nothing');

  const steps = text(plan);
  const [, dependency, version, manifest, install] =
    /Add `"(.+?)": "(.+?)"` to `dependencies` in `(.+?)`, then run `(.+?)`/.exec(
      steps,
    ) ?? [];
  const [, line, name] = /`(import \{ (\w+) \} from .+?;)`/.exec(steps) ?? [];
  assert.ok(install && line, steps);
  const own = JSON.parse(text(manifest));
  own.dependencies = { ...own.dependencies, [dependency]: version };
  writeFileSync(join(repo, manifest), `${JSON.stringify(own, null, 2)}\n`);
  passes('sh', ['-c', install], repo);
  mkdirSync(join(repo, 'apps/web/src/lib'), { recursive: true });
  writeFileSync(
    join(repo, 'apps/web/src/lib/billing.ts'),
    `${line}\n\nexport const billing = ${name}();\n`,
  );
  const sync = /Run `(.+? sync)`/.exec(steps)?.[1];
  if (sync) passes('sh', ['-c', sync], repo);
  const projects = JSON.parse(/^projects: (\[.+\])$/m.exec(steps)[1]);
  assert.equal(projects.length, 3);
  passes(
    ...nxRun(
      ...['run-many', '-t', 'lint', 'typecheck', 'test', 'build'],
      ...['-p', projects.join(','), '--parallel=1'],
    ),
  );
  passes(...nxRun('run', 'megamono:check'));

  const wrong = join(repo, 'libs/billing-data/src/lib/wrong.ts');
  writeFileSync(wrong, `${line}\n\nexport const wrong = ${name};\n`);
  assert.match(
    fails(...nxRun('run', 'megamono:check')),
    /billing-data: type:data may not depend on type:feature/,
  );
  rmSync(wrong);
  git('add', '-A');
  git('commit', '-qm', 'Wire billing into web');
}

function lane(name) {
  const [nx, manager, linter] = name.split(':');
  const [pm, version] = manager.split('@');
  const started = Date.now();
  const step = (message) =>
    console.log(
      `[${name}] ${message} (${Math.round((Date.now() - started) / 1000)}s)`,
    );
  if (version)
    passes(
      process.execPath,
      [npmCli, 'install', '-g', '--prefix', tools, manager],
      root,
    );
  const repo = join(root, 'acme');
  passes(
    process.execPath,
    [
      npmCli,
      'exec',
      '--yes',
      '--',
      `create-nx-workspace@${nx}`,
      'acme',
      '--interactive=false',
      '--nxCloud=skip',
      '--aiAgents=none',
      `--packageManager=${pm}`,
      ...(linter === 'eslint'
        ? [
            '--preset=react-monorepo',
            '--linter=eslint',
            '--appName=shop',
            '--bundler=vite',
            '--style=css',
            '--e2eTestRunner=none',
            '--unitTestRunner=none',
          ]
        : ['--preset=ts']),
    ],
    root,
  );
  const git = (...args) => passes('git', args, repo);
  const text = (path) => readFileSync(join(repo, path), 'utf8');
  const megamono = (...args) => ['megamono', args, repo];
  const nxRun = (...args) =>
    pm === 'npm'
      ? ['npm', ['exec', '--', 'nx', ...args], repo]
      : [pm, ['exec', 'nx', ...args], repo];
  /** Run the indented commands that a message prints, except the last. */
  const follow = (message) => {
    const commands = message.match(/^ {2}(?:git|megamono) .+$/gm) ?? [];
    assert.ok(commands.length > 1, message);
    for (const command of commands.slice(0, -1))
      passes('sh', ['-c', command], repo);
  };

  if (!existsSync(join(repo, '.git'))) git('init', '-q', '-b', 'main');
  // GitHub's machines have no global Git settings.
  git('config', '--local', 'init.defaultBranch', 'main');
  git('config', '--local', 'user.name', 'Fixture');
  git('config', '--local', 'user.email', 'fixture@example.com');
  git('config', '--local', 'commit.gpgsign', 'false');
  // Code that was there before, in a project that Megamono didn't make.
  mkdirSync(join(repo, 'packages/own/src'), { recursive: true });
  writeFileSync(
    join(repo, 'packages/own/project.json'),
    `${JSON.stringify({ name: 'own', root: 'packages/own', sourceRoot: 'packages/own/src' }, null, 2)}\n`,
  );
  writeFileSync(
    join(repo, 'packages/own/src/index.ts'),
    'export const own = "own";\n',
  );
  // pnpm 11 fails an install until the owner allows or denies each new build
  // script, and Megamono never decides that for them. esbuild comes with the
  // plugin, workerd with Wrangler.
  if (pm === 'pnpm' && !version) {
    const policy = text('pnpm-workspace.yaml');
    const denied = ['esbuild', 'workerd']
      .filter((name) => !policy.includes(`  ${name}:`))
      .map((name) => `  ${name}: false`)
      .join('\n');
    writeFileSync(
      join(repo, 'pnpm-workspace.yaml'),
      /^allowBuilds:$/m.test(policy)
        ? policy.replace(/^allowBuilds:$/m, `allowBuilds:\n${denied}`)
        : `${policy}\nallowBuilds:\n${denied}\n`,
    );
  }
  git('add', '-A');
  git('commit', '-qm', 'Start');
  const config = ['js', 'mjs', 'cjs']
    .map((extension) => `eslint.config.${extension}`)
    .find((path) => existsSync(join(repo, path)));
  assert.equal(config !== undefined, linter === 'eslint');
  const ownConfig = config && text(config);
  step('created the repo');

  passes(...megamono('init', '--survey'));
  assert.equal(git('status', '--porcelain').trim(), '');
  step('surveyed');

  const install = /Run: (.+?)\. Commit/.exec(fails(...megamono('init')))?.[1];
  assert.ok(install);
  passes('sh', ['-c', install], repo);
  git('add', '-A');
  git('commit', '-qm', 'Add the Megamono plugin');
  const withPlugin = git('rev-parse', 'HEAD').trim();
  const init = [
    'init',
    '--profile=full',
    '--default-platform=web',
    '--yes',
    '--interactive=false',
  ];
  const branch = /git switch -c \S+(?=`)/.exec(
    fails(...megamono(...init)),
  )?.[0];
  assert.ok(branch);
  passes('sh', ['-c', branch], repo);
  passes(...megamono(...init));
  step('adopted');

  const configPath = config ?? 'eslint.config.mjs';
  assert.match(
    text(configPath),
    /megamonoPlugin\.createConfig\(megamonoConfig\)/,
  );
  if (ownConfig) {
    const kept = text(configPath)
      .replace(/\/\/ megamono eslint imports start[\s\S]*?imports end\n\n/, '')
      .replace(/\n? *\/\/ megamono eslint rules start[\s\S]*?rules end\n/, '');
    const words = (source) => source.replace(/\s+/g, '');
    assert.equal(words(kept), words(ownConfig));
  }
  assert.equal(
    ['js', 'mjs', 'cjs'].filter((extension) =>
      existsSync(join(repo, `eslint.config.${extension}`)),
    ).length,
    1,
  );

  const add = (type) =>
    megamono('add', 'app', type, '--yes', '--interactive=false');
  follow(fails(...add('web')));
  assert.equal(git('status', '--porcelain').trim(), '');
  const before = text('package.json');
  assert.doesNotMatch(before, /@nx\/next/);
  passes(...add('web'));
  assert.match(text('package.json'), /@nx\/next/);
  step('added web');
  passes(...nxRun('run', 'megamono:check'));
  step('checked');

  const eslint = (...paths) =>
    pm === 'npm'
      ? ['npm', ['exec', '--', 'eslint', ...paths], repo]
      : [pm, ['exec', 'eslint', ...paths], repo];
  passes(...eslint('packages/own'));
  passes(...nxRun('run-many', '-t', 'lint', '--parallel=1'));
  const catchesViolation = () => {
    const page = [
      'apps/web/src/app/page.tsx',
      'apps/web/src/pages/index.tsx',
    ].find((path) => existsSync(join(repo, path)));
    const source = text(page);
    writeFileSync(
      join(repo, page),
      `import { own } from '${'../'.repeat(page.split('/').length - 1)}packages/own/src/index';\n${source}\nexport const fromOwn = own;\n`,
    );
    assert.match(
      run(...eslint(page)).output,
      /@nx\/enforce-module-boundaries/,
      'a relative import into another project is caught',
    );
    writeFileSync(join(repo, page), source);
  };
  catchesViolation();
  step('linted');

  git('add', '-A');
  git('commit', '-qm', 'Add web');
  passes(...add('worker'));
  assert.match(text('package.json'), /@megamono\/nx-cloudflare/);
  step('added worker');
  passes(...nxRun('run', 'megamono:check'));
  passes(...nxRun('run-many', '-t', 'lint', '--parallel=1'));

  git('add', '-A');
  git('commit', '-qm', 'Add worker');
  addFeature({ repo, text, git, megamono, nxRun });
  step('added a feature');

  // The generator accepts the install's own files, and nothing else.
  writeFileSync(join(repo, 'packages/own/src/index.ts'), 'export {};\n');
  writeFileSync(join(repo, 'package.json'), `${text('package.json')}\n`);
  const [command, args] = nxRun(
    'g',
    '@megamono/plugin:app',
    '--type=worker',
    '--name=edge',
    '--yes',
    '--interactive=false',
  );
  const refused = fails(command, args, repo, {
    MEGAMONO_INSTALL_CHANGES: '["package.json","packages/own/src/index.ts"]',
  });
  assert.match(
    refused,
    /clean working tree.*\(packages\/own\/src\/index\.ts\)/,
  );
  if (config) {
    // A config that Megamono can't edit: carry out what it prints, as printed.
    git('checkout', '-qf', withPlugin);
    git('clean', '-fdq');
    git('switch', '-qc', 'by-hand');
    passes(pm, ['install'], repo);
    writeFileSync(
      join(repo, config),
      `import nx from '@nx/eslint-plugin';

const compose = (...own) => [
  ...nx.configs['flat/base'],
  ...nx.configs['flat/typescript'],
  ...nx.configs['flat/javascript'],
  ...own,
];

// Ours
export default compose({ rules: { 'no-alert': 'error' } });
`,
    );
    git('commit', '-qam', 'Compose the ESLint config');
    followSteps(fails(...megamono(...init)), repo);
    step('added the rules by hand');
    assert.match(text(config), /\/\/ Ours\nconst ownConfig = compose\(/);
    git('add', '-A');
    git('commit', '-qm', 'Set up lint', '--allow-empty');
    passes(...add('web'));
    passes(...nxRun('run', 'megamono:check'));
    passes(...nxRun('run-many', '-t', 'lint', '--parallel=1'));
    catchesViolation();
    writeFileSync(
      join(repo, 'packages/own/src/index.ts'),
      "export const own = 'own';\nalert(own);\n",
    );
    assert.match(fails(...eslint('packages/own')), /no-alert/);
  }
  step('passed');
  rmSync(repo, { recursive: true, force: true });
}

let registryLog = '';
let verdaccio;
try {
  mkdirSync(tools);
  writeFileSync(
    join(root, 'npmrc'),
    `@megamono:registry=${registry}\n//127.0.0.1:${port}/:_authToken=fixture\n`,
  );
  writeFileSync(
    join(root, 'verdaccio.json'),
    JSON.stringify({
      storage: join(root, 'storage'),
      packages: {
        '**': { access: '$all', publish: '$all', unpublish: '$all' },
      },
      log: { type: 'stdout', format: 'pretty', level: 'warn' },
      publish: { allow_offline: true },
    }),
  );
  verdaccio = spawn(
    process.execPath,
    [
      join(workspace, 'node_modules/verdaccio/bin/verdaccio'),
      '--config',
      join(root, 'verdaccio.json'),
      '--listen',
      `127.0.0.1:${port}`,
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
  // Everything under test comes from this registry; the rest from npm.
  for (const name of ['plugin', 'cli', 'nx-cloudflare'])
    passes(
      process.execPath,
      [
        npmCli,
        'publish',
        '--access=public',
        '--provenance=false',
        '--tag=latest',
        '--ignore-scripts',
      ],
      join(workspace, 'packages', name),
    );
  passes(
    process.execPath,
    [npmCli, 'install', '-g', '--prefix', tools, '@megamono/cli'],
    root,
  );
  for (const name of lanes) lane(name);
} finally {
  verdaccio?.kill();
  if (process.env.MEGAMONO_KEEP_FIXTURE) console.log(`Kept ${root}`);
  else rmSync(root, { recursive: true, force: true });
}
