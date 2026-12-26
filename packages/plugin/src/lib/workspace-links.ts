import { existsSync, lstatSync, realpathSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { logger, type Tree } from '@nx/devkit';
import { isInside } from './file-record';

/** The first symbolic link on the way to a path in the repository, itself included. */
export function linkOnPath(root: string, path: string): string | undefined {
  let current = '';
  for (const part of path.split('/')) {
    current = current ? `${current}/${part}` : part;
    const entry = lstatSync(join(root, current), { throwIfNoEntry: false });
    if (!entry) return undefined;
    if (entry.isSymbolicLink()) return current;
  }
  return undefined;
}

/** Whether writing to a path would change something outside the repository. */
export function leadsOutside(root: string, path: string): boolean {
  // The tree of a unit test has no folder.
  if (!existsSync(root)) return false;
  let existing = resolve(root, path);
  while (!lstatSync(existing, { throwIfNoEntry: false }))
    existing = dirname(existing);
  try {
    return !isInside(realpathSync(root), realpathSync(existing));
  } catch {
    // Nobody can tell where a broken link leads.
    return true;
  }
}

/**
 * Why Megamono doesn't write a path, and the first step to change that, or
 * undefined when the path stays inside the repository. End it with the step
 * that comes next.
 */
export function outsideLinkProblem(
  root: string,
  path: string,
): string | undefined {
  if (!leadsOutside(root, path)) return undefined;
  const link = linkOnPath(root, path) ?? path;
  return `${link} is a symbolic link that leads outside the repository, so Megamono doesn't write ${link === path ? 'to it' : path}. Replace the link with a copy of what it points to`;
}

const reported = new WeakMap<Tree, Set<string>>();

/**
 * Whether a migration has to leave a path alone because a symbolic link leads
 * to it. Writing would change the file it points to, which can be shared with
 * other repositories. Says so once for each link.
 */
export function leaveLinked(tree: Tree, path: string): boolean {
  const link = linkOnPath(tree.root, path);
  if (link === undefined) return false;
  const links = reported.get(tree) ?? new Set();
  reported.set(tree, links);
  if (!links.has(link))
    logger.warn(
      `${link} is a symbolic link, so Megamono leaves it and what it points to alone. To get Megamono's new version, replace the link with a copy of what it points to, then run the migrations again.`,
    );
  links.add(link);
  return true;
}
