import { execFile } from 'node:child_process';
import {
  cp,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { resolveConsumerNpmCli } from './consumer-npm.mjs';

const run = promisify(execFile);
const closedProxy = 'http://127.0.0.1:9/';
const registries = ['registry', '@megamono:registry'];
const allRegistries = [...registries, '@playstack:registry'];

// Start with an empty environment. npm accepts settings in any letter case,
// including a second userconfig. Neither credentials nor proxy settings belong
// to the process that publishes a fixture.
async function npm(args, { cwd, env }) {
  const { PATH, SystemRoot } = process.env;
  const cli = resolveConsumerNpmCli({ env: { PATH } });
  return run(process.execPath, [cli, ...args], {
    cwd,
    env: { PATH, SystemRoot, ...env },
    timeout: 120_000,
    maxBuffer: 8_000_000,
  });
}

/** Copy a built package without anything that names a registry. */
export async function copyPackage(from, to) {
  await cp(from, to, {
    recursive: true,
    filter: async (path) => {
      if (['node_modules', '.npmrc'].includes(basename(path).toLowerCase()))
        return false;
      if ((await lstat(path)).isSymbolicLink())
        throw new Error(`Cannot publish a fixture through a symlink: ${path}`);
      return true;
    },
  });
  const path = join(to, 'package.json');
  const manifest = JSON.parse(await readFile(path, 'utf8'));
  delete manifest.publishConfig;
  await writeFile(path, `${JSON.stringify(manifest, null, 2)}\n`);
}

/** Stop unless npm, in the actual publish folder, agrees on every registry. */
export async function requireRegistry(registry, options, keys = registries) {
  for (const key of keys) {
    const { stdout } = await npm(['config', 'get', key], options);
    if (stdout.trim() !== registry)
      throw new Error(
        `Nothing was published: npm's ${key} is ${stdout.trim()} in ${options.cwd}, not ${registry}.`,
      );
  }
}

/** The extension fixture also accepts a previously packed npm tarball. */
async function packageSource(source, folder) {
  if (!(await lstat(source)).isFile()) return source;
  await mkdir(folder);
  await run('tar', ['-xzf', resolve(source), '-C', folder, '--no-same-owner'], {
    env: { PATH: process.env.PATH },
    timeout: 30_000,
  });
  return join(folder, 'package');
}

/** Publish a whole batch to the fixture's loopback Verdaccio server only. */
export async function publishLocally({
  url,
  directory,
  sources,
  dryRun = false,
}) {
  if (!/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}\/?$/.test(url))
    throw new Error(`${url} isn't a registry on this machine.`);
  const address = new URL(url);
  const registry = address.href;
  await mkdir(directory, { recursive: true });
  const scratch = await mkdtemp(join(resolve(directory), 'publish-'));
  try {
    const npmrc = join(scratch, 'npmrc');
    await writeFile(
      npmrc,
      [
        ...allRegistries.map((key) => `${key}=${registry}`),
        `//${address.host}/:_authToken=local-fixture`,
        '',
      ].join('\n'),
    );
    const env = {
      HOME: scratch,
      npm_config_userconfig: npmrc,
      npm_config_globalconfig: join(scratch, 'no-global-npmrc'),
      npm_config_cache: join(scratch, 'npm-cache'),
      npm_config_registry: registry,
      npm_config_proxy: closedProxy,
      npm_config_https_proxy: closedProxy,
      npm_config_noproxy: '127.0.0.1',
      npm_config_update_notifier: 'false',
    };
    const copies = [];
    for (const [index, source] of sources.entries()) {
      const cwd = join(scratch, String(index));
      const from = await packageSource(source, join(scratch, `tar-${index}`));
      await copyPackage(from, cwd);
      const { name } = JSON.parse(
        await readFile(join(cwd, 'package.json'), 'utf8'),
      );
      const scope = name.startsWith('@') ? name.split('/')[0] : undefined;
      if (scope && !allRegistries.includes(`${scope}:registry`))
        throw new Error(`No local registry configured for ${name}.`);
      await requireRegistry(registry, { cwd, env }, allRegistries);
      copies.push(cwd);
    }

    // Check all packages before attempting the first publish.
    const output = [];
    for (const cwd of copies) {
      const { stdout, stderr } = await npm(
        [
          'publish',
          ...allRegistries.map((key) => `--${key}=${registry}`),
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
    return output;
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}
