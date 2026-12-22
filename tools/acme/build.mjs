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
import { run as runCommand } from './process.mjs';
import {
  builtPackagesMissing,
  releasedRegistry,
  startLocalRegistry,
} from './registry.mjs';
import { steps } from './steps.mjs';

const help = `Usage: node tools/acme/build.mjs [options]

Build the example workspace, acme, from scratch with Megamono's generators.

  --out=<folder>       Where to put it. It must be empty or missing, and
                       outside any Git repository. Default: a temporary folder.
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

async function prepareDestination(out) {
  const root = resolve(out);
  if ((await exists(root)) && (await readdir(root)).length > 0)
    throw new Error(`${root} isn't empty. Remove it, or choose another --out.`);
  for (let folder = dirname(root); ; folder = dirname(folder)) {
    if (await exists(join(folder, '.git')))
      throw new Error(
        `${root} is inside the Git repository at ${folder}. Choose an --out outside it.`,
      );
    if (folder === dirname(folder)) break;
  }
  await mkdir(dirname(root), { recursive: true });
  return root;
}

/**
 * Build acme and compare its graph. Returns the finished workspace and the
 * commands to work in it; call `close()` when you're done with them.
 */
export async function buildAcme({
  out,
  version,
  log = (message) => process.stdout.write(`${message}\n`),
} = {}) {
  const work = await mkdtemp(join(tmpdir(), 'acme-build-'));
  const root = await prepareDestination(out ?? join(work, 'acme'));
  if (!version) {
    const missing = await builtPackagesMissing();
    if (missing.length)
      throw new Error(
        `Build the packages first: pnpm exec nx run-many -t build -p ${missing.join(' ')}`,
      );
  }
  const registry = version
    ? await releasedRegistry(join(work, 'registry'), version)
    : await startLocalRegistry(join(work, 'registry'));
  const close = async () => {
    await registry.stop();
    await rm(join(work, 'registry'), { recursive: true, force: true });
    await rm(join(work, 'cli'), { recursive: true, force: true });
  };
  try {
    const env = {
      ...registry.env,
      NX_DAEMON: 'false',
      NX_TUI: 'false',
      CARGO_TERM_COLOR: 'never',
      GIT_AUTHOR_NAME: 'Megamono',
      GIT_AUTHOR_EMAIL: 'noreply@megamono.com',
      GIT_COMMITTER_NAME: 'Megamono',
      GIT_COMMITTER_EMAIL: 'noreply@megamono.com',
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
    const install = (...args) =>
      run(
        'npm',
        ['install', '--save-exact', '--no-audit', '--no-fund', ...args],
        {
          cwd: cli,
        },
      );
    for (const name of ['@megamono/cli', 'create-megamono'])
      await install(
        `--registry=${registry.url}`,
        `${name}@${registry.version}`,
      );
    // The workspace pins one npm version and Megamono's generators insist on
    // it, so use that one here whatever the machine has.
    const { packageManagers } = JSON.parse(
      await readFile(
        join(cli, 'node_modules/create-megamono/compatibility.json'),
        'utf8',
      ),
    );
    await install(`npm@${packageManagers.npm}`);
    env.PATH = `${join(cli, 'node_modules/.bin')}:${process.env.PATH}`;
    log('- create: the workspace, with its five apps');
    await run(
      process.execPath,
      [
        join(cli, 'node_modules/create-megamono/dist/cli.js'),
        ...create,
        `--directory=${root}`,
      ],
      { cwd: dirname(root) },
    );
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
    await close();
    error.message += `\n\nThe unfinished workspace is in ${root}.`;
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
    process.stdout.write(`\nacme is in ${acme.root}\n`);
  } finally {
    await acme.close();
  }
}

if (
  process.argv[1] &&
  pathToFileURL(resolve(process.argv[1])).href === import.meta.url
)
  main().catch((error) => {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  });
