import { logger } from '@nx/devkit';
import { execFile } from 'node:child_process';
import { mkdtemp, readdir, readFile, rename, rm, stat } from 'node:fs/promises';
import { hostname } from 'node:os';
import { join, relative } from 'node:path';
import { promisify } from 'node:util';
import type { DocsLayout } from './docs-layout';
import {
  changedSince,
  damagedFiles,
  flushFolder,
  flushFolders,
  hashBytes,
  loadRecord,
  readPathState,
  recordFiles,
  restoreFiles,
  restoreGitIndex,
  savedHashes,
  serializeStates,
  writeFlushed,
  writeRecorded,
  type FileRecord,
  type PathState,
  type Rename,
} from './file-record';
import { git, uncommittedChanges, type Repository } from './relayout-git';

const execFileAsync = promisify(execFile);

/**
 * A run keeps its record in a folder with this name, in the worktree's own Git
 * directory. The folder only has this name while files may be half moved:
 * before and after that, it's DRAFT and safe to delete.
 */
const COPY = 'megamono-relayout-';
const DRAFT = `${COPY}tmp-`;
const DRAFT_AGE = 60 * 60 * 1000;

/** Says which process a run belongs to. Its file goes when the run ends. */
interface Owner {
  readonly pid: number;
  readonly host: string;
  /** Tells the process from a later one with the same number. */
  readonly started?: string;
}

interface Journal {
  readonly version: 1;
  readonly to: DocsLayout;
  readonly date: string;
  /** The command that puts everything back. */
  readonly recover: string;
  readonly moves: readonly Rename[];
  readonly states: ReturnType<typeof serializeStates>;
  readonly index?: { readonly mode: number; readonly hash: string };
}

/** The journal as it's saved, so damage to the record itself shows too. */
interface SavedJournal {
  readonly hash: string;
  readonly journal: Journal;
}

const RECORD = 'record.json';
const SAVED_INDEX = 'git-index';

async function readJournal(copy: string): Promise<Journal | undefined> {
  const saved = await readJson<Partial<SavedJournal>>(join(copy, RECORD));
  return saved?.journal?.version === 1 &&
    saved.hash === hashBytes(JSON.stringify(saved.journal))
    ? saved.journal
    : undefined;
}

/** Names each saved file, Git's index included, that can't be trusted. */
function checkCopy(
  copy: string,
  { states, index }: Journal,
): Promise<readonly string[]> {
  return damagedFiles(
    copy,
    new Map([
      ...savedHashes(states),
      ...(index ? [[SAVED_INDEX, index.hash] as const] : []),
    ]),
  );
}

export interface RelayoutRun {
  readonly record: FileRecord;
  readonly moves: readonly Rename[];
  readonly indexBefore: PathState;
  readonly journal: Journal;
  readonly write: (path: string, content: string) => Promise<void>;
}

export interface PreviousRun {
  readonly copy: string;
  /** `unknown` when this can't tell whether the run is still going. */
  readonly state: 'running' | 'unknown' | 'interrupted' | 'unreadable';
  readonly owner?: Owner;
  readonly journal?: Journal;
}

async function processStart(pid: number): Promise<string | undefined> {
  try {
    if (process.platform === 'linux') {
      const line = await readFile(`/proc/${pid}/stat`, 'utf8');
      // The name before the last parenthesis can hold spaces.
      return line.slice(line.lastIndexOf(')') + 2).split(' ')[19];
    }
    if (process.platform === 'win32') return undefined;
    const { stdout } = await execFileAsync(
      'ps',
      ['-o', 'lstart=', '-p', `${pid}`],
      { env: { ...process.env, LC_ALL: 'C', TZ: 'UTC' } },
    );
    return stdout.trim() || undefined;
  } catch {
    return undefined;
  }
}

function processExists(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

async function isRunning({
  pid,
  host,
  started,
}: Owner): Promise<boolean | undefined> {
  if (processExists(pid)) {
    const now = await processStart(pid);
    if (started && now && started === now) return true;
    if (!started || !now) return undefined;
  }
  // A number from another machine or container says nothing here.
  return host === hostname() ? false : undefined;
}

async function readJson<T>(path: string): Promise<T | undefined> {
  try {
    return JSON.parse(await readFile(path, 'utf8')) as T;
  } catch {
    return undefined;
  }
}

/** Written whole or not at all. */
async function writeJson(path: string, value: unknown): Promise<void> {
  await writeFlushed(`${path}.tmp`, `${JSON.stringify(value, null, 2)}\n`);
  await rename(`${path}.tmp`, path);
}

async function claim(copy: string): Promise<void> {
  const owner: Owner = {
    pid: process.pid,
    host: hostname(),
    started: await processStart(process.pid),
  };
  await writeJson(join(copy, 'running'), owner);
}

const release = (copy: string) => rm(join(copy, 'running'), { force: true });

async function copiesIn(gitDirectory: string): Promise<readonly string[]> {
  return (await readdir(gitDirectory))
    .filter((name) => name.startsWith(COPY) && !name.startsWith(DRAFT))
    .sort()
    .map((name) => join(gitDirectory, name));
}

/** Finds a run that is still going, or that stopped halfway. It writes nothing. */
export async function findPreviousRun(
  gitDirectory: string,
): Promise<PreviousRun | undefined> {
  const [copy] = await copiesIn(gitDirectory);
  if (!copy) return undefined;
  const owner = await readJson<Owner>(join(copy, 'running'));
  const running = owner ? await isRunning(owner) : false;
  const journal = await readJournal(copy);
  // The run may have ended while this was reading.
  if (!(await copiesIn(gitDirectory)).includes(copy))
    return findPreviousRun(gitDirectory);
  return {
    copy,
    owner,
    journal,
    state: running
      ? 'running'
      : running === undefined
        ? 'unknown'
        : journal
          ? 'interrupted'
          : 'unreadable',
  };
}

export function previousRunMessage({
  copy,
  state,
  owner,
  journal,
}: PreviousRun): string {
  const to = journal ? ` to ${journal.to}` : '';
  if (state === 'running')
    return `Nothing has moved. Another relayout${to} is still running, as process ${owner?.pid}. Wait for it to end, then run this again.`;
  if (state === 'unknown')
    return `Nothing has moved. Another relayout${to} may still be running, as process ${owner?.pid} on ${owner?.host}, and this can't tell. If you know it has ended, delete ${join(copy, 'running')} and run this again.`;
  if (state === 'unreadable')
    return `Nothing was changed. An earlier relayout was interrupted and left a copy of your files in ${copy}, but its ${RECORD} is missing, damaged or from another version, so this can't put them back for you. The old files are in ${join(copy, 'files')}. Compare them with yours, then delete the folder.`;
  return [
    `Nothing has moved, because an earlier relayout${to} was interrupted${journal ? ` (it started ${journal.date})` : ''}. Some files may have moved and some links may not match them, so don't commit them as they are.`,
    `The files from before it are in ${copy}.`,
    `To put everything back, run:\n  ${journal?.recover}`,
    'If you changed any of those files since, it names them and stops before changing anything. Afterwards, run the relayout again.',
  ].join('\n\n');
}

/** Deletes drafts from runs that ended before they moved anything. */
async function removeOldDrafts(gitDirectory: string): Promise<void> {
  for (const name of await readdir(gitDirectory)) {
    if (!name.startsWith(DRAFT)) continue;
    const draft = join(gitDirectory, name);
    const age = await stat(draft).then(
      ({ mtimeMs }) => Date.now() - mtimeMs,
      () => 0,
    );
    if (age > DRAFT_AGE)
      await rm(draft, { recursive: true, force: true }).catch(() => undefined);
  }
}

/** Records everything a run can change. Nothing may be written before this. */
export async function startRun(
  { top, gitDirectory, index }: Repository,
  {
    paths,
    moves,
    to,
    recover,
  }: {
    readonly paths: readonly string[];
    readonly moves: readonly Rename[];
    readonly to: DocsLayout;
    readonly recover: string;
  },
): Promise<RelayoutRun> {
  let folder: string | undefined;
  try {
    await removeOldDrafts(gitDirectory);
    const draft = await mkdtemp(join(gitDirectory, DRAFT));
    folder = draft;
    await claim(draft);
    const drafted = await recordFiles(top, paths, draft);
    const indexBefore = await readPathState(index);
    if (indexBefore.kind === 'file')
      await writeFlushed(join(draft, SAVED_INDEX), indexBefore.bytes);
    const journal: Journal = {
      version: 1,
      to,
      date: new Date().toISOString(),
      recover,
      moves: moves.map(({ from, to: destination }) => ({
        from: relative(top, from),
        to: relative(top, destination),
      })),
      states: serializeStates(drafted),
      ...(indexBefore.kind === 'file'
        ? {
            index: {
              mode: indexBefore.mode,
              hash: hashBytes(indexBefore.bytes),
            },
          }
        : {}),
    };
    const saved: SavedJournal = {
      hash: hashBytes(JSON.stringify(journal)),
      journal,
    };
    await writeJson(join(draft, RECORD), saved);
    await flushFolders(draft);
    const damaged = await checkCopy(draft, journal);
    if (damaged.length > 0)
      throw new Error(`in the copy, ${damaged.join(', ')}`);
    // From here on, a run that stops can be recovered.
    const copy = join(gitDirectory, COPY + draft.slice(-6));
    await rename(draft, copy);
    folder = copy;
    await flushFolder(gitDirectory);
    // Two runs that start together both see the other here, or one does.
    if ((await copiesIn(gitDirectory)).length > 1)
      throw new Error('another relayout started at the same time');
    const record = { ...drafted, copy };
    return {
      record,
      moves,
      indexBefore,
      journal,
      write: (path, content) => writeRecorded(record, path, content),
    };
  } catch (error) {
    if (folder) await rm(folder, { recursive: true, force: true });
    throw new Error(
      `Nothing has moved, because the files couldn't be recorded first: ${(error as Error).message}`,
      { cause: error },
    );
  }
}

/** Ends a run whose files are all in place. */
export async function discardRun(copy: string): Promise<void> {
  // Renamed first: once this is a draft, stopping halfway leaves no question.
  const draft = join(copy, '..', `${DRAFT}${copy.slice(-6)}`);
  try {
    await rename(copy, draft);
  } catch (error) {
    throw new Error(
      `Everything is in place, but the copy in ${copy} can't be removed: ${(error as Error).message}. Delete that folder before the next relayout.`,
      { cause: error },
    );
  }
  await rm(draft, { recursive: true, force: true }).catch(() => undefined);
}

const listed = (lines: readonly string[]) =>
  lines.map((line) => `- ${line}`).join('\n');

function describe(
  { root, states }: FileRecord,
  { path, reason }: { readonly path: string; readonly reason: string },
): string {
  const before = states.get(path)?.kind;
  return `- ${relative(root, path)}${before === 'missing' ? " (it wasn't there before)" : ''}: ${reason}`;
}

/**
 * Puts everything back after a failed step, and says how it went. It uses what
 * the run still holds in memory, so a damaged copy can't spoil it.
 */
export async function undoRun(
  { index }: Repository,
  { record, moves, indexBefore, journal }: RelayoutRun,
  reason: string,
): Promise<string> {
  const left = (await restoreFiles(record, moves)).map((path) =>
    describe(record, path),
  );
  const indexProblem = await restoreGitIndex(index, indexBefore);
  if (indexProblem)
    left.push(`- Git's index, saved as git-index: ${indexProblem}`);
  if (left.length === 0) {
    await discardRun(record.copy);
    return `The move failed, so everything is back as it was: ${reason}`;
  }
  await release(record.copy);
  const damaged = await checkCopy(record.copy, journal);
  return `The move failed: ${reason}\n\nThese aren't back as they were:\n${left.join('\n')}\n\nEverything else is back. ${
    damaged.length > 0
      ? `The copy from before the move, in ${record.copy}, isn't complete either:\n${listed(damaged)}`
      : `A copy from before the move is in ${record.copy}. Once nothing is in the way, put the rest back with:\n  ${journal.recover}`
  }`;
}

type IndexEntries = ReadonlyMap<string, readonly string[]>;

/** What Git has staged: `<flag> <mode> <hash> <stage>` for each path. */
async function indexEntries(
  top: string,
  index?: string,
): Promise<IndexEntries> {
  const entries = new Map<string, string[]>();
  const output = await git(
    top,
    ['ls-files', '-s', '-v', '-z', '--full-name', ':/'],
    index ? { env: { GIT_INDEX_FILE: index } } : {},
  );
  for (const line of output.split('\0').filter(Boolean)) {
    const tab = line.indexOf('\t');
    const path = line.slice(tab + 1);
    entries.set(path, [...(entries.get(path) ?? []), line.slice(0, tab)]);
  }
  return entries;
}

const sameEntry = (
  path: string,
  left: IndexEntries,
  right: IndexEntries,
): boolean => `${left.get(path)}` === `${right.get(path)}`;

const hashOf = (entry: string | undefined) => entry?.split(' ')[2];

interface IndexPlan {
  /** Staged versions that aren't the run's. */
  readonly conflicts: readonly string[];
  readonly restore: () => Promise<string | undefined>;
}

/**
 * Works out how to put Git's index back. If only the run changed it, the saved
 * file replaces it. If other files were staged or committed since, only the
 * run's own paths go back, and the rest stays.
 */
async function planIndex(
  { top, index }: Repository,
  { record, moves, indexBefore }: Omit<RelayoutRun, 'write' | 'journal'>,
): Promise<IndexPlan> {
  const saved = join(record.copy, SAVED_INDEX);
  const before = await indexEntries(top, saved);
  const now = await indexEntries(top);
  const name = (path: string) => relative(top, path).replaceAll('\\', '/');
  const own = new Set([...record.states.keys()].map(name));
  const sources = new Map(moves.map(({ from, to }) => [name(to), name(from)]));
  const changed = [...new Set([...before.keys(), ...now.keys()])].filter(
    (path) => !sameEntry(path, before, now),
  );
  const conflicts: string[] = [];
  for (const path of changed.filter((entry) => own.has(entry))) {
    const entries = now.get(path);
    if (!entries) continue;
    const known = [path, sources.get(path) ?? path].map((entry) =>
      hashOf(before.get(entry)?.[0]),
    );
    const next = join(record.copy, 'new', path);
    if ((await readPathState(next)).kind === 'file')
      known.push(
        (await git(top, ['hash-object', `--path=${path}`, '--', next])).trim(),
      );
    if (entries.length > 1 || !known.includes(hashOf(entries[0])))
      conflicts.push(path);
  }
  const restore = async () => {
    if (changed.every((path) => own.has(path)))
      return restoreGitIndex(index, indexBefore);
    try {
      const lines = changed
        .filter((path) => own.has(path))
        .flatMap((path) => {
          const entry = before.get(path)?.[0]?.split(' ');
          const zeros = '0'.repeat(
            (hashOf(now.get(path)?.[0]) ?? entry?.[2] ?? '').length,
          );
          return [
            `0 ${zeros}\t${path}\0`,
            ...(entry
              ? [`${entry[1]} ${entry[2]} ${entry[3]}\t${path}\0`]
              : []),
          ];
        });
      // Removals first, so a file can take the place of a folder.
      lines.sort((left, right) =>
        left.startsWith('0 ') === right.startsWith('0 ')
          ? 0
          : left.startsWith('0 ')
            ? -1
            : 1,
      );
      await git(top, ['update-index', '-z', '--index-info'], {
        input: lines.join(''),
      });
      // It exits with 1 when a file has changes, which isn't a problem here.
      await git(top, ['update-index', '-q', '--refresh']).catch(() => '');
      const after = await indexEntries(top);
      const wrong = [...own].filter((path) => !sameEntry(path, before, after));
      return wrong.length > 0 ? `${wrong.join(', ')} differ.` : undefined;
    } catch (error) {
      return (error as Error).message;
    }
  };
  return { conflicts, restore };
}

/**
 * Puts everything back after an interrupted run, unless someone has changed the
 * same files since. Returns what to tell them, or throws it.
 */
export async function recoverRun(
  repository: Repository,
  { copy, state, journal, ...rest }: PreviousRun,
): Promise<string> {
  const { top, root, index } = repository;
  if (state !== 'interrupted' || !journal)
    throw new Error(previousRunMessage({ copy, state, journal, ...rest }));
  if ((await readPathState(`${index}.lock`)).kind !== 'missing')
    throw new Error(
      `Nothing has been put back yet, because another Git command is using this repository. Let it finish, or remove ${index}.lock if nothing is running. Then run this again.`,
    );
  await claim(copy);
  const signals = watchSignals();
  try {
    const damaged = await checkCopy(copy, journal);
    if (damaged.length > 0)
      throw new Error(
        `Nothing has been put back, and nothing was changed, because the copy in ${copy} isn't complete:\n${listed(damaged)}\n\nIf you have one of those files from Git or a backup, put it in that folder and run this again. Otherwise compare the other files there with yours by hand, and keep the folder until you're done.`,
      );
    const record = await loadRecord(top, copy, journal.states);
    const moves = journal.moves.map(({ from, to }) => ({
      from: join(top, from),
      to: join(top, to),
    }));
    const saved = await readPathState(join(copy, SAVED_INDEX));
    const indexBefore: PathState =
      saved.kind === 'file'
        ? { ...saved, mode: journal.index?.mode ?? saved.mode }
        : saved;
    const changed = await changedSince(record, moves);
    const plan = await planIndex(repository, { record, moves, indexBefore });
    const conflicts = [
      ...changed.map(
        ({ path, reason }) => `- ${relative(top, path)}: ${reason}`,
      ),
      ...plan.conflicts.map(
        (path) =>
          `- ${path}: Another version of it is staged. Unstage it with git restore --staged.`,
      ),
    ];
    if (conflicts.length > 0)
      throw new Error(
        `Nothing has been put back, because these changed after the move was interrupted:\n${conflicts.join('\n')}\n\nKeep your version somewhere else. Then put the old one in its place, or remove it if there wasn't one, and run this again:\n  ${journal.recover}`,
      );
    const left = (await restoreFiles(record, moves)).map((path) =>
      describe(record, path),
    );
    const indexProblem = await plan.restore();
    if (indexProblem)
      left.push(`- Git's index, saved as git-index: ${indexProblem}`);
    if (left.length > 0)
      throw new Error(
        `These aren't back as they were:\n${left.join('\n')}\n\nEverything else is back. The copy is still in ${copy}. Once nothing is in the way, run this again:\n  ${journal.recover}`,
      );
    await discardRun(copy);
  } catch (error) {
    await release(copy);
    throw error;
  } finally {
    signals.stop();
  }
  const dirty = await uncommittedChanges(root);
  return `Everything is back as it was before the interrupted relayout to ${journal.to}, and each file matches its copy.${dirty.length > 0 ? ' Git still shows changes, because something was committed or changed since. Review them with git status, and commit them before you run the relayout again.' : ' You can run the relayout again.'}`;
}

export interface SignalWatch {
  readonly throwIfStopped: () => void;
  readonly stop: () => void;
}

const EXIT_CODES = { SIGHUP: 129, SIGINT: 130, SIGTERM: 143 } as const;
/** One Ctrl-C can arrive twice: from the terminal, and again from Nx. */
const SAME_PRESS = 1000;

/**
 * Holds signals that would end the process, so a run can put everything back
 * first. A second one ends it at once, and the next run finds the copy.
 */
export function watchSignals(): SignalWatch {
  let stoppedBy: string | undefined;
  let since = 0;
  const names = Object.keys(EXIT_CODES) as (keyof typeof EXIT_CODES)[];
  const listener = (signal: NodeJS.Signals) => {
    if (stoppedBy) {
      if (Date.now() - since < SAME_PRESS) return;
      process.exit(EXIT_CODES[signal as keyof typeof EXIT_CODES]);
    }
    stoppedBy = signal;
    since = Date.now();
    // The terminal may be gone, and a failed write must not end the process.
    for (const stream of [process.stdout, process.stderr])
      stream.on('error', () => undefined);
    logger.warn('Stopping. Every file goes back to how it was first.');
  };
  for (const name of names) process.on(name, listener);
  return {
    throwIfStopped: () => {
      if (stoppedBy) throw new Error(`it was stopped by ${stoppedBy}`);
    },
    stop: () => {
      for (const name of names) process.off(name, listener);
    },
  };
}
