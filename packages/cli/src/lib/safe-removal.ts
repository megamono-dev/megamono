/*
 * Deletes a folder, and only that folder. The CLI ships a copy of this file.
 * Edit it only in packages/plugin/src/lib/safe-removal.ts, then run
 * `node tools/sync-shared-files.mjs`.
 */
import { lstatSync, realpathSync, rmSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';

/** One folder to delete, and what it was when the plan was made. */
export interface Removal {
  readonly path: string;
  /** The folder it has to be in. */
  readonly within: string;
  readonly device: number;
  readonly inode: number;
}

/**
 * A folder that can be deleted, or why it can't. Neither the folder nor
 * anything between it and `within` may be a link, so a delete can't end up
 * somewhere else. Links inside the folder are deleted, and not followed.
 */
export function planRemoval(within: string, path: string): Removal | string {
  const inside = relative(resolve(within), resolve(path));
  if (inside === '' || inside === '..' || inside.startsWith(`..${sep}`))
    return `it isn't inside ${within}`;
  try {
    const stats = lstatSync(path);
    if (stats.isSymbolicLink()) return "it's a link";
    if (!stats.isDirectory()) return "it isn't a folder";
    if (
      realpathSync(dirname(path)) !==
      join(realpathSync(within), dirname(inside))
    )
      return "it's behind a link";
    if (process.getuid && stats.uid !== process.getuid())
      return 'it belongs to another user';
    return { path, within, device: stats.dev, inode: stats.ino };
  } catch {
    return "it can't be read";
  }
}

/** Delete it if it's still what the plan was about, or say why not. */
export function applyRemoval(removal: Removal): string | undefined {
  const now = planRemoval(removal.within, removal.path);
  if (typeof now === 'string') return now;
  if (now.device !== removal.device || now.inode !== removal.inode)
    return 'something replaced it after the plan was made';
  try {
    rmSync(removal.path, { recursive: true, maxRetries: 3 });
    return undefined;
  } catch (error) {
    return `deleting it failed (${(error as NodeJS.ErrnoException).code ?? 'unknown'})`;
  }
}
