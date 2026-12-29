import { createHash } from 'node:crypto';
import {
  lstatSync,
  readFileSync,
  realpathSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { join, posix } from 'node:path';
import { isInside, readGit, type GitWorktree } from './git-worktrees.js';
import { isRebuilt } from './worktree-disk.js';
import { SettingsError, worktreeSettings } from './worktree-settings.js';
import { worktreeGitDirectory } from './worktree-state.js';

/** A local settings file that removing its worktree would lose, and why. */
export interface LostFile {
  readonly path: string;
  readonly why: string;
}

const hashOf = (content: Buffer) =>
  createHash('sha256').update(content).digest('hex');

/** In Git's own folder for a worktree, so it goes when the worktree does. */
const RECORD = 'megamono-copied.json';

function copiedHashes(checkout: string): Map<string, unknown> {
  const git = worktreeGitDirectory(checkout);
  if (git === undefined) return new Map();
  try {
    const record: unknown = JSON.parse(readFileSync(join(git, RECORD), 'utf8'));
    return new Map(
      typeof record === 'object' && record !== null
        ? Object.entries(record)
        : [],
    );
  } catch {
    return new Map();
  }
}

/**
 * Remember what setup copied into a worktree, so that a file nobody edited
 * isn't mistaken for work after the main checkout's one changes. It only keeps
 * a hash of each file.
 */
export function rememberCopies(
  checkout: string,
  prefix: string,
  copied: readonly string[],
): void {
  const git = worktreeGitDirectory(checkout);
  if (git === undefined || copied.length === 0) return;
  const hashes = copiedHashes(checkout);
  try {
    for (const path of copied) {
      const file = posix.join(prefix, path);
      hashes.set(file, hashOf(readFileSync(join(checkout, file))));
    }
    writeFileSync(
      join(git, RECORD),
      `${JSON.stringify(Object.fromEntries(hashes), null, 2)}\n`,
      { mode: 0o600 },
    );
  } catch {
    // Without it, remove stops at a file that it could have let go.
  }
}

const isMissing = (error: unknown) =>
  ['ENOENT', 'ENOTDIR'].includes(
    (error as NodeJS.ErrnoException | undefined)?.code ?? '',
  );

/** The bytes of a file, or of what a link leads to. Throws for a folder. */
function readRegularFile(path: string): Buffer {
  // Opening something else, such as a pipe, could wait forever.
  if (!statSync(path).isFile()) throw new Error('Not a file.');
  return readFileSync(path);
}

function whyLost(
  checkout: string,
  main: GitWorktree,
  path: string,
  copied: ReadonlyMap<string, unknown>,
): string | undefined {
  const file = join(checkout, path);
  let content: Buffer;
  try {
    // Deleting a link deletes nothing of what it leads to outside of here.
    if (
      lstatSync(file).isSymbolicLink() &&
      !isInside(checkout, realpathSync(file))
    )
      return undefined;
    content = readRegularFile(file);
  } catch {
    return "can't be read, so it counts as different";
  }
  if (main.bare) return "there's no main checkout that could have it";
  const other = join(main.path, path);
  try {
    lstatSync(other);
  } catch (error) {
    return isMissing(error)
      ? "isn't in the main checkout"
      : "the one in the main checkout can't be read";
  }
  try {
    if (isInside(checkout, realpathSync(other)))
      return 'the one in the main checkout is a link to it';
    return content.equals(readRegularFile(other)) ||
      copied.get(path) === hashOf(content)
      ? undefined
      : 'differs from the one in the main checkout';
  } catch {
    return "the one in the main checkout can't be read";
  }
}

/**
 * The local settings in a worktree that the main checkout doesn't have: files in
 * `worktrees.copy`, files that setup copied, and every other ignored `.env` or `.dev.vars` file. They hold
 * secrets, so this gives their names only. Undefined when Git can't say what's there.
 */
export function lostLocalFiles(
  { path: checkout }: GitWorktree,
  main: GitWorktree,
  {
    copy,
    prefix,
  }: { readonly copy: readonly string[]; readonly prefix: string },
): readonly LostFile[] | undefined {
  // Setup copies what either of these lists.
  const lists = [checkout, main.path].flatMap((path) => {
    try {
      return worktreeSettings(join(path, prefix)).copy;
    } catch (error) {
      // Then the settings of the checkout that the command runs in have to do.
      if (!(error instanceof SettingsError)) throw error;
      return [];
    }
  });
  const copied = copiedHashes(checkout);
  const listed = [
    ...new Set([
      ...[...copy, ...lists].map((path) =>
        posix.join(prefix, path).replace(/\/$/, ''),
      ),
      // The list can have changed since.
      ...copied.keys(),
    ]),
  ];
  const ignored = readGit(checkout, [
    ...['ls-files', '--others', '--ignored', '--exclude-standard', '-z', '--'],
    ':(top,glob,icase)**/.env*',
    ':(top,glob,icase)**/.dev.vars*',
    ...listed.map((path) => `:(top,literal)${path}`),
  ])
    ?.split('\0')
    .filter(Boolean);
  if (!ignored) return undefined;
  return ignored
    .filter(
      (path) =>
        listed.some((each) => path === each || path.startsWith(`${each}/`)) ||
        (/^\.(?:env|dev\.vars(?:\.|$))/i.test(posix.basename(path)) &&
          !isRebuilt(checkout, path)),
    )
    .flatMap((path) => {
      const why = whyLost(checkout, main, path, copied);
      return why === undefined ? [] : [{ path, why }];
    });
}
