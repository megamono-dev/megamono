#!/usr/bin/env node
import {
  access,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';
import { compareGraph } from './graph.mjs';
import {
  gitIdentity,
  removeIfInterrupted,
  run as runCommand,
} from './process.mjs';
import {
  builtPackagesMissing,
  releasedRegistry,
  startLocalRegistry,
} from './registry.mjs';
import { steps } from './steps.mjs';

const help = `Usage: node tools/acme/build.mjs [options]

Build the example workspace, acme, from scratch with Megamono's generators.

  --out=<folder>       Where to put it. It must be empty or missing, and
                       outside any Git repository. An interrupted run leaves
                       what it made there. Default: a temporary folder.
  --version=<version>  Use this released version from npm. Default: pack the
                       packages in this checkout, which have to be built first.
  --skip-tests         Compare the graph and stop there.
  --list               List the steps and stop.
`;

const create = [
  'Acme',
  'site',
  'web',
  'api',
  'worker:edge',
  'apple:macos+ios',
  '--apple-target-layout=separate',
  '--styling=css-modules',
  '--package-manager=npm',
  '--interactive=false',
  '--verify=config',
];

const exists = (path) =>
  access(path).then(
    () => true,
    () => false,
  );

/** Where create-megamono works before it moves the workspace into place. */
const stagingFolder = (root) => join(dirname(root), 'megamono-acme-staging');

async function checkStagingFolder(root) {
  const staging = stagingFolder(root);
  if (await exists(staging))
    throw new Error(
      `create-megamono needs ${staging}, which already exists. Move or remove it first.`,
    );
}

async function checkDestination(root) {
  await checkStagingFolder(root);
  if ((await exists(root)) && (await readdir(root)).length > 0)
    throw new Error(`${root} isn't empty. Remove it, or choose another --out.`);
  for (let folder = dirname(root); ; folder = dirname(folder)) {
    if (await exists(join(folder, '.git')))
      throw new Error(
        `${root} is inside the Git repository at ${folder}. Choose an --out outside it.`,
      );
    if (folder === dirname(folder)) break;
  }
}

/**
 * Build acme and compare its graph. Returns the finished workspace and the
 * commands to work in it; call `close()` when you're done with them. Without
 * `out`, `close({ keep: false })` removes the workspace too.
 */
export async function buildAcme({
  out,
  version,
  log = (message) => process.stdout.write(`${message}\n`),
} = {}) {
  await checkDestination(resolve(out ?? join(tmpdir(), 'acme-build', 'acme')));
  if (!version) {
    const missing = await builtPackagesMissing();
    if (missing.length)
      throw new Error(
        `Build the packages first: pnpm exec nx run-many -t build -p ${missing.join(' ')}`,
      );
  }
  const work = await mkdtemp(join(tmpdir(), 'acme-build-'));
  const root = out ? resolve(out) : join(work, 'acme');
  const removeWork = () => rm(work, { recursive: true, force: true });
  const settle = removeIfInterrupted(work);
  let registry;
  // Without --out, the workspace is in `work`. After an interruption, `work` is
  // still temporary when this process ends, and goes then.
  const close = async ({ keep = !out, error } = {}) => {
    await registry?.stop();
    if (error?.interrupted) return;
    if (!keep) await removeWork();
    for (const name of ['registry', 'cli'])
      await rm(join(work, name), { recursive: true, force: true });
    settle();
  };
  try {
    await mkdir(dirname(root), { recursive: true });
    registry = version
      ? await releasedRegistry(join(work, 'registry'), version)
      : await startLocalRegistry(join(work, 'registry'));
    const env = {
      ...registry.env,
      NX_DAEMON: 'false',
      NX_TUI: 'false',
      CARGO_TERM_COLOR: 'never',
      ...gitIdentity,
    };
    const cli = join(work, 'cli');
    const run = (command, args, options = {}) =>
      runCommand(command, args, {
        cwd: root,
        ...options,
        env: { ...env, ...options.env },
      });
    const npm = (...args) => run('npm', args);
    const nx = (...args) => run('npm', ['exec', '--', 'nx', ...args]);
    const megamono = (...args) =>
      run(process.execPath, [
        join(cli, 'node_modules/@megamono/cli/dist/bin.js'),
        ...args,
      ]);
    const commit = async (message) => {
      await run('git', ['add', '--all']);
      await run('git', ['commit', '--quiet', '--allow-empty', '-m', message]);
    };

    log(`Building acme with Megamono ${registry.version} from ${registry.url}`);
    await mkdir(cli, { recursive: true });
    await writeFile(join(cli, 'package.json'), '{"private":true}\n');
    await run(
      'npm',
      [
        'install',
        '--save-exact',
        '--no-audit',
        '--no-fund',
        `--registry=${registry.url}`,
        `@megamono/cli@${registry.version}`,
        `create-megamono@${registry.version}`,
      ],
      { cwd: cli },
    );
    log('- create: the workspace, with its five apps');
    // This folder is only ours while create-megamono runs. Anyone who makes an
    // acme beside --out gets one with the same name.
    await checkStagingFolder(root);
    const settleStaging = removeIfInterrupted(stagingFolder(root));
    try {
      await run(
        process.execPath,
        [
          join(cli, 'node_modules/create-megamono/dist/cli.js'),
          ...create,
          `--directory=${root}`,
        ],
        { cwd: dirname(root) },
      );
    } catch (error) {
      if (error.interrupted) throw error;
      if (await exists(stagingFolder(root)))
        error.staging = stagingFolder(root);
      settleStaging();
      throw error;
    }
    settleStaging();
    await run('git', ['init', '--quiet', '--initial-branch=main']);
    await commit('create: npx create-megamono');
    // Megamono's generators don't run on the default branch.
    await run('git', ['switch', '--quiet', '--create', 'build-acme']);

    const context = { root, version: registry.version, run, npm, nx, megamono };
    for (const step of steps) {
      log(`- ${step.id}: ${step.why}`);
      await step.run(context);
      await commit(`${step.id}: ${step.why}`);
    }

    const graph = await readGraph(context);
    const { problems, edges } = compareGraph(graph);
    if (problems.length)
      throw new Error(
        `The project graph isn't the one /platforms shows:\n${problems.map((problem) => `  ${problem}`).join('\n')}`,
      );
    log(
      `The project graph matches:\n${edges.map((edge) => `  ${edge}`).join('\n')}`,
    );
    return { ...context, env, close };
  } catch (error) {
    await close({ error });
    if (error.interrupted) throw error;
    // create-megamono also stops when someone else made the folder first.
    if (error.staging)
      error.message += `\n\nThe unfinished workspace may be in ${error.staging}. Look inside before you delete it: someone else could have made it.`;
    else if (await exists(root))
      error.message += `\n\nThe unfinished workspace is in ${root}.`;
    else await removeWork();
    throw error;
  }
}

export async function readGraph({ root, nx }) {
  const file = join(root, '.megamono/graph.json');
  await nx('graph', `--file=${file}`);
  return JSON.parse(await readFile(file, 'utf8'));
}

/** What "it works" means for acme. */
export async function checkAcme({ nx }, log = console.log) {
  log('- nx run-many -t test');
  await nx('run-many', '-t', 'test', '--parallel=1', '--output-style=static');
  log('- nx run megamono:check --ci');
  await nx('run', 'megamono:check', '--ci', '--output-style=static');
}

async function main() {
  const { values } = parseArgs({
    options: {
      out: { type: 'string' },
      version: { type: 'string' },
      'skip-tests': { type: 'boolean', default: false },
      list: { type: 'boolean', default: false },
      help: { type: 'boolean', short: 'h', default: false },
    },
  });
  if (values.help) return process.stdout.write(help);
  if (values.list)
    return process.stdout.write(
      steps.map(({ id, why }) => `${id}: ${why}\n`).join(''),
    );
  const acme = await buildAcme(values);
  try {
    if (!values['skip-tests']) await checkAcme(acme);
  } catch (error) {
    await acme.close({ error });
    if (!error.interrupted) error.message += `\n\nacme is in ${acme.root}.`;
    throw error;
  }
  await acme.close();
  process.stdout.write(`\nacme is in ${acme.root}\n`);
}

if (
  process.argv[1] &&
  pathToFileURL(resolve(process.argv[1])).href === import.meta.url
)
  main().catch((error) => {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  });
