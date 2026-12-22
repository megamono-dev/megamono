import { spawn } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { join, resolve } from 'node:path';
import { packageVersion } from '../package-version.mjs';
import { run, stop, waitFor } from './process.mjs';

const repository = resolve(import.meta.dirname, '../..');

/** Every package acme installs, in the order they're published locally. */
export const packages = [
  'plugin',
  'nx-apple',
  'nx-cargo',
  'nx-cloudflare',
  'cli',
  'create-megamono',
];

export function availablePort() {
  return new Promise((fulfill, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close((error) => (error ? reject(error) : fulfill(port)));
    });
  });
}

/**
 * Pack this checkout's packages into a private registry that lives and dies
 * with the build. It uses the same Verdaccio policy as the packed fixtures:
 * Megamono packages never fall through to npm, everything else does.
 */
export async function startLocalRegistry(directory) {
  await mkdir(directory, { recursive: true });
  const port = await availablePort();
  const url = `http://127.0.0.1:${port}`;
  const npmrc = join(directory, 'npmrc');
  const config = join(directory, 'verdaccio.json');
  const local = { access: '$all', publish: '$all', proxy: [] };
  // Everything else comes straight from npm, so acme's lockfile names the
  // local registry for Megamono's own packages only.
  await writeFile(
    npmrc,
    [
      'registry=https://registry.npmjs.org/',
      `@megamono:registry=${url}/`,
      `//127.0.0.1:${port}/:_authToken=local-fixture`,
      '',
    ].join('\n'),
  );
  await writeFile(
    config,
    JSON.stringify({
      storage: join(directory, 'storage'),
      uplinks: { npmjs: { url: 'https://registry.npmjs.org/' } },
      packages: {
        '@megamono/*': local,
        'create-megamono': local,
        '**': { access: '$all', proxy: 'npmjs' },
      },
      log: { type: 'stdout', format: 'pretty', level: 'warn' },
      publish: { allow_offline: true },
    }),
  );
  const server = spawn(
    process.execPath,
    [
      join(repository, 'node_modules/verdaccio/bin/verdaccio'),
      '--config',
      config,
      '--listen',
      `127.0.0.1:${port}`,
    ],
    { cwd: directory, stdio: ['ignore', 'pipe', 'pipe'] },
  );
  let log = '';
  server.stdout.on('data', (chunk) => (log += chunk));
  server.stderr.on('data', (chunk) => (log += chunk));
  try {
    await waitFor('the local registry', async () => {
      if (server.exitCode !== null)
        throw new Error(`Verdaccio stopped.\n${log}`);
      return (await fetch(`${url}/-/ping`)).ok;
    });
    const env = {
      npm_config_userconfig: npmrc,
      npm_config_cache: join(directory, 'npm-cache'),
    };
    for (const name of packages)
      await run(
        'npm',
        [
          'publish',
          `./packages/${name}`,
          '--registry',
          url,
          '--access=public',
          '--provenance=false',
          '--tag=latest',
        ],
        { cwd: repository, env },
      );
    return {
      url,
      env,
      version: await packageVersion('create-megamono'),
      stop: () => stop(server),
    };
  } catch (error) {
    await stop(server);
    throw error;
  }
}

/** A released version comes from npm, with no registry of our own. */
export async function releasedRegistry(directory, version) {
  await mkdir(directory, { recursive: true });
  const npmrc = join(directory, 'npmrc');
  const url = 'https://registry.npmjs.org';
  await writeFile(npmrc, `registry=${url}/\n`);
  const env = {
    npm_config_userconfig: npmrc,
    npm_config_cache: join(directory, 'npm-cache'),
  };
  const { stdout } = await run(
    'npm',
    ['view', `create-megamono@${version}`, 'version', '--json'],
    { cwd: directory, env },
  );
  const resolved = JSON.parse(stdout || 'null');
  if (typeof resolved !== 'string')
    throw new Error(`create-megamono@${version} isn't one released version.`);
  return { url, env, version: resolved, stop: () => Promise.resolve() };
}

export async function builtPackagesMissing() {
  const missing = [];
  for (const name of packages)
    try {
      await readFile(join(repository, 'packages', name, 'dist/index.js'));
    } catch {
      missing.push(name);
    }
  return missing;
}
