import {
  chmod,
  lstat,
  mkdir,
  readFile,
  readlink,
  rename,
  rm,
  rmdir,
  symlink,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';

/** What one path held. Permissions are the last four octal digits. */
export type PathState =
  | { readonly kind: 'missing' }
  | { readonly kind: 'file'; readonly bytes: Buffer; readonly mode: number }
  | { readonly kind: 'link'; readonly target: string }
  | { readonly kind: 'folder'; readonly mode: number };

const MISSING: PathState = { kind: 'missing' };

export interface FileRecord {
  /** Every path starts with this folder. */
  readonly root: string;
  /** By absolute path, parent folders before what they hold. */
  readonly states: ReadonlyMap<string, PathState>;
  /** A copy on disk, for when a path can't be put back. */
  readonly copy: string;
}

export interface UnrestoredPath {
  readonly path: string;
  readonly reason: string;
}

export function isInside(folder: string, path: string): boolean {
  const inner = relative(folder, path);
  return inner !== '..' && !inner.startsWith(`..${sep}`) && !isAbsolute(inner);
}

/** Reads a path without following a symlink at its end. */
export async function readPathState(path: string): Promise<PathState> {
  try {
    const entry = await lstat(path);
    const mode = entry.mode & 0o7777;
    if (entry.isSymbolicLink())
      return { kind: 'link', target: await readlink(path) };
    if (entry.isDirectory()) return { kind: 'folder', mode };
    if (entry.isFile())
      return { kind: 'file', bytes: await readFile(path), mode };
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    if (code === 'ENOENT' || code === 'ENOTDIR') return MISSING;
    throw error;
  }
  throw new Error(`${path} isn't a file, folder or symlink.`);
}

function sameState(left: PathState, right: PathState): boolean {
  if (left.kind === 'file' && right.kind === 'file')
    return left.mode === right.mode && left.bytes.equals(right.bytes);
  if (left.kind === 'link' && right.kind === 'link')
    return left.target === right.target;
  if (left.kind === 'folder' && right.kind === 'folder')
    return left.mode === right.mode;
  return left.kind === 'missing' && right.kind === 'missing';
}

/**
 * Records every path, and the folders above it, before anything is written. It
 * keeps the exact bytes, permissions and link targets, and which paths didn't
 * exist. The same goes to `copy`, which must be a new folder.
 */
export async function recordFiles(
  root: string,
  paths: readonly string[],
  copy: string,
): Promise<FileRecord> {
  const all = new Set<string>();
  for (const path of paths) {
    if (!isInside(root, path)) throw new Error(`${path} is outside ${root}.`);
    for (let current = path; current !== root; current = dirname(current))
      all.add(current);
  }
  const states = new Map<string, PathState>();
  // A folder's path is shorter than any path in it.
  for (const path of [...all].sort((left, right) => left.length - right.length))
    states.set(path, await readPathState(path));
  for (const [path, state] of states) {
    if (state.kind !== 'file' && state.kind !== 'link') continue;
    const saved = join(copy, relative(root, path));
    await mkdir(dirname(saved), { recursive: true });
    if (state.kind === 'link') await symlink(state.target, saved);
    else await writeFile(saved, state.bytes, { mode: state.mode });
  }
  return { root, states, copy };
}

/** Puts one path back. It only removes what wasn't there, or changed kind. */
async function restorePath(path: string, before: PathState): Promise<void> {
  const now = await readPathState(path);
  if (sameState(before, now)) return;
  if (now.kind !== 'missing' && now.kind !== before.kind) {
    // rmdir refuses a folder that holds anything, so nothing unknown is lost.
    if (now.kind === 'folder') await rmdir(path);
    else await unlink(path);
  }
  if (before.kind === 'file') {
    if (now.kind !== 'file' || !now.bytes.equals(before.bytes))
      await writeFile(path, before.bytes);
    await chmod(path, before.mode);
  } else if (before.kind === 'folder') {
    if (now.kind !== 'folder') await mkdir(path);
    await chmod(path, before.mode);
  } else if (before.kind === 'link') {
    if (now.kind === 'link') await unlink(path);
    await symlink(before.target, path);
  }
}

/**
 * Puts every recorded path back, then reads them all again and returns the ones
 * that differ from the record. `moves` are renames that may have happened, so
 * a file goes back as the same file rather than as a copy.
 */
export async function restoreFiles(
  { states }: FileRecord,
  moves: readonly { readonly from: string; readonly to: string }[] = [],
): Promise<readonly UnrestoredPath[]> {
  const errors = new Map<string, string>();
  const attempt = async (path: string, action: () => Promise<void>) => {
    try {
      await action();
    } catch (error) {
      errors.set(path, (error as Error).message);
    }
  };
  const entries = [...states];
  // Folders first, so there is somewhere to put the files.
  for (const [path, state] of entries)
    if (state.kind === 'folder')
      await attempt(path, () => restorePath(path, state));
  for (const { from, to } of moves)
    await attempt(from, async () => {
      if (
        states.get(from)?.kind === 'file' &&
        states.get(to)?.kind === 'missing' &&
        (await readPathState(from)).kind === 'missing' &&
        (await readPathState(to)).kind === 'file'
      )
        await rename(to, from);
    });
  for (const [path, state] of entries)
    if (state.kind === 'file' || state.kind === 'link')
      await attempt(path, () => restorePath(path, state));
  // Last, and from the bottom up, remove what the run created.
  for (const [path, state] of entries.reverse())
    if (state.kind === 'missing')
      await attempt(path, () => restorePath(path, state));

  const unrestored: UnrestoredPath[] = [];
  for (const [path, state] of states) {
    let reason = errors.get(path) ?? 'It differs from the copy.';
    try {
      if (sameState(state, await readPathState(path))) continue;
    } catch (error) {
      reason = (error as Error).message;
    }
    unrestored.push({ path, reason });
  }
  return unrestored;
}

/**
 * Puts a recorded Git index back the way Git replaces one: through its lock
 * file, so it can't overwrite the work of another Git command.
 */
export async function restoreGitIndex(
  index: string,
  before: PathState,
): Promise<string | undefined> {
  try {
    if (sameState(before, await readPathState(index))) return undefined;
    if (before.kind !== 'file') return "It wasn't a file.";
    const lock = `${index}.lock`;
    await writeFile(lock, before.bytes, { flag: 'wx' });
    try {
      await chmod(lock, before.mode);
      await rename(lock, index);
    } catch (error) {
      await rm(lock, { force: true });
      throw error;
    }
    return sameState(before, await readPathState(index))
      ? undefined
      : 'It differs from the copy.';
  } catch (error) {
    return (error as Error).message;
  }
}
