import { existsSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { hashBytes, writeFlushed } from '../file-record';
import { restoreProblem, shellQuote } from './git';
import type { TidyPlan } from './plan';

/** In Git's own folder, while tidy is writing. A run that's killed leaves it. */
const MARKER = 'megamono-tidy.json';

interface Marker {
  readonly version: 1;
  /** The workspace, which can be a folder in the repository. */
  readonly root: string;
  readonly files: readonly {
    readonly path: string;
    readonly isNew: boolean;
    /** Of what tidy writes. Undefined for a file it moves or deletes. */
    readonly hash?: string;
    /** Of what the file held. A moved file holds this until it's written. */
    readonly was?: string;
  }[];
}

export async function markWriting(
  root: string,
  gitDirectory: string,
  { files }: Pick<TidyPlan, 'files'>,
): Promise<() => void> {
  const file = join(gitDirectory, MARKER);
  const marker: Marker = {
    version: 1,
    root,
    files: files.map(({ path, content, before }) => ({
      path,
      isNew: before === undefined,
      ...(content ? { hash: hashBytes(content) } : {}),
      ...(before ? { was: hashBytes(before) } : {}),
    })),
  };
  await writeFlushed(file, JSON.stringify(marker));
  return () => rmSync(file, { force: true });
}

/**
 * How to go back, when an earlier run was killed while it wrote its fixes. Only
 * files that still hold what that run wrote are named for restoring, because
 * any other difference can be a person's work.
 */
export function interruptedTidy(
  root: string,
  gitDirectory: string,
): string | undefined {
  let marker: Marker;
  try {
    marker = JSON.parse(readFileSync(join(gitDirectory, MARKER), 'utf8'));
  } catch {
    return undefined;
  }
  if (marker.version !== 1 || marker.root !== root) return undefined;
  const moved = new Set(marker.files.map(({ was }) => was));
  const restore: string[] = [];
  const remove: string[] = [];
  const unclear: string[] = [];
  for (const { path, isNew, hash } of marker.files) {
    const file = join(root, path);
    const now = existsSync(file) ? hashBytes(readFileSync(file)) : undefined;
    if (now === undefined) {
      if (!isNew) restore.push(path);
    } else if (restoreProblem(root, path)) {
      if (now !== hash && !(isNew && moved.has(now))) unclear.push(path);
      else if (isNew) remove.push(path);
      else restore.push(path);
    }
  }
  if (restore.length + remove.length + unclear.length === 0) return undefined;
  const names = (paths: readonly string[]) => paths.map(shellQuote).join(' ');
  return [
    'Nothing was changed. An earlier tidy may have been interrupted while it wrote its fixes, so some of them may be half done.',
    ...(restore.length + remove.length > 0
      ? [
          `To go back to the last commit, run:${[
            ...(restore.length > 0
              ? [
                  `git restore --source=HEAD --staged --worktree -- ${names(restore)}`,
                ]
              : []),
            ...(remove.length > 0 ? [`git clean -f -- ${names(remove)}`] : []),
          ]
            .map((command) => `\n  ${command}`)
            .join('')}`,
        ]
      : []),
    ...(unclear.length > 0
      ? [
          `These may be cut short, or hold your own changes, so look at them first: ${unclear.join(', ')}.`,
        ]
      : []),
    'Then run tidy again.',
  ].join('\n\n');
}
