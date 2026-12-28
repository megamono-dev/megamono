/*
 * What's in a Git worktree, and whether its work is safe somewhere else. It only
 * reads. The CLI ships a copy, because a new worktree has no plugin yet. Edit
 * this only in packages/plugin/src/lib/worktree-state.ts, then run
 * `node tools/sync-shared-files.mjs`.
 */
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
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
 * - `yes`: every change is proven to be in the base branch, by a merge, a rebase
 *   or a squash.
 * - `no`: it isn't, or that isn't clear.
 * - `no-commits`: nothing has been committed here yet, so it isn't finished work.
 * - `unknown`: there's no base branch to compare with.
 */
export type MergedState = 'yes' | 'no' | 'no-commits' | 'unknown';

/** Past these, comparing takes too long, and nothing counts as proven. */
const COMPARED_COMMITS = 1000;
const COMPARED_FILES = 2000;
const COMPARED_STATES = 200_000;
const COMPARED_BYTES = 128 * 1024 * 1024;
const TRIED_MERGES = 200;

/** What a Git command prints, as bytes. */
function gitBytes(
  args: readonly string[],
  options: { readonly cwd: string; readonly input?: string },
): Buffer | undefined {
  const { status, stdout } = spawnSync('git', [...args], {
    ...options,
    env: gitEnvironment(),
    maxBuffer: 2 * COMPARED_BYTES,
    stdio: ['pipe', 'pipe', 'ignore'],
  });
  return status === 0 ? stdout : undefined;
}

interface StoredFile {
  readonly mode: string;
  readonly blob: string;
}

interface ChangedFile {
  readonly path: string;
  /** Left out for a new file. */
  readonly before?: StoredFile;
  /** Left out for a deleted one. */
  readonly after?: StoredFile;
}

const REGULAR = /^100(?:644|755)$/;

/** Every file that differs between two commits, or undefined when unclear. */
function changedFiles(
  folder: string,
  from: string,
  to: string,
): ChangedFile[] | undefined {
  const fields = readGit(folder, [
    ...['diff-tree', '-r', '--raw', '--no-renames', '--no-abbrev', '-z'],
    ...['--ignore-submodules=none', from, to],
  ])?.split('\0');
  if (!fields) return undefined;
  const files: ChangedFile[] = [];
  for (let index = 0; index + 1 < fields.length; index += 2) {
    const [mode, newMode, blob, newBlob] = fields[index].slice(1).split(' ');
    const path = fields[index + 1];
    // Another repository's commit says nothing about where that commit is. And
    // names go to Git one on a line.
    if (mode === '160000' || newMode === '160000' || path.includes('\n'))
      return undefined;
    files.push({
      path,
      ...(/^0+$/.test(mode) ? {} : { before: { mode, blob } }),
      ...(/^0+$/.test(newMode)
        ? {}
        : { after: { mode: newMode, blob: newBlob } }),
    });
  }
  return files;
}

/** The contents of these blobs, or undefined when it's too much or unclear. */
function readBlobs(
  folder: string,
  blobs: readonly string[],
): Map<string, Buffer> | undefined {
  const found = new Map<string, Buffer>();
  if (blobs.length === 0) return found;
  const output = gitBytes(['cat-file', '--batch'], {
    cwd: folder,
    input: `${blobs.join('\n')}\n`,
  });
  if (!output) return undefined;
  let at = 0;
  for (const blob of blobs) {
    const end = output.indexOf('\n', at);
    const [name, type, size] = output.toString('utf8', at, end).split(' ');
    if (end < 0 || name !== blob || type !== 'blob') return undefined;
    found.set(blob, output.subarray(end + 1, end + 1 + Number(size)));
    at = end + 1 + Number(size) + 1;
  }
  return found;
}

const linesOf = (content: Buffer) => content.toString('latin1').split('\n');

/**
 * Whether a commit on the base has everything the branch changed, all at once.
 *
 * A squash or a rebase makes new commits, so their hashes say nothing, and
 * neither do Git's fingerprints of a change: they skip merge commits, and they
 * ignore spaces and the place in the file. This compares the files instead. A
 * file has the change when it's the same as on the branch. It also has it when
 * merging the branch's version into it changes nothing, byte for byte.
 */
function hasTheSameContent(folder: string, head: string, ref: string): boolean {
  const starts = readGit(folder, ['merge-base', '--all', ref, head])
    ?.split('\n')
    .filter(Boolean);
  // With more than one, what the branch itself changed isn't clear.
  if (starts?.length !== 1) return false;
  const [start] = starts;
  const files = changedFiles(folder, start, head);
  if (!files?.length || files.length > COMPARED_FILES) return false;
  const commits = readGit(folder, [
    'rev-list',
    `--max-count=${Math.min(COMPARED_COMMITS, Math.floor(COMPARED_STATES / files.length))}`,
    `${start}..${ref}`,
    '--',
    ...files.map(({ path }) => `:(top,literal)${path}`),
  ])
    ?.split('\n')
    .filter(Boolean);
  if (!commits?.length) return false;

  // Which contents every file had in each of those commits.
  const states = gitBytes(['cat-file', '--batch-check'], {
    cwd: folder,
    input: commits
      .flatMap((commit) => files.map(({ path }) => `${commit}:${path}\n`))
      .join(''),
  })
    ?.toString('utf8')
    .split('\n');
  if (states?.length !== commits.length * files.length + 1) return false;
  const sizes = new Map<string, number>();
  const blobAt = (commit: number, file: number): string | undefined => {
    const [, blob, size] =
      /^([0-9a-f]{40,64}) blob (\d+)$/.exec(
        states[commit * files.length + file],
      ) ?? [];
    if (blob) sizes.set(blob, Number(size));
    return blob;
  };
  const isMissing = (commit: number, file: number) =>
    states[commit * files.length + file].endsWith(' missing');

  // Merging takes a while, so first see which commits could have it at all.
  const possible = commits
    .map((commit, index) => ({
      commit,
      blobs: files.map((_, file) => blobAt(index, file)),
      index,
    }))
    .filter(({ blobs, index }) =>
      files.every(({ before, after }, file) =>
        after === undefined
          ? isMissing(index, file)
          : blobs[file] === after.blob ||
            // Without two versions of a text there's nothing to merge.
            (blobs[file] !== undefined &&
              before !== undefined &&
              REGULAR.test(before.mode) &&
              REGULAR.test(after.mode)),
      ),
    );
  const wanted = new Set<string>();
  for (const { blobs } of possible)
    files.forEach(({ before, after }, file) => {
      const blob = blobs[file];
      if (blob && before && after && blob !== after.blob)
        for (const each of [blob, before.blob, after.blob]) wanted.add(each);
    });
  if (
    [...wanted].reduce((sum, blob) => sum + (sizes.get(blob) ?? 0), 0) >
    COMPARED_BYTES
  )
    return false;
  const contents = readBlobs(folder, [...wanted]);
  if (!contents) return false;

  let merges = 0;
  let scratch: string | undefined;
  const known = new Map<string, boolean>();
  const hasChange = (
    ours: string,
    before: string,
    after: string,
    file: number,
  ): boolean => {
    const key = `${file} ${ours}`;
    const earlier = known.get(key);
    if (earlier !== undefined) return earlier;
    const answer = (): boolean => {
      const texts = [ours, before, after].map((blob) => contents.get(blob));
      const [current, old, changed] = texts;
      if (!current || !old || !changed) return false;
      if (texts.some((text) => text?.includes(0))) return false;
      const there = new Set(linesOf(current));
      const earlierLines = new Set(linesOf(old));
      if (
        !linesOf(changed).every(
          (line) => earlierLines.has(line) || there.has(line),
        ) ||
        ++merges > TRIED_MERGES
      )
        return false;
      scratch ??= mkdtempSync(join(tmpdir(), 'megamono-merged-'));
      writeFileSync(join(scratch, 'ours'), current);
      writeFileSync(join(scratch, 'before'), old);
      writeFileSync(join(scratch, 'after'), changed);
      return (
        gitBytes(['merge-file', '-p', 'ours', 'before', 'after'], {
          cwd: scratch,
        })?.equals(current) ?? false
      );
    };
    const found = answer();
    known.set(key, found);
    return found;
  };
  const hasModes = (commit: string): boolean => {
    const kept = files.filter(
      ({ before, after }) => after && before?.mode !== after.mode,
    );
    if (kept.length === 0) return true;
    const modes = new Map(
      readGit(folder, [
        ...['--literal-pathspecs', 'ls-tree', '-z', '--full-tree', commit],
        ...['--', ...kept.map(({ path }) => path)],
      ])
        ?.split('\0')
        .filter(Boolean)
        .map((line) => [
          line.slice(line.indexOf('\t') + 1),
          line.slice(0, line.indexOf(' ')),
        ]),
    );
    return kept.every(({ path, after }) => modes.get(path) === after?.mode);
  };
  try {
    return possible.some(
      ({ commit, blobs }) =>
        files.every(({ before, after }, file) => {
          const blob = blobs[file];
          return (
            after === undefined ||
            blob === after.blob ||
            (blob !== undefined &&
              before !== undefined &&
              hasChange(blob, before.blob, after.blob, file))
          );
        }) && hasModes(commit),
    );
  } catch {
    // Without a folder for the merge, nothing is proven.
    return false;
  } finally {
    if (scratch) rmSync(scratch, { recursive: true, force: true });
  }
}

/** In a reflog, what makes a commit. A pull or a switch doesn't. */
export const MADE_A_COMMIT =
  /^(?:commit|cherry-pick|revert|am|rebase \((?:pick|reword|edit|squash|fixup)\)).*$/m;

function madeCommits(folder: string, head: string, base: string): boolean {
  // What was done here, and on the branch in another checkout. A pull isn't a
  // commit of its own.
  const branch = readGit(folder, ['symbolic-ref', '--quiet', 'HEAD'])?.trim();
  for (const ref of ['HEAD', ...(branch ? [branch] : [])])
    if (
      MADE_A_COMMIT.test(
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
  return refs.some((ref) => hasTheSameContent(folder, head, ref))
    ? 'yes'
    : 'no';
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
