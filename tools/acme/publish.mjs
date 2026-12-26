#!/usr/bin/env node
import { mkdir, mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';
import { gitIdentity, removeIfInterrupted, run } from './process.mjs';

const help = `Usage: node tools/acme/publish.mjs --from=<folder> [options]

Put a workspace that build.mjs made into the example's own repository, as one
commit and one tag. Without --push it shows what it would push and stops.

  --from=<folder>  The finished workspace.
  --repo=<name>    Default: megamono-dev/acme. It has to exist already.
  --push           Push the commit and the tag.
`;

/** Reasons this workspace can't be published, such as a locally packed build. */
export async function publishProblems(from) {
  const problems = [];
  const manifest = JSON.parse(
    await readFile(join(from, 'package.json'), 'utf8'),
  );
  const lock = JSON.parse(
    await readFile(join(from, 'package-lock.json'), 'utf8'),
  );
  const version = manifest.devDependencies?.['@megamono/plugin'];
  if (!/^\d+\.\d+\.\d+(?:-[\w.]+)?$/.test(version ?? ''))
    problems.push(`@megamono/plugin isn't pinned to one version: ${version}`);
  const local = Object.entries(lock.packages ?? {})
    .filter(
      ([, { resolved, link }]) =>
        resolved &&
        !link &&
        !resolved.startsWith('https://registry.npmjs.org/'),
    )
    .map(([path]) => path.replace(/^.*node_modules\//, ''));
  if (local.length)
    problems.push(
      `built from local packages (${local.join(', ')}): build with --version=<released version>`,
    );
  const { stdout } = await run(
    'git',
    ['status', '--porcelain', '--untracked-files=no'],
    { cwd: from },
  );
  if (stdout) problems.push(`uncommitted changes:\n${stdout.trimEnd()}`);
  return { version, problems };
}

/** The published tree is exactly what's committed in `from`, and nothing else. */
async function replaceTree(from, checkout) {
  for (const entry of await readdir(checkout))
    if (entry !== '.git')
      await rm(join(checkout, entry), { recursive: true, force: true });
  await run('git', [`--work-tree=${checkout}`, 'checkout', 'HEAD', '--', '.'], {
    cwd: from,
    env: { GIT_INDEX_FILE: join(checkout, '.git/acme-index') },
  });
  await rm(join(checkout, '.git/acme-index'), { force: true });
}

export async function publishAcme({
  from,
  repo = 'megamono-dev/acme',
  push = false,
  remote = `https://github.com/${repo}.git`,
  log = (message) => process.stdout.write(`${message}\n`),
}) {
  from = resolve(from);
  const { version, problems } = await publishProblems(from);
  if (push && problems.length)
    throw new Error(
      `Not publishing:\n${problems.map((problem) => `  ${problem}`).join('\n')}`,
    );

  const work = await mkdtemp(join(tmpdir(), 'acme-publish-'));
  const checkout = join(work, 'acme');
  const git = (...args) => run('git', args, { cwd: checkout });
  // Whoever runs this, the commit and the tag aren't theirs.
  const gitAsMegamono = (...args) =>
    run('git', args, { cwd: checkout, env: gitIdentity });
  const settle = removeIfInterrupted(work);
  try {
    let found = true;
    try {
      await run('git', ['clone', '--quiet', '--depth=1', remote, checkout], {
        env: { GIT_TERMINAL_PROMPT: '0' },
      });
    } catch (error) {
      if (push)
        throw new Error(`Can't read ${remote}. Create it first.`, {
          cause: error,
        });
      found = false;
      await mkdir(checkout, { recursive: true });
      await git('init', '--quiet', '--initial-branch=main');
      await git('remote', 'add', 'origin', remote);
    }
    await replaceTree(from, checkout);
    await git('add', '--all');
    const tag = `megamono@${version}`;
    const changes = (
      await git('diff', '--cached', '--name-status')
    ).stdout.trimEnd();
    const summary = (
      await git('diff', '--cached', '--shortstat')
    ).stdout.trim();

    log(
      `Repository: ${remote}${found ? '' : " (can't be read, so this compares with an empty one)"}`,
    );
    log(`Branch: main`);
    log(`Commit: Build acme with Megamono ${version}`);
    log(`Tag: ${tag}`);
    log(changes ? `Changes: ${summary}\n${changes}` : 'Changes: none');
    if (problems.length)
      log(
        `This workspace can't be pushed:\n${problems.map((problem) => `  ${problem}`).join('\n')}`,
      );
    if (!push) {
      log('Dry run: nothing was pushed. Add --push to publish.');
      return { changes, tag, problems, pushed: false };
    }
    if (changes)
      await gitAsMegamono(
        'commit',
        '--quiet',
        '-m',
        `Build acme with Megamono ${version}`,
      );
    await gitAsMegamono('tag', tag);
    await git('push', '--atomic', 'origin', 'HEAD:main', tag);
    log(`Pushed ${tag} to ${repo}.`);
    return { changes, tag, problems, pushed: true };
  } finally {
    await rm(work, { recursive: true, force: true });
    settle();
  }
}

async function main() {
  const { values } = parseArgs({
    options: {
      from: { type: 'string' },
      repo: { type: 'string' },
      push: { type: 'boolean', default: false },
      help: { type: 'boolean', short: 'h', default: false },
    },
  });
  if (values.help) return process.stdout.write(help);
  if (!values.from) throw new Error(help);
  await publishAcme(values);
}

if (
  process.argv[1] &&
  pathToFileURL(resolve(process.argv[1])).href === import.meta.url
)
  main().catch((error) => {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  });
