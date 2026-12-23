import {
  mkdir,
  mkdtemp,
  readdir,
  realpath,
  rename,
  rm,
  rmdir,
  unlink,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import {
  changedSince,
  readPathState,
  recordFiles,
  restoreFiles,
  writeRecorded,
  type FileRecord,
  type Rename,
} from '../file-record';
import { findRepository } from '../relayout-git';
import { watchSignals } from '../relayout-journal';
import { restoreProblem } from './git';
import { markWriting } from './interrupted';
import type { TidyPlan } from './plan';

/** Removes the folders that a move or deletion emptied. */
async function removeEmptyFolders(root: string, path: string): Promise<void> {
  let folder = dirname(path);
  while (folder !== root && (await readdir(folder)).length === 0) {
    await rmdir(folder);
    folder = dirname(folder);
  }
}

/** Puts every file back, apart from any that someone else has changed since. */
async function undo(
  record: FileRecord,
  moves: readonly Rename[],
  deleted: ReadonlySet<string>,
): Promise<string> {
  const left = new Map<string, string>();
  for (const { path, reason } of await changedSince(record, moves))
    if (!deleted.has(path) || (await readPathState(path)).kind !== 'missing')
      left.set(path, reason);
  const ours = new Map([...record.states].filter(([path]) => !left.has(path)));
  for (const { path, reason } of await restoreFiles(
    { ...record, states: ours },
    moves,
  ))
    left.set(path, reason);
  if (left.size === 0) {
    await rm(record.copy, { recursive: true, force: true });
    return 'Every file is as it was.';
  }
  const lines = [...left].map(
    ([path, reason]) => `- ${relative(record.root, path)}: ${reason}`,
  );
  return `These aren't back as they were:\n${lines.join('\n')}\nEverything else is. The files from before are in ${join(record.copy, 'files')}.`;
}

/**
 * Writes a plan. Everything it can change is recorded first, so if a step fails
 * it all goes back, and the error says how that went.
 */
export async function writePlan(
  workspaceRoot: string,
  { files, report }: Pick<TidyPlan, 'files' | 'report'>,
): Promise<void> {
  const root = await realpath(workspaceRoot);
  const at = (path: string) => join(root, path);
  const moves = report.changes.flatMap(({ path, from }) =>
    from ? [{ from: at(from), to: at(path) }] : [],
  );
  const copy = await mkdtemp(join(tmpdir(), 'megamono-tidy-'));
  let record: FileRecord;
  try {
    record = await recordFiles(
      root,
      files.map(({ path }) => at(path)),
      copy,
    );
    // The plan is a moment old, and someone may have used one of its names.
    for (const { path, action } of report.changes)
      if (
        ['create', 'move'].includes(action) &&
        record.states.get(at(path))?.kind !== 'missing'
      )
        throw new Error(`${path} was added after the plan was made.`);
    for (const { path, before } of files) {
      if (!before) continue;
      const now = record.states.get(at(path));
      if (now?.kind !== 'file' || !now.bytes.equals(before))
        throw new Error(
          `${path} changed after the plan was made. Run tidy again.`,
        );
      // The plan checked this too, but the file may have changed in between.
      const problem = restoreProblem(root, path);
      if (problem) throw new Error(problem);
    }
  } catch (error) {
    await rm(copy, { recursive: true, force: true });
    throw new Error(
      `Nothing was changed, because the files couldn't be recorded first. ${(error as Error).message}`,
      { cause: error },
    );
  }
  const deleted = new Set<string>();
  /** Someone can save a file while the others are being written. */
  const assertUnchanged = async (path: string) => {
    const before = record.states.get(path);
    const now = await readPathState(path);
    if (
      before?.kind === 'file' &&
      !(now.kind === 'file' && now.bytes.equals(before.bytes))
    )
      throw new Error(`${relative(root, path)} changed in the meantime.`);
    if (before?.kind === 'missing' && now.kind !== 'missing')
      throw new Error(`${relative(root, path)} was added in the meantime.`);
  };
  const moved = new Set(moves.map(({ to }) => to));
  const repository = await findRepository(root);
  const unmark =
    repository && (await markWriting(root, repository.gitDirectory, { files }));
  const signals = watchSignals();
  try {
    for (const { from, to } of moves) {
      signals.throwIfStopped();
      await assertUnchanged(from);
      await assertUnchanged(to);
      await mkdir(dirname(to), { recursive: true });
      await rename(from, to);
    }
    for (const { path, content } of files) {
      if (!content) continue;
      signals.throwIfStopped();
      if (!moved.has(at(path))) await assertUnchanged(at(path));
      await mkdir(dirname(at(path)), { recursive: true });
      await writeRecorded(record, at(path), content);
    }
    const sources = new Set(moves.map(({ from }) => from));
    for (const { path, content } of files) {
      if (content) continue;
      signals.throwIfStopped();
      if (!sources.has(at(path))) {
        await assertUnchanged(at(path));
        await unlink(at(path));
        deleted.add(at(path));
      }
      await removeEmptyFolders(root, at(path));
    }
    signals.throwIfStopped();
  } catch (error) {
    throw new Error(
      `The fixes couldn't be written: ${(error as Error).message} ${await undo(record, moves, deleted)}`,
      { cause: error },
    );
  } finally {
    signals.stop();
    unmark?.();
  }
  await rm(copy, { recursive: true, force: true }).catch(() => undefined);
}
