/*
 * The Git worktrees of a repository, read without changing anything. The CLI
 * ships a copy, because a new worktree has no plugin yet. Edit this only in
 * packages/plugin/src/lib/git-worktrees.ts, then run
 * `node tools/sync-shared-files.mjs`.
 */
import { spawnSync } from 'node:child_process';
import { lstatSync, readdirSync, realpathSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';

/** Git sets these in a hook, and then every command is about that repository. */
const LOCAL_TO_ONE_REPOSITORY = [
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_COMMON_DIR',
  'GIT_DIR',
  'GIT_GRAFT_FILE',
  'GIT_IMPLICIT_WORK_TREE',
  'GIT_INDEX_FILE',
  'GIT_INTERNAL_SUPER_PREFIX',
  'GIT_NO_REPLACE_OBJECTS',
  'GIT_OBJECT_DIRECTORY',
  'GIT_PREFIX',
  'GIT_REPLACE_REF_BASE',
  'GIT_SHALLOW_FILE',
  'GIT_WORK_TREE',
];

/** The environment for a Git command that has to be about the folder it names. */
export function gitEnvironment(
  env: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const own = { ...env };
  for (const name of LOCAL_TO_ONE_REPOSITORY) delete own[name];
  return { ...own, GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0' };
}

/**
 * Settings that would make Git start another program while it reads: one that
 * watches files, and one that checks signatures.
 */
export const NO_OTHER_PROGRAMS = [
  ...['-c', 'core.fsmonitor=false'],
  ...['-c', 'log.showSignature=false'],
] as const;

interface ReadOptions {
  /** Git can report success after skipping a folder it couldn't open. */
  readonly rejectWarnings?: boolean;
}

/** What a Git command prints, or undefined when it fails. For reading only. */
export function readGit(
  folder: string,
  args: readonly string[],
  { rejectWarnings = false }: ReadOptions = {},
): string | undefined {
  // Node throws for these, and no name in Git has one.
  if (args.some((arg) => arg.includes('\0'))) return undefined;
  const { status, stdout, stderr } = spawnSync(
    'git',
    [...NO_OTHER_PROGRAMS, '-C', folder, ...args],
    {
      encoding: 'utf8',
      env: gitEnvironment(),
      maxBuffer: 256 * 1024 * 1024,
      stdio: ['ignore', 'pipe', rejectWarnings ? 'pipe' : 'ignore'],
    },
  );
  return status === 0 && (!rejectWarnings || !stderr) ? stdout : undefined;
}

export interface GitWorktree {
  readonly path: string;
  /** The first one Git lists: the clone itself, or a bare repository. */
  readonly main: boolean;
  readonly bare: boolean;
  readonly head?: string;
  /** Left out when no branch is checked out. */
  readonly branch?: string;
  /** Why someone locked it, which can be empty. */
  readonly locked?: string;
  /** Why Git would forget it, usually because its folder is gone. */
  readonly prunable?: string;
}

/** Every worktree of the repository a folder is in, or undefined without one. */
export function listWorktrees(
  folder: string,
  options?: ReadOptions,
): readonly GitWorktree[] | undefined {
  const output = readGit(
    folder,
    ['worktree', 'list', '--porcelain', '-z'],
    options,
  );
  return output === undefined ? undefined : parseWorktrees(output);
}

export function parseWorktrees(output: string): readonly GitWorktree[] {
  return output
    .split('\0\0')
    .filter(Boolean)
    .map((record, index) => {
      const fields = new Map(
        record.split('\0').map((line) => {
          const space = line.indexOf(' ');
          return space < 0
            ? ([line, ''] as const)
            : ([line.slice(0, space), line.slice(space + 1)] as const);
        }),
      );
      const optional = (name: string, value = fields.get(name)) =>
        value === undefined ? {} : { [name.toLowerCase()]: value };
      return {
        path: resolve(fields.get('worktree') ?? ''),
        main: index === 0,
        bare: fields.has('bare'),
        ...optional('HEAD'),
        ...optional(
          'branch',
          fields.get('branch')?.replace(/^refs\/heads\//, ''),
        ),
        ...optional('locked'),
        ...optional('prunable'),
      };
    });
}

/** A path with its links resolved, as far as it exists. */
export function realPath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

/** Whether a path is a folder or something below it, once links are resolved. */
export function isInside(folder: string, path: string): boolean {
  const outer = realPath(folder);
  const inner = realPath(path);
  return inner === outer || inner.startsWith(`${outer}${sep}`);
}

export interface DiskUsage {
  readonly bytes: number;
  /** Something in it couldn't be read, so there's more. */
  readonly incomplete?: true;
}

/**
 * The space a folder takes up. It never follows a link, and counts a file with
 * several names once. Copies that share their blocks, which macOS makes, count
 * in full, because no program can tell them apart.
 */
export function diskUsage(
  path: string,
  counted: Set<string> = new Set(),
): DiskUsage {
  let bytes = 0;
  let incomplete = false;
  const pending = [path];
  for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
    try {
      const stats = lstatSync(next);
      if (stats.nlink > 1 && !stats.isDirectory()) {
        const file = `${stats.dev}:${stats.ino}`;
        if (counted.has(file)) continue;
        counted.add(file);
      }
      // Windows doesn't count blocks.
      bytes += stats.blocks === undefined ? stats.size : stats.blocks * 512;
      if (stats.isDirectory())
        for (const name of readdirSync(next)) pending.push(join(next, name));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') incomplete = true;
    }
  }
  return { bytes, ...(incomplete ? { incomplete } : {}) };
}

/** A size as people write it, such as 1.4 GB. */
export function formatBytes(bytes: number): string {
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let size = bytes;
  let unit = 0;
  while (size >= 1024 && unit < units.length - 1) {
    size /= 1024;
    unit += 1;
  }
  return `${unit === 0 || size >= 100 ? Math.round(size) : size.toFixed(1)} ${units[unit]}`;
}
