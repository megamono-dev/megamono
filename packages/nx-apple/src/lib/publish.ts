import { execFile } from 'node:child_process';
import { constants } from 'node:fs';
import { cp, lstat, mkdir, readdir, rename, rm } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative } from 'node:path';
import { promisify } from 'node:util';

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
  /**
   * Below both. `*` is any part of a name, and `[*]` is a `*` in one. Swift's
   * have `{configuration}` or `{Configuration}` for debug and release.
   */
  files: readonly string[];
}

export const forConfiguration = (files: readonly string[], name: string) =>
  files.map((file) =>
    file
      .replace('{configuration}', name)
      .replace('{Configuration}', name[0].toUpperCase() + name.slice(1)),
  );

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
  if (isAbsolute(folder) || relative(root, path).split(/[\\/]/)[0] === '..')
    throw new Error(`${folder} isn't in the workspace.`);
  return path;
}

/** With its links, permissions, attributes and signatures. */
async function copy(from: string, to: string): Promise<void> {
  await mkdir(dirname(to), { recursive: true });
  // Both take no space where the disk can share it, as on a Mac.
  if (process.platform === 'darwin')
    await promisify(execFile)('/bin/cp', ['-cpR', from, to]);
  else
    await cp(from, to, {
      recursive: true,
      verbatimSymlinks: true,
      preserveTimestamps: true,
      mode: constants.COPYFILE_FICLONE,
    });
}

/** Fails before it would go through a link to a folder that isn't Nx's. */
async function makeFolder(root: string, to: string, file: string) {
  let folder = join(root, to);
  for (const part of dirname(file).split(/[\\/]/)) {
    folder = join(folder, part);
    if ((await lstat(folder).catch(() => undefined))?.isSymbolicLink())
      throw new Error(
        `${relative(root, folder)} is a symbolic link, so the build can't be put there. Delete the link and build again.`,
      );
  }
  await mkdir(folder, { recursive: true });
}

/**
 * Replaces the products Nx stores with the ones the tool finished, and returns
 * how many there are. With null for the configuration, it only removes the old ones.
 * Each product is copied first and then renamed, so there's never half of one.
 */
export async function publishProducts(
  root: string,
  { from, to, files }: PublishedProducts,
  configuration: 'debug' | 'release' | null = 'debug',
): Promise<number> {
  const [source, target] = [inWorkspace(root, from), inWorkspace(root, to)];
  const built = configuration
    ? await allMatching(source, forConfiguration(files, configuration))
    : [];
  const old = await allMatching(target, [
    ...forConfiguration(files, 'debug'),
    ...forConfiguration(files, 'release'),
  ]);
  // In the tool's folder, which is the plugin's own.
  const staging = join(source, '.products');
  await rm(staging, { recursive: true, force: true });
  try {
    for (const file of built)
      await copy(join(source, file), join(staging, 'new', file));
    for (const file of built) await makeFolder(root, to, file);
    for (const file of old) {
      await mkdir(dirname(join(staging, 'old', file)), { recursive: true });
      await rename(join(target, file), join(staging, 'old', file));
      if (built.includes(file))
        await rename(join(staging, 'new', file), join(target, file));
    }
    for (const file of built)
      if (!old.includes(file))
        await rename(join(staging, 'new', file), join(target, file));
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
  return built.length;
}
