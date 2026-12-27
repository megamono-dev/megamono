import { constants, type Stats } from 'node:fs';
import { cp, lstat, mkdir, readdir, rename, rm } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative } from 'node:path';

/**
 * Xcode and Swift build in one folder, and Nx stores and restores finished
 * products in another. If Nx put an older product back where a tool builds, the
 * tool could take it for its own and leave it there.
 */
export interface PublishedProducts {
  /** The folder the tool builds in, from the workspace root. */
  from: string;
  /** The folder Nx stores products from, from the workspace root. */
  to: string;
  /** Below both. `*` is any part of a name, and `[*]` is a `*` in one. */
  files: readonly string[];
}

const stats = (path: string): Promise<Stats | undefined> =>
  lstat(path).catch(() => undefined);

const matcher = (pattern: string) =>
  new RegExp(
    `^${pattern.replace(/\[(.)\]|([\s\S])/g, (_, one, other) =>
      other === '*'
        ? '.*'
        : other === '?'
          ? '.'
          : (one ?? other).replace(/[\\^$.*+?()[\]{}|/-]/, '\\$&'),
    )}$`,
    's',
  );

/**
 * What a pattern names below a folder, as paths from it. It never looks inside
 * a symbolic link, and a pattern can't name the folder itself or leave it.
 */
export async function matchingFiles(
  folder: string,
  pattern: string,
): Promise<string[]> {
  const parts = pattern.split('/');
  if (parts.some((part) => ['', '.', '..'].includes(part.trim()))) return [];
  let found = [''];
  for (const [index, part] of parts.entries()) {
    const isWanted = matcher(part);
    const next: string[] = [];
    for (const parent of found)
      for (const entry of await readdir(join(folder, parent), {
        withFileTypes: true,
      }).catch(() => []))
        if (
          isWanted.test(entry.name) &&
          (index === parts.length - 1 || entry.isDirectory())
        )
          next.push(join(parent, entry.name));
    found = next;
  }
  return found.sort();
}

/** Without what's inside a folder that matches too. */
async function allMatching(folder: string, files: readonly string[]) {
  const found = new Set(
    (
      await Promise.all(files.map((pattern) => matchingFiles(folder, pattern)))
    ).flat(),
  );
  const isInside = (file: string): boolean => {
    const parent = dirname(file);
    return parent !== '.' && (found.has(parent) || isInside(parent));
  };
  return [...found].filter((file) => !isInside(file));
}

/** Fails for a folder outside the workspace. */
function inWorkspace(root: string, folder: string): string {
  const path = join(root, folder);
  const inside = relative(root, path);
  if (isAbsolute(folder) || inside.split(/[\\/]/)[0] === '..')
    throw new Error(`${folder} isn't in the workspace.`);
  return path;
}

/** Replaces the products Nx stores with the ones the tool finished. */
export async function publishProducts(
  root: string,
  { from, to, files }: PublishedProducts,
): Promise<void> {
  const [source, target] = [inWorkspace(root, from), inWorkspace(root, to)];
  const built = await allMatching(source, files);
  // In the tool's folder, which is the plugin's own.
  const staging = join(source, '.products');
  await rm(staging, { recursive: true, force: true });
  try {
    for (const file of built) {
      await mkdir(dirname(join(staging, file)), { recursive: true });
      await cp(join(source, file), join(staging, file), {
        recursive: true,
        // Frameworks have links between their own folders.
        verbatimSymlinks: true,
        preserveTimestamps: true,
        // Takes no space where the disk can share it, as on a Mac.
        mode: constants.COPYFILE_FICLONE,
      });
    }
    for (const file of await allMatching(target, files))
      await rm(join(target, file), { recursive: true, force: true });
    for (const file of built) {
      let folder = target;
      for (const part of dirname(file).split(/[\\/]/)) {
        folder = join(folder, part);
        if ((await stats(folder))?.isSymbolicLink())
          throw new Error(
            `${relative(root, folder)} is a symbolic link, so the build can't be put there. Delete the link and build again.`,
          );
      }
      await mkdir(folder, { recursive: true });
      await rename(join(staging, file), join(target, file));
    }
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

/** Whether products are in the folder that Nx stores them from. */
export const hasProducts = async (
  root: string,
  { to, files }: PublishedProducts,
): Promise<boolean> =>
  (await allMatching(inWorkspace(root, to), files)).length > 0;
