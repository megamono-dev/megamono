import { access, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  removeIfInterrupted,
  start as startProcess,
  stop,
  waitFor,
} from './process.mjs';
import { availablePort } from './registry.mjs';

/** Start the real API and daemon, run `use` with their addresses, stop them. */
export async function withServices({ root, nx, env }, use) {
  // The path has to be short: macOS allows 104 bytes for a socket.
  const folder = await mkdtemp(join(tmpdir(), 'acme-'));
  const settle = removeIfInterrupted(folder);
  const socket = join(folder, 'syncd.sock');
  const port = await availablePort();
  const started = [];
  const start = (command, args, options) => {
    const child = startProcess(command, args, {
      cwd: root,
      ...options,
      env: { ...env, ...options.env },
    });
    child.log = '';
    child.stdout.on('data', (chunk) => (child.log += chunk));
    child.stderr.on('data', (chunk) => (child.log += chunk));
    started.push(child);
    return child;
  };
  const running = (child, label, ready) =>
    waitFor(label, async () => {
      if (child.exitCode !== null) throw new Error(`It stopped.\n${child.log}`);
      return ready();
    });
  try {
    await nx(
      'run-many',
      '-t',
      'build',
      '-p',
      'acme-api,acme-syncd',
      '--parallel=1',
    );
    const api = start(process.execPath, ['apps/api/dist/main.js'], {
      env: { PORT: String(port) },
    });
    const apiUrl = `http://localhost:${port}`;
    await running(
      api,
      'the API',
      async () => (await fetch(`${apiUrl}/api/status`)).ok,
    );
    // The command people get from the README, so it's known to work.
    const [cargo, ...args] = await readmeCommand(root, 'cargo run');
    const syncd = start(cargo, args, {
      env: { ACME_SYNCD_SOCKET: socket },
    });
    await running(syncd, 'syncd', () => access(socket).then(() => true));
    return await use({
      apiUrl,
      socket,
      start,
      running,
      stopApi: () => stop(api),
    });
  } finally {
    for (const child of started.reverse()) await stop(child);
    await rm(folder, { recursive: true, force: true });
    settle();
  }
}

/** The line in acme's README that starts with `prefix`, as words. */
async function readmeCommand(root, prefix) {
  const readme = await readFile(join(root, 'README.md'), 'utf8');
  const line = readme.split('\n').find((line) => line.startsWith(prefix));
  if (!line) throw new Error(`acme's README has no \`${prefix}\` command.`);
  return line.split(' ');
}

/** What the web app's /status page says, from a server started for the purpose. */
export async function webStatus({ root }, { apiUrl, start, running }) {
  const port = await availablePort();
  const web = start(process.execPath, ['scripts/next-server.cjs', 'dev'], {
    cwd: join(root, 'apps/web'),
    env: {
      PORT: String(port),
      ACME_API_URL: apiUrl,
      NEXT_TELEMETRY_DISABLED: '1',
    },
  });
  const read = async () => {
    const response = await fetch(`http://localhost:${port}/status`);
    const page = response.ok ? await response.text() : '';
    return page.match(/<p role="status">([^<]*)<\/p>/)?.[1];
  };
  await running(web, 'the web app', read);
  return read;
}

/**
 * Run the Apple app's tests against the running services. Returns the names of
 * the tests that passed; Xcode reports a skipped test as neither.
 */
export async function appleTests(
  { run },
  { apiUrl, socket },
  target = 'test',
  args = [],
) {
  const { stdout } = await run(
    'npm',
    [
      'exec',
      '--',
      'nx',
      'run',
      `acme-apple:${target}`,
      ...args,
      '--skip-nx-cache',
      '--output-style=static',
    ],
    {
      env: {
        TEST_RUNNER_ACME_API_URL: apiUrl,
        TEST_RUNNER_ACME_SYNCD_SOCKET: socket,
      },
    },
  );
  return [
    ...stdout.matchAll(
      /Test [Cc]ase '-?\[?(?:\w+\.)?AcmeAppleTests[. ](\w+)(?:\]|\(\))?'.* passed/g,
    ),
  ].map(([, name]) => name);
}
