import { cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { basename, join, resolve } from 'node:path';
import { packageVersion } from '../package-version.mjs';
import { run, start, stop, waitFor } from './process.mjs';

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
 * Publish copies of packages to a registry on this machine, and nowhere else.
 *
 * A registry can be named in five places, and one named for a scope beats
 * `--registry`. So the copies have no .npmrc and no publishConfig, npm gets
 * settings of its own, and each folder has to resolve both registries to `url`
 * before anything is published. npm's HTTPS traffic goes to a closed port, so
 * a mistake here can't reach npm either.
 */
export async function publishLocally({
  url,
  directory,
  names = packages,
  from = join(repository, 'packages'),
  dryRun = false,
}) {
  const address = new URL(url);
  if (address.protocol !== 'http:' || address.hostname !== '127.0.0.1')
    throw new Error(`${url} isn't a registry on this machine.`);
  const registry = address.href;
  await mkdir(directory, { recursive: true });
  const npmrc = join(directory, 'publish-npmrc');
  await writeFile(
    npmrc,
    [
      `registry=${registry}`,
      `@megamono:registry=${registry}`,
      `//${address.host}/:_authToken=local-fixture`,
      '',
    ].join('\n'),
  );
  const env = {
    npm_config_userconfig: npmrc,
    npm_config_globalconfig: join(directory, 'no-global-npmrc'),
    npm_config_cache: join(directory, 'npm-cache'),
    npm_config_https_proxy: 'http://127.0.0.1:9/',
    npm_config_noproxy: '127.0.0.1',
    npm_config_update_notifier: 'false',
  };
  const copies = [];
  for (const name of names) {
    const cwd = join(directory, 'packages', name);
    await copyPackage(join(from, name), cwd);
    copies.push(cwd);
  }
  for (const cwd of copies) await requireRegistry(registry, { cwd, env });
  const output = [];
  for (const cwd of copies) {
    const { stdout, stderr } = await run(
      'npm',
      [
        'publish',
        `--registry=${registry}`,
        `--@megamono:registry=${registry}`,
        '--access=public',
        '--provenance=false',
        '--tag=latest',
        '--ignore-scripts',
        ...(dryRun ? ['--dry-run'] : []),
      ],
      { cwd, env },
    );
    output.push(stdout + stderr);
  }
  await rm(join(directory, 'packages'), { recursive: true, force: true });
  return output;
}

/** Copy a package without anything that names a registry. */
export async function copyPackage(from, to) {
  await cp(from, to, {
    recursive: true,
    filter: (path) => !['node_modules', '.npmrc'].includes(basename(path)),
  });
  const path = join(to, 'package.json');
  const manifest = JSON.parse(await readFile(path, 'utf8'));
  delete manifest.publishConfig;
  await writeFile(path, `${JSON.stringify(manifest, null, 2)}\n`);
}

/** Stop unless npm, run here, would use `registry` for every package. */
export async function requireRegistry(registry, { cwd, env }) {
  for (const key of ['registry', '@megamono:registry']) {
    const { stdout } = await run('npm', ['config', 'get', key], { cwd, env });
    if (stdout.trim() !== registry)
      throw new Error(
        `Nothing was published: npm's ${key} is ${stdout.trim()} in ${cwd}, not ${registry}.`,
      );
  }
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
  const server = start(
    process.execPath,
    [
      join(repository, 'node_modules/verdaccio/bin/verdaccio'),
      '--config',
      config,
      '--listen',
      `127.0.0.1:${port}`,
    ],
    { cwd: directory },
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
    await publishLocally({ url, directory: join(directory, 'publish') });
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
