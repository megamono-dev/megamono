import { createHash } from 'node:crypto';
import {
  chmod,
  lstat,
  mkdir,
  open,
  readdir,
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
  /**
   * A folder with the old files in `files`, and the new ones in `new`. The file
   * `writing` names the path being written, which may be cut short.
   */
  readonly copy: string;
}

export interface Rename {
  readonly from: string;
  readonly to: string;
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

/** Writes a file and waits until it's on the disk, not only in memory. */
export async function writeFlushed(
  path: string,
  content: Buffer | string,
  mode = 0o600,
): Promise<void> {
  const file = await open(path, 'w', 0o600);
  try {
    await file.writeFile(content);
    // Unlike open, chmod isn't limited by the umask.
    await file.chmod(mode);
    await file.sync();
  } finally {
    await file.close();
  }
}

/** Waits until the names in a folder are on the disk. */
export async function flushFolder(folder: string): Promise<void> {
  // Windows can't open a folder, and some file systems can't flush one.
  const handle = await open(folder, 'r').catch(() => undefined);
  await handle?.sync().catch(() => undefined);
  await handle?.close();
}

export async function flushFolders(folder: string): Promise<void> {
  for (const entry of await readdir(folder, { withFileTypes: true }))
    if (entry.isDirectory()) await flushFolders(join(folder, entry.name));
  await flushFolder(folder);
}

export function hashBytes(bytes: Buffer | string): string {
  return createHash('sha256').update(bytes).digest('hex');
}

/**
 * Names each file in a copy that is missing, or isn't what was saved. `hashes`
 * goes by path inside the copy.
 */
export async function damagedFiles(
  copy: string,
  hashes: ReadonlyMap<string, string>,
): Promise<readonly string[]> {
  const damaged: string[] = [];
  for (const [path, hash] of hashes) {
    const state = await readPathState(join(copy, path)).catch(() => undefined);
    if (state?.kind === 'missing') damaged.push(`${path} is missing`);
    else if (state?.kind !== 'file' || hashBytes(state.bytes) !== hash)
      damaged.push(`${path} is damaged`);
  }
  return damaged;
}

/** What `damagedFiles` needs to check the old files. */
export function savedHashes(
  saved: readonly SavedPath[],
): ReadonlyMap<string, string> {
  return new Map(
    saved.flatMap(({ path, kind, hash }) =>
      kind === 'file' ? [[join('files', path), hash ?? '']] : [],
    ),
  );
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
    const saved = join(copy, 'files', relative(root, path));
    await mkdir(dirname(saved), { recursive: true });
    if (state.kind === 'link') await symlink(state.target, saved);
    else await writeFlushed(saved, state.bytes, state.mode);
  }
  return { root, states, copy };
}

interface SavedPath {
  readonly path: string;
  readonly kind: PathState['kind'];
  readonly mode?: number;
  readonly target?: string;
  readonly hash?: string;
}

/** The record without file contents, as JSON. Those are in the copy. */
export function serializeStates({
  root,
  states,
}: FileRecord): readonly SavedPath[] {
  return [...states].map(([path, state]) => ({
    path: relative(root, path),
    kind: state.kind,
    ...('mode' in state ? { mode: state.mode } : {}),
    ...(state.kind === 'link' ? { target: state.target } : {}),
    ...(state.kind === 'file' ? { hash: hashBytes(state.bytes) } : {}),
  }));
}

/**
 * Reads a record back, with the contents from its copy. Check the copy with
 * `damagedFiles` first.
 */
export async function loadRecord(
  root: string,
  copy: string,
  saved: readonly SavedPath[],
): Promise<FileRecord> {
  const states = new Map<string, PathState>();
  for (const { path, kind, mode = 0, target = '' } of saved) {
    const absolute = join(root, path);
    if (!isInside(root, absolute))
      throw new Error(`${path} is outside ${root}.`);
    states.set(
      absolute,
      kind === 'file'
        ? { kind, mode, bytes: await readFile(join(copy, 'files', path)) }
        : kind === 'folder'
          ? { kind, mode }
          : kind === 'link'
            ? { kind, target }
            : MISSING,
    );
  }
  return { root, states, copy };
}

/** Writes a file in place, after noting which one, in case it's cut short. */
async function writeNoted(
  { root, copy }: FileRecord,
  path: string,
  bytes: Buffer,
): Promise<void> {
  await writeFile(join(copy, 'writing'), relative(root, path));
  await writeFile(path, bytes);
}

/** Writes new content to a recorded path, and keeps it to compare with later. */
export async function writeRecorded(
  record: FileRecord,
  path: string,
  content: Buffer | string,
): Promise<void> {
  if (!record.states.has(path)) throw new Error(`${path} wasn't recorded.`);
  const bytes = Buffer.from(content);
  const now = await readPathState(path);
  if (now.kind === 'file' && now.bytes.equals(bytes)) return;
  const saved = join(record.copy, 'new', relative(record.root, path));
  await mkdir(dirname(saved), { recursive: true });
  await writeFile(saved, bytes);
  await writeNoted(record, path, bytes);
}

/**
 * Every path that is neither as it was recorded nor as the run would leave it,
 * so someone has changed it since. It writes nothing.
 */
export async function changedSince(
  { root, states, copy }: FileRecord,
  moves: readonly Rename[],
): Promise<readonly UnrestoredPath[]> {
  const changed: UnrestoredPath[] = [];
  const sources = new Map(moves.map(({ from, to }) => [to, from]));
  const destinations = new Map(moves.map(({ from, to }) => [from, to]));
  const folders = new Set([...states.keys()].map((path) => dirname(path)));
  const writing = await readFile(join(copy, 'writing'), 'utf8').catch(() => '');
  for (const [path, before] of states) {
    const inCopy = join(copy, 'files', relative(root, path));
    const differs = (reason: string) => changed.push({ path, reason });
    let now: PathState;
    try {
      now = await readPathState(path);
    } catch (error) {
      differs((error as Error).message);
      continue;
    }
    if (sameState(before, now)) continue;
    if (folders.has(path)) {
      // The run creates and removes folders, but puts nothing unknown in them.
      if (now.kind === 'missing') continue;
      if (now.kind !== 'folder') differs("It isn't a folder any more.");
      else if (before.kind === 'missing')
        for (const name of await readdir(path))
          if (!states.has(join(path, name)))
            changed.push({
              path: join(path, name),
              reason: 'It was added in a folder that goes away. Move it out.',
            });
      continue;
    }
    if (now.kind === 'missing') {
      if (!destinations.has(path))
        differs(`It was deleted. The old version is ${inCopy}.`);
      continue;
    }
    const source = states.get(sources.get(path) ?? path);
    const versions = [
      ...(source?.kind === 'file' ? [source.bytes] : []),
      ...(before.kind === 'file' ? [before.bytes] : []),
    ];
    // A file that was renamed back holds the new text until it's written again.
    for (const written of [path, destinations.get(path) ?? path]) {
      const next = await readPathState(
        join(copy, 'new', relative(root, written)),
      );
      if (next.kind === 'file') versions.push(next.bytes);
    }
    const cutShort = writing === relative(root, path);
    const known =
      now.kind === 'file' &&
      (source?.kind !== 'file' || source.mode === now.mode) &&
      versions.some(
        (bytes) =>
          bytes.equals(now.bytes) ||
          (cutShort && bytes.subarray(0, now.bytes.length).equals(now.bytes)),
      );
    if (!known)
      differs(
        before.kind === 'missing'
          ? "It was changed or added, and wasn't there before the move. Move it somewhere else."
          : `It was changed. The old version is ${inCopy}.`,
      );
  }
  return changed;
}

/** Puts one path back. It only removes what wasn't there, or changed kind. */
async function restorePath(
  record: FileRecord,
  path: string,
  before: PathState,
): Promise<void> {
  const now = await readPathState(path);
  if (sameState(before, now)) return;
  if (now.kind !== 'missing' && now.kind !== before.kind) {
    // rmdir refuses a folder that holds anything, so nothing unknown is lost.
    if (now.kind === 'folder') await rmdir(path);
    else await unlink(path);
  }
  if (before.kind === 'file') {
    if (now.kind !== 'file' || !now.bytes.equals(before.bytes))
      await writeNoted(record, path, before.bytes);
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
  record: FileRecord,
  moves: readonly Rename[] = [],
): Promise<readonly UnrestoredPath[]> {
  const { states } = record;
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
      await attempt(path, () => restorePath(record, path, state));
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
      await attempt(path, () => restorePath(record, path, state));
  // Last, and from the bottom up, remove what the run created.
  for (const [path, state] of entries.reverse())
    if (state.kind === 'missing')
      await attempt(path, () => restorePath(record, path, state));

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
