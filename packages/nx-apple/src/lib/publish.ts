import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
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
   * Below both. `*` is any part of a name, `{a,b}` is one of these, and `[*]`
   * is a `*` in a name. Swift's have `{configuration}` or `{Configuration}`
   * for debug and release.
   */
  files: readonly string[];
  /** Why nobody knows where they are, when a setting changed the build. */
  unknown?: string;
}

export const forConfiguration = (files: readonly string[], name: string) =>
  files.map((file) =>
    file
      .replace('{configuration}', name)
      .replace('{Configuration}', name[0].toUpperCase() + name.slice(1)),
  );

/** The same products in the folder of every configuration. */
export const inAnyConfiguration = (
  products: PublishedProducts,
): PublishedProducts => ({
  ...products,
  files: products.files.map((file) =>
    file.replace(/^Build\/Products\/[^/]+\//, 'Build/Products/*/'),
  ),
});

export const matcher = (pattern: string) =>
  new RegExp(
    `^${pattern.replace(
      /\[(.)\]|\{([\w,]+)\}|([\s\S])/g,
      (_, one, any, other) =>
        any
          ? `(?:${any.replaceAll(',', '|')})`
          : other === '*'
            ? '.*'
            : other === '?'
              ? '.'
              : (one ?? other).replace(/[\\^$.*+?()[\]{}|/-]/, '\\$&'),
    )}$`,
    's',
  );

/**
 * What a pattern names below a folder, as paths from it. It never looks inside
 * a symbolic link. A pattern can't name the folder itself or leave it, because
 * each part has to be a name in a folder.
 */
export async function matchingFiles(
  folder: string,
  pattern: string,
): Promise<string[]> {
  const parts = pattern.split('/');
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

/** What a target can have built, whichever configuration it was. */
const forEither = (files: readonly string[]) => [
  ...forConfiguration(files, 'debug'),
  ...forConfiguration(files, 'release'),
];

/** The products that are in the tool's folder, as paths from it. */
export const productsIn = (
  root: string,
  { from, files }: PublishedProducts,
  configuration?: 'debug' | 'release',
): Promise<string[]> =>
  allMatching(
    inWorkspace(root, from),
    configuration ? forConfiguration(files, configuration) : forEither(files),
  );

/** Changes when a tool writes a product again, or anything in it. */
export async function stateOf(path: string): Promise<string> {
  const stats = await lstat(path).catch(() => undefined);
  const inside = stats?.isDirectory() ? await readdir(path) : [];
  return [
    `${stats?.ino} ${stats?.size} ${stats?.mtimeMs}`,
    ...(await Promise.all(inside.map((name) => stateOf(join(path, name))))),
  ].join();
}

/** Deletes what a copy left behind when something stopped it. */
async function removeLeftovers(folder: string): Promise<void> {
  for (const name of await readdir(folder).catch(() => [])) {
    const [, pid] = /^\.products-(\d+)-/.exec(name) ?? [];
    if (!pid) continue;
    try {
      process.kill(Number(pid), 0);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ESRCH')
        await rm(join(folder, name), { recursive: true, force: true });
    }
  }
}

/** Another build can put its own copy there between the two steps. */
async function replace(next: string, target: string, old: string) {
  for (let attempt = 0; ; attempt++) {
    await rename(target, `${old}-${attempt}`).catch(ignore('ENOENT'));
    try {
      return await rename(next, target);
    } catch (error) {
      if (attempt === 50) throw error;
      ignore('ENOTEMPTY', 'EEXIST', 'EISDIR', 'ENOTDIR')(error);
    }
  }
}

const ignore =
  (...codes: string[]) =>
  (error: unknown) => {
    if (!codes.includes((error as NodeJS.ErrnoException).code ?? ''))
      throw error;
  };

/**
 * Replaces the products Nx stores with these, which the tool finished. Each
 * one is copied first and then renamed, so there's never half of one.
 */
export async function publishProducts(
  root: string,
  { from, to, files }: PublishedProducts,
  built: readonly string[],
): Promise<void> {
  const [source, target] = [inWorkspace(root, from), inWorkspace(root, to)];
  const old = await allMatching(target, forEither(files));
  await removeLeftovers(target);
  if (built.length + old.length === 0) return;
  // On the same disk as the products, which the tool's folder may not be.
  const staging = join(target, `.products-${process.pid}-${randomUUID()}`);
  try {
    await mkdir(join(staging, 'old'), { recursive: true });
    for (const file of built)
      await copy(join(source, file), join(staging, 'new', file));
    for (const file of built) await makeFolder(root, to, file);
    for (const [index, file] of [...new Set([...old, ...built])].entries()) {
      const before = join(staging, 'old', String(index));
      if (built.includes(file))
        await replace(join(staging, 'new', file), join(target, file), before);
      else await rename(join(target, file), before).catch(ignore('ENOENT'));
    }
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}
