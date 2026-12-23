import { lstatSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { Tree } from '@nx/devkit';

/** The longest file or folder name on Windows, macOS and Linux. */
const LONGEST_NAME = 255;
/** The longest whole path. Node gets past the limit on Windows. */
const LONGEST_PATH: Partial<Record<NodeJS.Platform, number>> = {
  darwin: 1023,
  linux: 4095,
};

/** Something on disk that isn't a file or a folder, such as a broken link. */
function isOther(path: string): boolean {
  if (!lstatSync(path, { throwIfNoEntry: false })) return false;
  const target = statSync(path, { throwIfNoEntry: false });
  return !target?.isFile() && !target?.isDirectory();
}

/**
 * Why a new file can't go at a path, or undefined. Nx only finds out while it
 * writes, when the files before it are already there.
 */
export function blockedPath(tree: Tree, path: string): string | undefined {
  const names = path.split('/');
  const long = names.find((name) => name.length > LONGEST_NAME);
  if (long)
    return `the name ${long.slice(0, 40)}... would be ${long.length} characters long, and the limit is ${LONGEST_NAME}`;
  const limit = LONGEST_PATH[process.platform];
  const { length } = Buffer.from(join(tree.root, path));
  if (limit && length > limit)
    return `the path of ${names.at(-1)} would be ${length} characters long, and the limit is ${limit}`;
  for (let depth = 1; depth <= names.length; depth++) {
    const at = names.slice(0, depth).join('/');
    if (
      (depth < names.length && tree.isFile(at)) ||
      isOther(join(tree.root, at))
    )
      return `${at} is in the way, and it isn't a ${depth < names.length ? 'folder' : 'file'}`;
  }
  return undefined;
}
