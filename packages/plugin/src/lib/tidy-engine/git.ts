import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

function git(root: string, args: readonly string[]): string | undefined {
  const { status, stdout } = spawnSync('git', ['-C', root, ...args], {
    encoding: 'utf8',
    env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' },
    maxBuffer: 64 * 1024 * 1024,
  });
  return status === 0 ? stdout : undefined;
}

export interface GitState {
  readonly available: boolean;
  readonly clean: boolean;
}

/** Untracked files count: they would end up in the same diff as the fixes. */
export function readGitState(root: string): GitState {
  const status = git(root, [
    'status',
    '--porcelain=v1',
    '--untracked-files=all',
  ]);
  return { available: status !== undefined, clean: status === '' };
}

/** Git's hash of a file, as it would store it or as it is. */
function storedHash(
  root: string,
  path: string,
  how: string,
): string | undefined {
  return git(root, ['hash-object', how, '--', path])?.trim();
}

/** Text as it is without what Git writes into a file when it checks it out. */
function withoutCheckoutChanges(bytes: Buffer): string {
  return bytes
    .toString('latin1')
    .replaceAll('\r\n', '\n')
    .replace(/\$Id: [^$\n]*\$/g, '$Id$');
}

/**
 * Whether a filter that the repository sets up, such as one that takes out
 * passwords, keeps part of the file out of Git.
 */
function filterLosesText(root: string, path: string): boolean {
  const filter = git(root, ['check-attr', '-z', 'filter', '--', path])?.split(
    '\0',
  )[2];
  if (!filter || ['unspecified', 'unset'].includes(filter)) return false;
  const { status, stdout } = spawnSync(
    'git',
    ['-C', root, 'cat-file', '--filters', `HEAD:./${path}`],
    { maxBuffer: 256 * 1024 * 1024 },
  );
  return (
    status !== 0 ||
    withoutCheckoutChanges(stdout) !==
      withoutCheckoutChanges(readFileSync(join(root, path)))
  );
}

export function isIgnored(root: string, path: string): boolean {
  return (
    git(root, ['check-ignore', '-q', '--no-index', '--', `./${path}`]) !==
    undefined
  );
}

/**
 * Why Git couldn't bring a file back as it is now, and what to do about it. The
 * file is hashed the way Git would store it, so line endings don't count as a
 * change, and Git can't be set to overlook one.
 */
export function restoreProblem(root: string, path: string): string | undefined {
  const listed = git(root, [
    'ls-files',
    '-v',
    '--stage',
    '-z',
    '--',
    `:(literal)${path}`,
  ]);
  if (listed === undefined)
    return `This isn't a Git repository, so a change to ${path} couldn't be undone. Commit it to Git first, or make the change yourself.`;
  if (listed === '')
    return isIgnored(root, path)
      ? `Git ignores ${path}, so a change to it couldn't be undone. Make the change yourself.`
      : `Git doesn't track ${path}, so a change to it couldn't be undone. Commit it first, or make the change yourself.`;
  // Both start with the mode and the hash. During a conflict, a file is listed
  // more than once.
  const [mode, , hash] =
    git(root, ['ls-tree', '-z', 'HEAD', '--', path])?.split(/[ \t]/) ?? [];
  const isStaged = !listed.slice(2).startsWith(`${mode} ${hash} 0\t`);
  // Git leaves a file alone that it already has with CRLF, whatever the setting.
  const isChanged =
    storedHash(root, path, `--path=${path}`) !== hash &&
    storedHash(root, path, '--no-filters') !== hash;
  if (!isStaged && !isChanged)
    return filterLosesText(root, path)
      ? `A Git filter changes ${path} before Git stores it, so restoring it wouldn't bring back all of it. Make the change yourself.`
      : undefined;
  const flag = listed[0];
  const hidden = [
    ...(flag === flag.toLowerCase() ? ['assume-unchanged'] : []),
    ...(flag.toUpperCase() === 'S' ? ['skip-worktree'] : []),
  ];
  return hidden.length > 0 && !isStaged
    ? `${path} has changes that Git is set to overlook (${hidden.join(' and ')}), so they would be lost. Run ${hidden.map((option) => `git update-index --no-${option} ${shellQuote(path)}`).join(' and ')}, then commit or undo them.`
    : `${path} has uncommitted changes, so they would be lost. Commit or undo them first.`;
}

export function shellQuote(path: string): string {
  return /^[\w./@+-]+$/.test(path)
    ? path
    : `'${path.replaceAll("'", `'\\''`)}'`;
}

/**
 * Markdown files below the workspace that Git tracks, or would list as
 * untracked. Symlinks are left out, because the file they point to is listed.
 */
export function markdownInGit(root: string): readonly string[] {
  return (
    git(root, [
      'ls-files',
      '-z',
      '--cached',
      '--others',
      '--exclude-standard',
    ]) ?? ''
  )
    .split('\0')
    .filter(
      (path) =>
        /\.(?:md|mdx|markdown)$/i.test(path) &&
        lstatSync(join(root, path), { throwIfNoEntry: false })?.isFile(),
    );
}

/** What Git is in the middle of, from the files it keeps while it is. */
const OPERATIONS: readonly (readonly [string, string])[] = [
  ['MERGE_HEAD', 'merge'],
  ['rebase-merge', 'rebase'],
  ['rebase-apply', 'rebase'],
  ['CHERRY_PICK_HEAD', 'cherry-pick'],
  ['REVERT_HEAD', 'revert'],
  ['sequencer', 'cherry-pick or revert'],
  ['BISECT_LOG', 'bisect'],
];

export function gitOperation(gitDirectory: string): string | undefined {
  return OPERATIONS.find(([name]) => existsSync(join(gitDirectory, name)))?.[1];
}

/** The day of the last commit under a path, such as 2026-08-14. */
export function lastCommitDay(root: string, path: string): string | undefined {
  return (
    git(root, [
      'log',
      '-1',
      '--format=%cs',
      '--',
      `:(literal)${path}`,
    ])?.trim() || undefined
  );
}
