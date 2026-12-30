import { publishLocally } from '../../../tools/local-registry.mjs';
import { packageVersion } from '../../../tools/package-version.mjs';
import { spawn } from 'node:child_process';
import {
  access,
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  readlink,
  rm,
  writeFile,
} from 'node:fs/promises';
import { createRequire } from 'node:module';
import { connect, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const workspaceRoot = resolve(import.meta.dirname, '../../..');
// A PORT injected into this process would override every port under test.
delete process.env.PORT;
const compatibility = JSON.parse(
  await readFile(
    resolve(workspaceRoot, 'packages/create-megamono/compatibility.json'),
    'utf8',
  ),
);
const appRoots = {
  api: 'apps/api',
  apple: 'apps/apple',
  desktop: 'apps/desktop',
  extension: 'apps/extension',
  mobile: 'apps/mobile',
  site: 'apps/site',
  web: 'apps/web',
  worker: 'apps/worker',
};
const appPlatforms = {
  api: 'node',
  apple: 'apple',
  desktop: 'rust',
  extension: 'extension',
  mobile: 'mobile',
  site: 'web',
  web: 'web',
  worker: 'worker',
};
const allApps = Object.keys(appRoots).sort();
const matrixCases = [
  {
    id: 'packages-pnpm',
    apps: [],
    packages: ['core', 'client'],
    packageManager: 'pnpm',
  },
  { id: 'packages-npm', apps: [], packages: ['core'], packageManager: 'npm' },
  {
    id: 'apps-and-packages',
    apps: ['api'],
    packages: ['client'],
    packageManager: 'pnpm',
  },
  ...allApps.map((app) => ({
    id: app,
    apps: [app],
    packageManager: 'pnpm',
    ...(app === 'api'
      ? { database: { adapter: 'drizzle', name: 'events' } }
      : {}),
  })),
  { id: 'all', apps: allApps, packageManager: 'pnpm' },
  {
    id: 'named-apps',
    apps: [
      'site:marketing',
      'extension:extension-grids',
      'extension:extension-guides',
      'api',
      'web:admin',
      'web',
    ],
    packageManager: 'pnpm',
    positionalApps: true,
  },
  {
    id: 'dev-ports',
    apps: ['site', 'api'],
    packageManager: 'pnpm',
    serve: true,
  },
  {
    id: 'dev-ports-worker',
    apps: ['worker:events'],
    packageManager: 'pnpm',
    serve: true,
  },
  {
    // The only case with apps that runs for every pull request.
    id: 'web-npm',
    apps: ['web', 'api'],
    packageManager: 'npm',
    database: { adapter: 'prisma', name: 'primary' },
  },
  // npm can put Vitest in the root and a second Vite under it. Both Vites
  // must resolve the build peers even when the extension gets its own install.
  { id: 'extension-npm', apps: ['extension'], packageManager: 'npm' },
  {
    id: 'extension-mixed-npm',
    apps: ['api', 'site', 'extension:browser'],
    packageManager: 'npm',
  },
  // Expo decides the React types, and npm refuses a mix that doesn't fit.
  { id: 'web-mobile-npm', apps: ['web', 'mobile'], packageManager: 'npm' },
  // Yarn puts its own loader in NODE_OPTIONS for whatever `yarn dlx` starts.
  { id: 'yarn-dlx', apps: [], packages: ['core'], packageManager: 'yarn' },
  { id: 'yarn-dlx-site', apps: ['site'], packageManager: 'yarn' },
  {
    id: 'web-no-install',
    apps: ['web'],
    packageManager: 'npm',
    install: false,
  },
  ...['tailwind', 'panda', 'stylex'].map((styling) => ({
    id: `web-${styling}`,
    apps: ['web'],
    packageManager: 'pnpm',
    styling,
  })),
];
const requestedCases = new Set(
  (process.env.MEGAMONO_MATRIX_CASES ?? '')
    .split(',')
    .map((value) => value.trim())
    .filter(Boolean),
);
const cases = requestedCases.size
  ? matrixCases.filter(({ id }) => requestedCases.has(id))
  : matrixCases;
const verifyMode = process.env.MEGAMONO_MATRIX_VERIFY ?? 'config';
if (cases.length === 0)
  throw new Error(
    `MEGAMONO_MATRIX_CASES did not match: ${matrixCases.map(({ id }) => id).join(', ')}.`,
  );
if (!['config', 'build'].includes(verifyMode))
  throw new Error('MEGAMONO_MATRIX_VERIFY must be config or build.');

function run(command, args, options = {}) {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(command, args, {
      cwd: options.cwd ?? workspaceRoot,
      env: { ...process.env, ...options.env },
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    child.once('error', reject);
    child.once('close', (code, signal) => {
      if (code === 0) {
        resolvePromise({ stdout, stderr });
        return;
      }
      const description = `${command} ${args.join(' ')} exited ${
        code === null ? `after signal ${signal ?? 'unknown'}` : code
      }`;
      const logDirectory = resolve(workspaceRoot, 'tmp/release-qualification');
      const logPath = resolve(
        logDirectory,
        `selection-matrix-command-${process.pid}.log`,
      );
      mkdir(logDirectory, { recursive: true })
        .then(() =>
          writeFile(logPath, [description, stdout, stderr].join('\n')),
        )
        .then(
          () =>
            reject(
              new Error(
                [
                  description,
                  stdout.trim().slice(-8_000),
                  stderr.trim().slice(-4_000),
                  `Complete command output: ${logPath}`,
                ]
                  .filter(Boolean)
                  .join('\n'),
              ),
            ),
          reject,
        );
    });
  });
}

function availablePort() {
  return new Promise((resolvePromise, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (!address || typeof address === 'string') {
        server.close();
        reject(new Error('Unable to allocate a local-registry port.'));
        return;
      }
      server.close((error) => {
        if (error) reject(error);
        else resolvePromise(address.port);
      });
    });
  });
}

async function waitForRegistry(registry, child, log) {
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null)
      throw new Error(`Verdaccio exited before startup.\n${log()}`);
    try {
      const response = await fetch(registry);
      if (response.ok) return;
    } catch {
      // The registry has not bound its socket yet.
    }
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 100));
  }
  throw new Error(`Timed out waiting for Verdaccio at ${registry}.\n${log()}`);
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function parseJsonRecord(output, label) {
  for (const line of output.trim().split(/\r?\n/).reverse()) {
    if (!line.trim().startsWith('{')) continue;
    try {
      return JSON.parse(line);
    } catch {
      // Continue past package-manager and sync output that resembles JSON.
    }
  }
  throw new Error(`${label} did not emit a JSON record.\n${output}`);
}

function nxInvocation(packageManager, args) {
  if (packageManager === 'yarn')
    return { command: 'yarn', args: ['nx', ...args] };
  return packageManager === 'pnpm'
    ? { command: 'pnpm', args: ['exec', 'nx', ...args] }
    : { command: 'npm', args: ['exec', 'nx', '--', ...args] };
}

async function exists(path) {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

function appInstance(descriptor) {
  const [type, requestedName] = descriptor.split(':');
  return { type, name: requestedName ?? type };
}

/** Start a project's serve target and require its app to answer on one port. */
async function assertServes(projectName, port, { packageManager, cwd, env }) {
  assert(
    !(await answers(port)),
    `${projectName}: port ${port} was already in use before serving.`,
  );
  const invocation = nxInvocation(packageManager, ['serve', projectName]);
  const server = spawn(invocation.command, invocation.args, {
    cwd,
    env,
    detached: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  for (const stream of [server.stdout, server.stderr])
    stream.on('data', (chunk) => {
      output += chunk;
    });
  try {
    const deadline = Date.now() + 180_000;
    while (!(await answers(port))) {
      if (server.exitCode !== null || Date.now() > deadline)
        throw new Error(
          `${projectName} did not answer on port ${port}.\n${output}`,
        );
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 250));
    }
    process.stdout.write(`${projectName} answered on port ${port}.\n`);
  } finally {
    const stopped = new Promise((resolvePromise) =>
      server.once('close', resolvePromise),
    );
    if (server.exitCode === null) {
      process.kill(-server.pid, 'SIGTERM');
      await stopped;
    }
    for (let attempt = 0; attempt < 40 && (await answers(port)); attempt += 1)
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 250));
  }
}

async function answers(port) {
  try {
    await fetch(`http://localhost:${port}`, {
      signal: AbortSignal.timeout(10_000),
    });
    return true;
  } catch {
    return false;
  }
}

/** Whatever starts a server has to stop it, the tests of the apps included. */
async function assertNothingListens(id, ports) {
  const listens = (port) =>
    new Promise((resolvePromise) => {
      const socket = connect({ port, host: 'localhost' });
      const finish = (answer) => {
        socket.destroy();
        resolvePromise(answer);
      };
      socket.once('connect', () => finish(true));
      socket.once('error', () => finish(false));
    });
  for (const port of new Set(ports))
    if (await listens(port))
      throw new Error(
        `${id}: port ${port} is still in use by ${await listeners(port)}.`,
      );
}

/** Who listens on a port, so that a process that isn't ours is easy to spot. */
async function listeners(port) {
  try {
    const pids =
      process.platform === 'linux'
        ? await linuxListeners(port)
        : (
            await run('lsof', ['-nP', '-t', `-iTCP:${port}`, '-sTCP:LISTEN'])
          ).stdout.split('\n');
    const { stdout } = await run('ps', [
      ...['-ww', '-o', 'pid=,ppid=,command='],
      ...['-p', pids.filter(Boolean).join(',')],
    ]);
    return `process (pid, parent, command) ${stdout.trim()}`;
  } catch {
    return "a process that can't be identified";
  }
}

/** Playwright's image has neither lsof nor ss. */
async function linuxListeners(port) {
  const address = `:${port.toString(16).toUpperCase().padStart(4, '0')}`;
  const sockets = new Set();
  for (const file of ['/proc/net/tcp', '/proc/net/tcp6']) {
    if (!(await exists(file))) continue;
    for (const line of (await readFile(file, 'utf8')).split('\n')) {
      const [, local, , state, , , , , , inode] = line.trim().split(/\s+/);
      // 0A is a socket that listens.
      if (local?.endsWith(address) && state === '0A')
        sockets.add(`socket:[${inode}]`);
    }
  }
  const pids = (await readdir('/proc')).filter((name) => /^\d+$/.test(name));
  const matches = await Promise.all(
    pids.map(async (pid) => {
      const folder = `/proc/${pid}/fd`;
      const files = await readdir(folder).catch(() => []);
      const links = await Promise.all(
        files.map((file) => readlink(`${folder}/${file}`).catch(() => '')),
      );
      return links.some((link) => sockets.has(link));
    }),
  );
  return pids.filter((_, index) => matches[index]);
}

/** megamono.json `ports` is the only place a development port is recorded. */
async function verifyDevelopmentPorts(testCase, scope, destination, base) {
  const { packageManager } = testCase;
  const env = { ...process.env, ...base };
  const configPath = resolve(destination, 'megamono.json');
  const config = JSON.parse(await readFile(configPath, 'utf8'));
  const used = [];
  const playwright = async (name, port) => {
    const { stdout } = await run(
      process.execPath,
      [
        '--input-type=module',
        '--eval',
        "const { default: config } = await import('./playwright.config.mts'); console.log(JSON.stringify([config.use.baseURL, config.webServer.url, config.webServer.command]));",
      ],
      {
        cwd: resolve(destination, `apps/${name}-e2e`),
        env: { ...env, ...port },
      },
    );
    return JSON.parse(stdout.trim().split(/\r?\n/).at(-1));
  };
  for (const descriptor of testCase.apps) {
    const { type, name } = appInstance(descriptor);
    const projectName = `${scope}-${name}`;
    const assigned = config.ports?.[name];
    assert(
      Number.isInteger(assigned),
      `${testCase.id}: megamono.json has no port for ${name}.`,
    );
    const changed = await availablePort();
    const injected = await availablePort();
    used.push(changed, injected);
    for (const [port, PORT] of [
      [assigned, undefined],
      [changed, undefined],
      [injected, String(injected)],
    ]) {
      if (port === changed)
        await writeFile(
          configPath,
          `${JSON.stringify({ ...config, ports: { ...config.ports, [name]: changed } }, null, 2)}\n`,
          'utf8',
        );
      const injection = PORT === undefined ? {} : { PORT };
      await assertServes(projectName, port, {
        packageManager,
        // Resolution never depends on the invoking directory.
        cwd:
          port === changed ? resolve(destination, `apps/${name}`) : destination,
        env: { ...env, ...injection },
      });
      if (type === 'site' || type === 'web') {
        const [baseURL, url, command] = await playwright(name, injection);
        assert(
          baseURL === `http://localhost:${port}` &&
            url === baseURL &&
            command.endsWith(`${projectName}:serve --port=${port}`),
          `${testCase.id}: Playwright uses ${baseURL} (${command}), not port ${port}.`,
        );
        process.stdout.write(
          `${projectName}-e2e Playwright uses ${baseURL}.\n`,
        );
      }
    }
    if (type !== 'worker') {
      const lint = nxInvocation(packageManager, [
        'run',
        `${projectName}-e2e:lint`,
        '--output-style=static',
      ]);
      await run(lint.command, lint.args, { cwd: destination, env });
    }
    if (type === 'api') {
      const e2e = nxInvocation(packageManager, [
        'run',
        `${projectName}-e2e:e2e`,
        '--output-style=static',
      ]);
      await run(e2e.command, e2e.args, { cwd: destination, env });
      process.stdout.write(
        `${projectName}-e2e passed against port ${changed} from megamono.json.\n`,
      );
      await rm(configPath);
      await run(e2e.command, e2e.args, { cwd: destination, env });
      process.stdout.write(
        `${projectName}-e2e passed without megamono.json.\n`,
      );
    }
  }
  return used;
}

/**
 * What the new AGENTS.md says to run before a push, in every project, the e2e
 * ones included. Apple and Rust code compiles in scripts of its own. A mobile
 * build needs an Expo account and an `expo-doctor` that the owner picks.
 */
async function verifyTasks({ id, apps, packageManager }, scope, cwd, env) {
  const started = Date.now();
  // run-many skips a project without the target, and Nx infers an `echo` for one
  // that it can't check.
  for (const { type, name } of apps.map(appInstance)) {
    if (!['api', 'site', 'web'].includes(type)) continue;
    const project = `${scope}-${name}-e2e`;
    const show = nxInvocation(packageManager, [
      'show',
      'project',
      project,
      '--json',
    ]);
    const { stdout } = await run(show.command, show.args, { cwd, env });
    const { targets } = parseJsonRecord(stdout, `${id}: ${project} query`);
    const command = targets?.typecheck?.options?.command;
    assert(
      /^tsc --build /.test(command ?? ''),
      `${id}: ${project} has no typecheck that runs TypeScript: ${command}`,
    );
  }
  for (const [targets, skipped] of [
    ['lint,typecheck,test', ['apple', 'rust']],
    ['build', ['apple', 'mobile']],
  ]) {
    const tasks = nxInvocation(packageManager, [
      'run-many',
      `--targets=${targets}`,
      `--exclude=${skipped.map((name) => `tag:platform:${name}`).join(',')}`,
      '--parallel=1',
      '--output-style=static',
    ]);
    await run(tasks.command, tasks.args, { cwd, env });
  }
  process.stdout.write(
    `${id}: lint, typecheck, test and build passed in ${Math.round((Date.now() - started) / 1000)}s.\n`,
  );
}

async function verifyCase(root, testCase, environment, createCliPath) {
  const scope = `matrix-${testCase.id}`;
  const destination = resolve(root, scope);
  const staging = resolve(root, `megamono-${scope}-staging`);
  const npmCache = resolve(root, `npm-cache-${testCase.id}`);
  const caseEnvironment = {
    ...environment,
    npm_config_cache: npmCache,
  };
  const packageManager = testCase.packageManager;
  process.stdout.write(
    `create-megamono selection matrix: ${testCase.id} (${testCase.apps.join(',')})\n`,
  );
  // Yarn's case starts the way that a reader starts it.
  const [command, ...start] =
    packageManager === 'yarn'
      ? [
          'yarn',
          'dlx',
          `create-megamono@${await packageVersion('create-megamono')}`,
        ]
      : [process.execPath, createCliPath];
  const created = await run(
    command,
    [
      ...start,
      `Matrix ${testCase.id}`,
      `--directory=${scope}`,
      ...(testCase.positionalApps
        ? testCase.apps
        : [`--apps=${testCase.apps.join(',')}`]),
      ...(testCase.styling ? [`--styling=${testCase.styling}`] : []),
      ...(testCase.packages
        ? [
            `--packages=${testCase.packages.join(',')}`,
            '--package-access=restricted',
          ]
        : []),
      `--package-manager=${packageManager}`,
      ...(testCase.database
        ? [
            `--database-adapter=${testCase.database.adapter}`,
            `--database-name=${testCase.database.name}`,
          ]
        : []),
      `--install=${String(testCase.install ?? true)}`,
      '--interactive=false',
      `--verify=${verifyMode}`,
    ],
    {
      cwd: root,
      env: caseEnvironment,
    },
  );
  assert(
    created.stdout.includes('megamono:check'),
    `${testCase.id}: packed CLI did not execute config verification.`,
  );
  assert(await exists(destination), `${testCase.id}: destination is missing.`);
  assert(
    !(await exists(staging)),
    `${testCase.id}: staging remained after atomic commit.`,
  );
  if (testCase.install === false) {
    assert(
      !(await exists(resolve(destination, 'node_modules'))),
      `${testCase.id}: no-install destination retained node_modules.`,
    );
    const installInvocation =
      packageManager === 'pnpm'
        ? { command: 'pnpm', args: ['install', '--frozen-lockfile'] }
        : { command: 'npm', args: ['ci'] };
    await run(installInvocation.command, installInvocation.args, {
      cwd: destination,
      env: caseEnvironment,
    });
  }

  // A new workspace starts with a current map, the database included.
  const agentsCheck = nxInvocation(packageManager, [
    'run',
    'megamono:agents',
    '--check',
    '--output-style=static',
  ]);
  await run(agentsCheck.command, agentsCheck.args, {
    cwd: destination,
    env: caseEnvironment,
  });
  const megamono = JSON.parse(
    await readFile(resolve(destination, 'megamono.json'), 'utf8'),
  );
  const ports = Object.values(megamono.ports ?? {});
  // With MEGAMONO_MATRIX_VERIFY=build, the browser and API tests have now run.
  await assertNothingListens(testCase.id, ports);
  const expectedPlatforms = [
    ...new Set([
      ...(testCase.packages?.length ? ['node'] : []),
      ...testCase.apps.map((app) => appPlatforms[appInstance(app).type]),
    ]),
  ].sort();
  assert(
    JSON.stringify(megamono.platforms) === JSON.stringify(expectedPlatforms),
    `${testCase.id}: expected platforms ${expectedPlatforms.join(',')}, received ${JSON.stringify(megamono.platforms)}.`,
  );
  if (testCase.database) {
    const { adapter, name } = testCase.database;
    const projectName = `${scope}-${adapter}-${name}`;
    const expectedRoot = `libs/${adapter}/${name}`;
    const schema =
      adapter === 'prisma'
        ? `${expectedRoot}/prisma/schema.prisma`
        : `${expectedRoot}/drizzle.config.ts`;
    assert(
      JSON.stringify(megamono.databases?.[name]) ===
        JSON.stringify({ adapter, project: projectName, schema }),
      `${testCase.id}: Megamono database mapping is incorrect.`,
    );
    const playstack = JSON.parse(
      await readFile(resolve(destination, 'playstack.json'), 'utf8'),
    );
    const expectedTarget =
      adapter === 'prisma'
        ? `${expectedRoot}/prisma`
        : `${expectedRoot}/src/schema`;
    assert(
      JSON.stringify(playstack.databases?.[name]) ===
        JSON.stringify({
          adapter,
          ...(adapter === 'drizzle' ? { dialect: 'postgresql' } : {}),
          target: expectedTarget,
        }),
      `${testCase.id}: Playstack database target is incorrect.`,
    );
    const showDatabase = nxInvocation(packageManager, [
      'show',
      'project',
      projectName,
      '--json',
    ]);
    const databaseProject = parseJsonRecord(
      (
        await run(showDatabase.command, showDatabase.args, {
          cwd: destination,
          env: caseEnvironment,
        })
      ).stdout,
      `${testCase.id}: database project query`,
    );
    assert(
      databaseProject.root === expectedRoot &&
        databaseProject.tags.includes('type:data') &&
        databaseProject.tags.includes(`database:${adapter}`),
      `${testCase.id}: generated database project does not match its adapter contract.`,
    );
    const validateDatabase = nxInvocation(packageManager, [
      'run',
      `${projectName}:validate`,
      '--output-style=static',
    ]);
    await run(validateDatabase.command, validateDatabase.args, {
      cwd: destination,
      env: caseEnvironment,
    });
  }

  const healthInvocation = nxInvocation(packageManager, [
    'run',
    'megamono-docs:health',
    '--output-style=static',
  ]);
  await run(healthInvocation.command, healthInvocation.args, {
    cwd: destination,
    env: caseEnvironment,
  });
  const health = JSON.parse(
    await readFile(resolve(destination, '.megamono/health.json'), 'utf8'),
  );
  assert(
    health.schemaVersion === 1 && Array.isArray(health.findings),
    `${testCase.id}: packed health executor did not emit a valid report.`,
  );
  assert(
    !health.findings.some(({ fingerprint }) =>
      fingerprint.startsWith('database:'),
    ),
    `${testCase.id}: generated database configuration failed Megamono health.`,
  );
  const packageManifest = JSON.parse(
    await readFile(resolve(destination, 'package.json'), 'utf8'),
  );
  assert(
    packageManifest.packageManager.startsWith(`${packageManager}@`),
    `${testCase.id}: packageManager does not record ${packageManager}.`,
  );
  assert(
    (await exists(resolve(destination, 'pnpm-lock.yaml'))) ===
      (packageManager === 'pnpm') &&
      (await exists(resolve(destination, 'package-lock.json'))) ===
        (packageManager === 'npm') &&
      (await exists(resolve(destination, 'yarn.lock'))) ===
        (packageManager === 'yarn'),
    `${testCase.id}: generated lockfile does not match ${packageManager}.`,
  );
  assert(
    packageManifest.engines.node ===
      `>=${compatibility.runtimePolicy.node.minimum.split('.', 1)[0]}`,
    `${testCase.id}: engines.node is ${packageManifest.engines.node}.`,
  );
  assert(
    (await readFile(resolve(destination, '.nvmrc'), 'utf8')).trim() ===
      compatibility.runtimePolicy.node.recommended,
    `${testCase.id}: .nvmrc doesn't pin the recommended Node.`,
  );
  const healthWorkflow = await readFile(
    resolve(destination, '.github/workflows/megamono-health.yml'),
    'utf8',
  );
  assert(
    /cron:\s*['"]17 9 \* \* 1['"]/.test(healthWorkflow) &&
      healthWorkflow.includes('issues: write') &&
      !/^\s{2}pull_request:/m.test(healthWorkflow),
    `${testCase.id}: generated health workflow does not match the scheduled issue contract.`,
  );
  const ciPath = (await exists(
    resolve(destination, '.github/workflows/ci.yml'),
  ))
    ? resolve(destination, '.github/workflows/ci.yml')
    : resolve(destination, '.github/workflows/megamono-ci.yml');
  const ciWorkflow = await readFile(ciPath, 'utf8');
  assert(
    ciWorkflow.includes('actions/checkout@v7') &&
      ciWorkflow.includes('fetch-depth: 0') &&
      ciWorkflow.includes('nrwl/nx-set-shas@v5') &&
      ciWorkflow.includes(
        {
          npm: 'npm exec nx -- affected -t lint typecheck test build',
          pnpm: 'pnpm exec nx affected -t lint typecheck test build',
          yarn: 'yarn nx affected -t lint typecheck test build',
        }[packageManager],
      ) &&
      !ciWorkflow.includes('contents: write'),
    `${testCase.id}: generated CI workflow does not match the affected contract.`,
  );
  assert(
    ciWorkflow.includes('runs-on: macos-latest') ===
      testCase.apps.some((app) => appInstance(app).type === 'apple'),
    `${testCase.id}: generated CI Apple job does not match the selected platforms.`,
  );
  assert(
    ciWorkflow.includes('dtolnay/rust-toolchain@stable') ===
      testCase.apps.some((app) => appInstance(app).type === 'desktop'),
    `${testCase.id}: generated CI Rust toolchain does not match the selected platforms.`,
  );
  const gitignore = await readFile(resolve(destination, '.gitignore'), 'utf8');
  assert(
    gitignore.includes('.megamono/health.json'),
    `${testCase.id}: generated health report is not ignored.`,
  );
  const eslintConfig = await readFile(
    resolve(destination, 'eslint.config.mjs'),
    'utf8',
  );
  assert(
    eslintConfig.includes("from '@megamono/plugin/eslint'") &&
      eslintConfig.includes('megamonoPlugin.createConfig(megamonoConfig)'),
    `${testCase.id}: generated ESLint config is not wired to Megamono rules.`,
  );

  for (const name of testCase.packages ?? []) {
    const manifest = JSON.parse(
      await readFile(
        resolve(destination, 'packages', name, 'package.json'),
        'utf8',
      ),
    );
    assert(
      manifest.name === `@${scope}/${name}` && manifest.private !== true,
      `${testCase.id}: package identity is incorrect.`,
    );
    assert(
      manifest.publishConfig.access === 'restricted' && manifest.exports['.'],
      `${testCase.id}: package access or exports are missing.`,
    );
    const nx = JSON.parse(
      await readFile(resolve(destination, 'nx.json'), 'utf8'),
    );
    assert(
      nx.release.projects.includes(`${scope}-${name}`),
      `${testCase.id}: package is missing from release selection.`,
    );
    assert(
      await exists(
        resolve(destination, '.github/workflows/megamono-release.yml'),
      ),
      `${testCase.id}: release workflow is missing.`,
    );
    const build = nxInvocation(packageManager, [
      'run',
      `${scope}-${name}:build`,
    ]);
    await run(build.command, build.args, {
      cwd: destination,
      env: caseEnvironment,
    });
    assert(
      await exists(resolve(destination, 'packages', name, 'dist/index.js')),
      `${testCase.id}: built package entry is missing.`,
    );
    assert(
      await exists(resolve(destination, 'packages', name, 'dist/index.d.ts')),
      `${testCase.id}: built declarations are missing.`,
    );
  }

  for (const descriptor of testCase.apps) {
    const { type: app, name } = appInstance(descriptor);
    const projectName = `${scope}-${name}`;
    const showProject = nxInvocation(packageManager, [
      'show',
      'project',
      projectName,
      '--json',
    ]);
    const project = parseJsonRecord(
      (
        await run(showProject.command, showProject.args, {
          cwd: destination,
          env: caseEnvironment,
        })
      ).stdout,
      `${testCase.id}: ${projectName} project query`,
    );
    assert(
      project.root === `apps/${name}`,
      `${testCase.id}: ${projectName} root is ${project.root}.`,
    );
    assert(
      project.tags.includes(`platform:${appPlatforms[app]}`),
      `${testCase.id}: ${projectName} platform tag is missing.`,
    );
    // The resolved graph joins generated tags with each plugin's inferred ones.
    assert(
      project.tags.filter((tag) => tag.startsWith('app:')).join() ===
        `app:${app}`,
      `${testCase.id}: ${projectName} needs one app:${app} tag; found ${project.tags.join(', ')}.`,
    );
    assert(
      project.tags.includes(`scope:${scope}`),
      `${testCase.id}: ${projectName} scope tag is missing.`,
    );
    assert(
      project.projectType === 'application',
      `${testCase.id}: ${projectName} is not an application project.`,
    );
    if (project.targets?.lint) {
      const lintInvocation = nxInvocation(packageManager, [
        'run',
        `${projectName}:lint`,
        '--output-style=static',
      ]);
      await run(lintInvocation.command, lintInvocation.args, {
        cwd: destination,
        env: caseEnvironment,
      });
    }
    if (app === 'site' || app === 'web') {
      assert(
        await exists(
          resolve(destination, `apps/${name}`, 'src/pages/index.tsx'),
        ),
        `${testCase.id}: ${projectName} did not use the required Pages Router.`,
      );
      assert(
        !(await exists(resolve(destination, `apps/${name}`, 'src/app'))),
        `${testCase.id}: ${projectName} unexpectedly emitted App Router files.`,
      );
    }
    if (app === 'mobile' && packageManager === 'pnpm') {
      // Matching versions can still have different peer contexts. Compare
      // actual resolutions through a native module that consumes Expo.
      const mobile = createRequire(
        resolve(destination, project.root, 'package.json'),
      );
      const expo = createRequire(mobile.resolve('expo/package.json'));
      const keepAwake = createRequire(
        expo.resolve('expo-keep-awake/package.json'),
      );
      assert(
        keepAwake.resolve('expo/package.json') ===
          mobile.resolve('expo/package.json'),
        `${testCase.id}: expo-keep-awake resolves a second Expo installation.`,
      );
      assert(
        expo.resolve('react-native/package.json') ===
          mobile.resolve('react-native/package.json'),
        `${testCase.id}: Expo resolves a second React Native installation.`,
      );
    }
    if (app === 'extension' && packageManager === 'npm') {
      const extension = JSON.parse(
        await readFile(
          resolve(destination, project.root, 'package.json'),
          'utf8',
        ),
      );
      for (const peer of ['esbuild', 'yaml']) {
        const pin = extension.devDependencies[peer];
        assert(
          pin && packageManifest.devDependencies[peer] === pin,
          `${testCase.id}: npm needs ${peer}@${pin} at the root for hoisted Vitest.`,
        );
      }
    }
    if (app === 'worker') {
      for (const target of ['dev', 'deploy', 'typegen', 'tail']) {
        assert(
          project.targets?.[target],
          `${testCase.id}: ${projectName} is missing inferred ${target}.`,
        );
      }
      assert(
        !project.targets?.build,
        `${testCase.id}: ${projectName} unexpectedly inferred build.`,
      );
      assert(
        project.metadata?.['megamono:cloudflare']?.schemaVersion === 1,
        `${testCase.id}: ${projectName} is missing normalized Cloudflare metadata.`,
      );
    }
  }

  const agents = await readFile(resolve(destination, 'AGENTS.md'), 'utf8');
  const claude = await readFile(resolve(destination, 'CLAUDE.md'), 'utf8');
  assert(agents.trim().length > 0, `${testCase.id}: AGENTS.md is empty.`);
  for (const project of [
    ...testCase.apps.map((app) => appInstance(app).name),
    ...(testCase.packages ?? []),
    ...(testCase.database
      ? [`${testCase.database.adapter}-${testCase.database.name}`]
      : []),
  ])
    assert(
      agents.includes(`| ${scope}-${project} |`),
      `${testCase.id}: the map in AGENTS.md doesn't list ${scope}-${project}.`,
    );
  assert(
    claude.trim() === '@AGENTS.md',
    `${testCase.id}: CLAUDE.md is not the canonical pointer.`,
  );
  const managedSkill = resolve(
    destination,
    '.agents/skills/structure-review/SKILL.md',
  );
  const managedProvenance = resolve(destination, '.megamono/artifacts.json');
  assert(
    (await exists(managedSkill)) && (await exists(managedProvenance)),
    `${testCase.id}: managed Megamono skills were not installed.`,
  );
  const provenance = JSON.parse(await readFile(managedProvenance, 'utf8'));
  const skillArtifact = provenance.artifacts.find(
    ({ id }) => id === 'skill.structure-review',
  );
  assert(
    skillArtifact?.state === 'managed' &&
      /^sha256:[a-f0-9]{64}$/.test(skillArtifact.templateHash),
    `${testCase.id}: managed skill provenance is invalid.`,
  );
  await verifyTasks(testCase, scope, destination, caseEnvironment);
  if (testCase.serve)
    ports.push(
      ...(await verifyDevelopmentPorts(
        testCase,
        scope,
        destination,
        caseEnvironment,
      )),
    );
  await assertNothingListens(testCase.id, ports);
  await rm(destination, { recursive: true, force: true });
  await rm(npmCache, { recursive: true, force: true });
  process.stdout.write(
    `create-megamono selection matrix passed: ${testCase.id}\n`,
  );
}

const temporaryRoot = await mkdtemp(
  join(tmpdir(), 'megamono-create-selection-matrix-e2e-'),
);
const npmConfig = resolve(temporaryRoot, 'npmrc');
const registryConfig = resolve(temporaryRoot, 'verdaccio.json');
const commandBin = resolve(temporaryRoot, 'bin');
const consumerRegistry = process.env.MEGAMONO_MATRIX_REGISTRY?.replace(
  /\/+$/,
  '',
);
if (consumerRegistry) {
  const url = new URL(consumerRegistry);
  const publicNpm =
    url.protocol === 'https:' && url.hostname === 'registry.npmjs.org';
  const localFixture =
    url.protocol === 'http:' &&
    ['127.0.0.1', 'localhost'].includes(url.hostname);
  assert(
    (publicNpm || localFixture) &&
      !url.username &&
      !url.password &&
      url.pathname === '/' &&
      !url.search &&
      !url.hash,
    'Consumer registry must be public npm or a local test registry, without credentials.',
  );
  process.stdout.write(
    `Using read-only consumer registry: ${consumerRegistry}\n`,
  );
}
const port = consumerRegistry ? undefined : await availablePort();
const registry = consumerRegistry ?? `http://127.0.0.1:${port}`;

await writeFile(
  npmConfig,
  `registry=https://registry.npmjs.org/\n@megamono:registry=${registry}\n${consumerRegistry ? '' : `//127.0.0.1:${port}/:_authToken=local-e2e-token\n`}`,
  'utf8',
);
await mkdir(commandBin);
// Node 26 does not bundle Corepack. Install the tested consumer CLIs in this
// fixture instead of borrowing global managers or relying on Corepack shims.
const consumerTools = resolve(temporaryRoot, 'consumer-tools');
await run(
  'npm',
  [
    'install',
    '--prefix',
    consumerTools,
    '--ignore-scripts',
    '--no-audit',
    '--no-fund',
    `npm@${process.env.MEGAMONO_MATRIX_NPM ?? compatibility.packageManagers.npm}`,
    `pnpm@${process.env.MEGAMONO_MATRIX_PNPM ?? compatibility.packageManagers.pnpm}`,
    // The `yarn` package on npm is Yarn 1.
    `@yarnpkg/cli-dist@${compatibility.packageManagers.yarn}`,
  ],
  {
    cwd: temporaryRoot,
    env: {
      npm_config_userconfig: npmConfig,
      npm_config_cache: resolve(temporaryRoot, 'npm-cache-tools'),
    },
  },
);
for (const manager of ['npm', 'pnpm', 'yarn']) {
  // pnpm 12 ships a script with no shebang, which only a shell can start.
  const cli = resolve(consumerTools, 'node_modules/.bin', manager);
  await writeFile(
    resolve(commandBin, manager),
    `#!/bin/sh\nexec ${JSON.stringify(cli)} "$@"\n`,
    'utf8',
  );
  await chmod(resolve(commandBin, manager), 0o755);
}
await writeFile(
  registryConfig,
  `${JSON.stringify(
    {
      storage: resolve(temporaryRoot, 'registry-storage'),
      uplinks: {
        npmjs: { url: 'https://registry.npmjs.org/' },
      },
      packages: {
        // Local packages must never fall through to their published npm versions.
        '@megamono/*': {
          access: '$all',
          publish: '$all',
          unpublish: '$all',
          proxy: [],
        },
        'create-megamono': {
          access: '$all',
          publish: '$all',
          unpublish: '$all',
          proxy: [],
        },
        '**': {
          access: '$all',
          publish: '$all',
          unpublish: '$all',
          proxy: 'npmjs',
        },
      },
      log: { type: 'stdout', format: 'pretty', level: 'warn' },
      publish: { allow_offline: true },
    },
    null,
    2,
  )}\n`,
  'utf8',
);

const verdaccio = consumerRegistry
  ? undefined
  : spawn(
      // The registry is a tool here, and Verdaccio refuses a Node prerelease.
      process.env.MEGAMONO_MATRIX_REGISTRY_NODE ?? process.execPath,
      [
        resolve(workspaceRoot, 'node_modules/verdaccio/bin/verdaccio'),
        '--config',
        registryConfig,
        '--listen',
        `127.0.0.1:${port}`,
      ],
      { cwd: workspaceRoot, shell: false, stdio: ['ignore', 'pipe', 'pipe'] },
    );
let registryLog = '';
verdaccio?.stdout.on('data', (chunk) => {
  registryLog += chunk;
});
verdaccio?.stderr.on('data', (chunk) => {
  registryLog += chunk;
});

let succeeded = false;
try {
  if (verdaccio) await waitForRegistry(registry, verdaccio, () => registryLog);
  const environment = {
    NX_DAEMON: 'false',
    npm_config_userconfig: npmConfig,
    PATH: `${commandBin}:${process.env.PATH ?? ''}`,
    // Yarn doesn't read .npmrc, and these packages were published just now.
    YARN_NPM_REGISTRY_SERVER: registry,
    YARN_UNSAFE_HTTP_WHITELIST: '127.0.0.1',
    YARN_NPM_MINIMAL_AGE_GATE: '0',
    YARN_ENABLE_IMMUTABLE_INSTALLS: 'false',
    YARN_ENABLE_TELEMETRY: 'false',
    YARN_GLOBAL_FOLDER: resolve(temporaryRoot, 'yarn-global'),
    ...(verifyMode === 'build'
      ? {
          PLAYWRIGHT_BROWSERS_PATH: resolve(
            temporaryRoot,
            'playwright-browsers',
          ),
        }
      : {}),
  };
  const publishCache = resolve(temporaryRoot, 'npm-cache-publish');
  if (!consumerRegistry)
    await publishLocally({
      url: registry,
      directory: temporaryRoot,
      sources: [
        './packages/plugin',
        './packages/nx-apple',
        './packages/nx-cargo',
        './packages/nx-cloudflare',
        './packages/nx-extension',
        './packages/cli',
        './packages/create-megamono',
      ].map((path) => resolve(workspaceRoot, path)),
    });
  const launcher = resolve(temporaryRoot, 'launcher');
  await mkdir(launcher);
  await writeFile(
    resolve(launcher, 'package.json'),
    '{"name":"create-megamono-matrix-launcher","private":true}\n',
    'utf8',
  );
  await run(
    'npm',
    [
      'install',
      '--save-exact',
      `create-megamono@${await packageVersion('create-megamono')}`,
      '--registry',
      registry,
    ],
    { cwd: launcher, env: { ...environment, npm_config_cache: publishCache } },
  );
  const createCliPath = resolve(
    launcher,
    'node_modules/create-megamono/dist/cli.js',
  );
  assert(await exists(createCliPath), 'Packed create-megamono CLI is missing.');
  if (
    verifyMode === 'build' &&
    cases.some(({ apps }) =>
      apps.some((app) => ['web', 'site'].includes(appInstance(app).type)),
    )
  ) {
    // Provision matching browsers privately rather than relying on a host cache.
    process.stdout.write(
      'Preparing private Playwright browsers for build verification.\n',
    );
    await run(
      'npm',
      [
        'install',
        '--save-exact',
        `@playwright/test@${compatibility.scaffoldPackages['@playwright/test']}`,
      ],
      {
        cwd: launcher,
        env: { ...environment, npm_config_cache: publishCache },
      },
    );
    await run(
      'npm',
      ['exec', 'playwright', '--', 'install', 'chromium', 'firefox', 'webkit'],
      { cwd: launcher, env: environment },
    );
  }
  await rm(publishCache, { recursive: true, force: true });

  for (const testCase of cases) {
    await verifyCase(temporaryRoot, testCase, environment, createCliPath);
  }
  succeeded = true;
  process.stdout.write(
    requestedCases.size
      ? `create-megamono selection matrix passed requested cases: ${cases.map(({ id }) => id).join(',')}.\n`
      : 'create-megamono selection matrix passed: every app independently, the all-app combination, named sibling instances, and npm, pnpm and Yarn generated outputs.\n',
  );
} finally {
  if (verdaccio) {
    verdaccio.kill('SIGTERM');
    await new Promise((resolvePromise) => {
      if (verdaccio.exitCode !== null) resolvePromise();
      else verdaccio.once('exit', resolvePromise);
    });
  }
  if (succeeded) await rm(temporaryRoot, { recursive: true, force: true });
  else
    process.stderr.write(
      `Retained failed selection-matrix fixture: ${temporaryRoot}\n`,
    );
}
