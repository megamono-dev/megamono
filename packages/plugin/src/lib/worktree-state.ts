/*
 * What's in a Git worktree, and whether its work is safe somewhere else. It only
 * reads. The CLI ships a copy, because a new worktree has no plugin yet. Edit
 * this only in packages/plugin/src/lib/worktree-state.ts, then run
 * `node tools/sync-shared-files.mjs`.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { gitEnvironment, readGit, type GitWorktree } from './git-worktrees.js';

/** The branch that work goes into, as this repository last saw it. */
export interface BaseBranch {
  readonly name: string;
  /** Such as `refs/remotes/origin/main`, or a local branch without a remote. */
  readonly ref: string;
  readonly remote?: string;
}

function refExists(folder: string, ref: string): boolean {
  return (
    readGit(folder, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]) !==
    undefined
  );
}

/** `defaultBase` in nx.json, which is what `nx affected` compares with. */
function configuredBase(root: string): string | undefined {
  let source: string;
  try {
    source = readFileSync(join(root, 'nx.json'), 'utf8');
  } catch {
    return undefined;
  }
  // nx.json can have comments, and this runs where no JSON reader for them is.
  const name = /"defaultBase"\s*:\s*"([^"\\]+)"/.exec(source)?.[1];
  return name?.replace(/^refs\/(?:heads|remotes\/[^/]+)\//, '');
}

/** The remote's copy of the base first, because the local one can be old. */
export function baseBranch(root: string): BaseBranch | undefined {
  const remotes = (readGit(root, ['remote']) ?? '').split('\n').filter(Boolean);
  const remote = remotes.includes('origin') ? 'origin' : remotes[0];
  const head =
    remote &&
    readGit(root, ['symbolic-ref', '--quiet', `refs/remotes/${remote}/HEAD`])
      ?.trim()
      .slice(`refs/remotes/${remote}/`.length);
  const configured = configuredBase(root);
  // `origin/main` is a valid defaultBase too.
  const plain =
    remote && configured?.startsWith(`${remote}/`)
      ? configured.slice(remote.length + 1)
      : configured;
  for (const name of plain ? [plain] : [head, 'main', 'master']) {
    if (!name) continue;
    if (remote && refExists(root, `refs/remotes/${remote}/${name}`))
      return { name, ref: `refs/remotes/${remote}/${name}`, remote };
    if (refExists(root, `refs/heads/${name}`))
      return { name, ref: `refs/heads/${name}`, ...(remote ? { remote } : {}) };
  }
  return undefined;
}

/**
 * - `yes`: every change is in the base branch, by a merge, a rebase or a squash.
 * - `no`: it has commits that aren't.
 * - `no-commits`: nothing has been committed here yet, so it isn't finished work.
 * - `unknown`: there's no base branch to compare with.
 */
export type MergedState = 'yes' | 'no' | 'no-commits' | 'unknown';

const COMPARED_COMMITS = 1000;

/** Git's fingerprint of a change, which stays the same in another commit. */
function patchIds(folder: string, patch: string): string[] {
  const { status, stdout } = spawnSync(
    'git',
    ['-C', folder, 'patch-id', '--stable'],
    {
      encoding: 'utf8',
      env: gitEnvironment(),
      input: patch,
      maxBuffer: 64 * 1024 * 1024,
    },
  );
  return status === 0
    ? stdout
        .split('\n')
        .filter(Boolean)
        .map((line) => line.split(' ')[0])
    : [];
}

/** Whether one commit on the base makes the same change as the whole branch. */
function wasSquashed(folder: string, head: string, base: string): boolean {
  const start = readGit(folder, ['merge-base', base, head])?.trim();
  if (!start) return false;
  const diff = ['--no-ext-diff', '--no-textconv', '--no-color', '--full-index'];
  const files = readGit(folder, [
    'diff',
    '--name-only',
    '--no-renames',
    '-z',
    start,
    head,
  ])
    ?.split('\0')
    .filter(Boolean);
  if (!files?.length || files.length > 2000) return false;
  const [whole] = patchIds(
    folder,
    readGit(folder, [
      'diff-tree',
      '-p',
      '--no-renames',
      ...diff,
      start,
      head,
    ]) ?? '',
  );
  if (!whole) return false;
  const commits = readGit(folder, [
    'log',
    '-p',
    '--no-renames',
    '--no-merges',
    ...diff,
    `--max-count=${COMPARED_COMMITS}`,
    `${start}..${base}`,
    '--',
    ...files.map((file) => `:(top,literal)${file}`),
  ]);
  return patchIds(folder, commits ?? '').includes(whole);
}

function madeCommits(folder: string, head: string, base: string): boolean {
  // What was done here, and on the branch in another checkout. A pull isn't a
  // commit of its own.
  const branch = readGit(folder, ['symbolic-ref', '--quiet', 'HEAD'])?.trim();
  for (const ref of ['HEAD', ...(branch ? [branch] : [])])
    if (
      /^(?:commit|cherry-pick|revert|am|rebase \((?:pick|reword|edit|squash|fixup)\)).*$/m.test(
        readGit(folder, ['reflog', 'show', '--format=%gs', ref]) ?? '',
      )
    )
      return true;
  // A commit that got to the base through a merge was somebody's branch.
  const mainline = readGit(folder, [
    'rev-list',
    '--first-parent',
    '--max-count=50000',
    base,
  ]);
  return mainline !== undefined && !mainline.split('\n').includes(head);
}

export function mergedState(
  folder: string,
  head: string,
  base: BaseBranch | undefined,
): MergedState {
  if (!base) return 'unknown';
  // The local copy can have a merge that isn't pushed yet, and it counts too.
  const refs = [base.ref, `refs/heads/${base.name}`].filter(
    (ref, index, all) => all.indexOf(ref) === index && refExists(folder, ref),
  );
  for (const ref of refs)
    if (
      readGit(folder, ['merge-base', '--is-ancestor', head, ref]) !== undefined
    )
      return madeCommits(folder, head, ref) ? 'yes' : 'no-commits';
  for (const ref of refs) {
    const commits = (readGit(folder, ['cherry', ref, head]) ?? '')
      .split('\n')
      .filter(Boolean);
    if (commits.length > 0 && commits.every((line) => line.startsWith('-')))
      return 'yes';
    if (wasSquashed(folder, head, ref)) return 'yes';
  }
  return 'no';
}

/** Commits that are on no remote and not on the base branch. */
export function unpushedCommits(
  folder: string,
  head: string,
  base: BaseBranch | undefined,
): number | undefined {
  const count = readGit(folder, [
    'rev-list',
    '--count',
    head,
    '--not',
    '--remotes',
    ...(base ? [base.ref] : []),
  ]);
  return count === undefined ? undefined : Number(count);
}

/** Files that Git is told to overlook, and that aren't as it has them. */
function hiddenChanges(folder: string): string[] {
  const flagged = (readGit(folder, ['ls-files', '-v', '-z']) ?? '')
    .split('\0')
    .filter((line) => /^(?:[a-z]|S) /.test(line))
    .map((line) => line.slice(2))
    // A sparse checkout leaves files out on purpose.
    .filter((path) => existsSync(join(folder, path)));
  return flagged.filter((path) => {
    const stored = readGit(folder, [
      'ls-files',
      '--stage',
      '-z',
      '--',
      `:(literal)${path}`,
    ])?.split(/[ \t]/)[1];
    const current = readGit(folder, [
      'hash-object',
      `--path=${path}`,
      '--',
      path,
    ])?.trim();
    return stored !== current;
  });
}

/** Changed and new files, or undefined when Git can't say. */
export function uncommittedFiles(folder: string): string[] | undefined {
  const status = readGit(folder, [
    'status',
    '--porcelain=v1',
    '--untracked-files=all',
    '--ignore-submodules=none',
    '--no-renames',
    '-z',
  ]);
  if (status === undefined) return undefined;
  return [
    ...status
      .split('\0')
      .filter(Boolean)
      .map((line) => line.slice(3)),
    ...hiddenChanges(folder),
  ];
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

/** The folder where Git keeps what belongs to one worktree. */
export function worktreeGitDirectory(folder: string): string | undefined {
  return readGit(folder, ['rev-parse', '--absolute-git-dir'])?.trim();
}

export interface LastCommit {
  readonly hash: string;
  readonly subject: string;
  /** In milliseconds. */
  readonly at: number;
}

export function lastCommit(folder: string): LastCommit | undefined {
  const [hash, at, subject] =
    readGit(folder, [
      'log',
      '-1',
      '--no-show-signature',
      '--format=%h%x00%ct%x00%s',
    ])
      ?.trimEnd()
      .split('\0') ?? [];
  return hash
    ? { hash, subject: subject ?? '', at: Number(at) * 1000 }
    : undefined;
}

/** When someone last committed, switched or pulled here, in milliseconds. */
export function lastActivity(folder: string): number | undefined {
  const directory = worktreeGitDirectory(folder);
  const times = [
    lastCommit(folder)?.at,
    ...(directory
      ? [join(directory, 'logs', 'HEAD'), join(directory, 'HEAD')].map(
          (path) => statSync(path, { throwIfNoEntry: false })?.mtimeMs,
        )
      : []),
  ].filter((time): time is number => time !== undefined);
  return times.length > 0 ? Math.max(...times) : undefined;
}

export const DAY = 24 * 60 * 60 * 1000;

/** A worktree that's probably finished with, and why. */
export interface StaleWorktree {
  readonly worktree: GitWorktree;
  readonly reason: 'merged' | 'unused' | 'gone';
  readonly days?: number;
}

const UNUSED_DAYS = 30;

/** Finished worktrees, for a person to decide about. */
export function staleWorktrees(
  root: string,
  worktrees: readonly GitWorktree[],
  now = Date.now(),
): readonly StaleWorktree[] {
  const base = baseBranch(root);
  return worktrees.flatMap((worktree): StaleWorktree[] => {
    if (worktree.main || worktree.bare || worktree.locked !== undefined)
      return [];
    if (worktree.prunable !== undefined) return [{ worktree, reason: 'gone' }];
    const { path, head, branch } = worktree;
    // The base branch is always in itself.
    if (branch !== undefined && branch === base?.name) return [];
    if (head && mergedState(path, head, base) === 'yes')
      return [{ worktree, reason: 'merged' }];
    const active = lastActivity(path);
    const days =
      active === undefined ? undefined : Math.floor((now - active) / DAY);
    return days !== undefined && days >= UNUSED_DAYS
      ? [{ worktree, reason: 'unused', days }]
      : [];
  });
}
