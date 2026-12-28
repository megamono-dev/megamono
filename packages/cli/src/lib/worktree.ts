import {
  existsSync,
  lstatSync,
  readdirSync,
  realpathSync,
  statSync,
} from 'node:fs';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { doctorRoot } from './doctor.js';
import {
  isInside,
  listWorktrees,
  readGit,
  realPath,
  type GitWorktree,
} from './git-worktrees.js';
import { readDaemon } from './worktree-daemon.js';
import { diskByKind } from './worktree-disk.js';
import { changeGit } from './worktree-git.js';
import {
  applyRemovals,
  branchesToDelete,
  mergedStateOf,
  planRemovals,
  removalReasons,
  type RemovalContext,
} from './worktree-removal.js';
import {
  worktreeReport,
  type Refusal,
  type WorktreeInfo,
  type WorktreeReport,
} from './worktree-report.js';
import {
  SettingsError,
  worktreeDirectory,
  worktreeSettings,
} from './worktree-settings.js';
import { fetchBase, setUp, type SetupIo } from './worktree-setup.js';
import {
  baseBranch,
  DAY,
  lastActivity,
  lastCommit,
  uncommittedFiles,
  unpushedCommits,
} from './worktree-state.js';

/** A command that can't start, or that would do something unsafe. */
export class WorktreeError extends Error {}

/** A report, and the text of `megamono cache status` when setup has one. */
export interface WorktreeResult {
  readonly report: WorktreeReport;
  readonly cacheText?: string;
}

interface Repository {
  readonly worktrees: readonly GitWorktree[];
  readonly main: GitWorktree;
  /** The checkout that a folder is in. A bare repository's folder is in none. */
  readonly current?: GitWorktree;
  /** Where the workspace is in every checkout, or empty for its root. */
  readonly prefix: string;
}

function repositoryAt(folder: string): Repository {
  if (!statSync(folder, { throwIfNoEntry: false })?.isDirectory())
    throw new WorktreeError(`${folder} isn't a folder.`);
  const worktrees = listWorktrees(folder);
  if (!worktrees?.length)
    throw new WorktreeError(
      'There is no Git repository in this folder or above it. Run this inside a repository that has a commit.',
    );
  const top = readGit(folder, ['rev-parse', '--show-toplevel'])?.replace(
    /\n$/,
    '',
  );
  const current =
    top === undefined
      ? undefined
      : worktrees.find(({ path }) => realPath(path) === realPath(top));
  const root = doctorRoot(realPath(folder));
  const prefix =
    top !== undefined && root && isInside(top, root)
      ? relative(realPath(top), realPath(root))
      : '';
  return {
    worktrees,
    main: worktrees[0],
    ...(current ? { current } : {}),
    prefix,
  };
}

/** The settings of the checkout you're in, or of the main one. */
function settingsOf({ current, main, prefix }: Repository) {
  try {
    return worktreeSettings(join((current ?? main).path, prefix));
  } catch (error) {
    if (error instanceof SettingsError) throw new WorktreeError(error.message);
    throw error;
  }
}

/** A path that needn't exist yet, with the links in its parents resolved. */
function realFuturePath(path: string): string {
  const rest: string[] = [];
  let folder = resolve(path);
  while (!lstatSync(folder, { throwIfNoEntry: false })) {
    rest.unshift(basename(folder));
    folder = dirname(folder);
  }
  try {
    return join(realpathSync(folder), ...rest);
  } catch {
    throw new WorktreeError(`${folder} is a link to nothing.`);
  }
}

/** Throws unless a new worktree can go here without getting in anyone's way. */
function checkNewPath(path: string, { worktrees }: Repository): void {
  if (existsSync(path)) {
    if (!statSync(path).isDirectory() || readdirSync(path).length > 0)
      throw new WorktreeError(
        `${path} exists already, and isn't an empty folder.`,
      );
  }
  const around = worktrees.find(
    (other) =>
      !other.bare && existsSync(other.path) && isInside(other.path, path),
  );
  if (!around) return;
  const inside = relative(realPath(around.path), path);
  if (
    inside.split(/[\\/]/)[0] === '.git' ||
    readGit(around.path, ['check-ignore', '-q', '--', `${inside}/`]) ===
      undefined
  )
    throw new WorktreeError(
      `${path} is inside the checkout ${around.path}, and Git doesn't ignore it there, so it would show up as new files. Choose a folder outside of it, or add it to .gitignore.`,
    );
}

export async function addWorktree(
  cwd: string,
  branch: string,
  { from, path: chosen }: { readonly from?: string; readonly path?: string },
  io: SetupIo,
): Promise<WorktreeResult> {
  const repository = repositoryAt(cwd);
  const { main, prefix, worktrees } = repository;
  const git = main.path;
  if (
    branch.startsWith('-') ||
    readGit(git, ['check-ref-format', '--branch', branch])?.trim() !== branch
  )
    throw new WorktreeError(`${branch} isn't a name that a branch can have.`);
  const taken = worktrees.find((other) => other.branch === branch);
  if (taken)
    throw new WorktreeError(
      `${branch} is checked out already, in ${taken.path}. To prepare it, run: megamono worktree setup ${taken.path}`,
    );
  const path = realFuturePath(
    chosen === undefined
      ? join(worktreeDirectory(main, settingsOf(repository)), branch)
      : resolve(cwd, chosen),
  );
  checkNewPath(path, repository);

  const earlier = baseBranch(join((repository.current ?? main).path, prefix));
  if (earlier?.remote) io.say(`Fetching ${earlier.remote}`);
  const warnings = fetchBase(git, earlier);
  const base = baseBranch(join((repository.current ?? main).path, prefix));
  const commitOf = (ref: string, folder = git) =>
    readGit(folder, [
      'rev-parse',
      '--verify',
      '--quiet',
      '--end-of-options',
      `${ref}^{commit}`,
    ])?.trim();
  const local = commitOf(`refs/heads/${branch}`) !== undefined;
  const remote =
    !local &&
    base?.remote !== undefined &&
    commitOf(`refs/remotes/${base.remote}/${branch}`) !== undefined;
  if ((local || remote) && from !== undefined)
    throw new WorktreeError(
      `The branch ${branch} exists already, so --from can't say where it starts. Leave out --from, or choose another name.`,
    );
  let created: 'new-branch' | 'local-branch' | 'remote-branch';
  let args: readonly string[];
  if (local) {
    created = 'local-branch';
    args = [path, branch];
  } else if (remote) {
    created = 'remote-branch';
    args = ['--track', '-b', branch, path, `${base?.remote}/${branch}`];
  } else {
    created = 'new-branch';
    const start = from ?? base?.ref;
    if (start === undefined)
      throw new WorktreeError(
        "There's no default branch to start from. Say where the branch starts with --from=<ref>.",
      );
    // HEAD is another commit in each checkout, and people mean the one they're in.
    const commit = commitOf(start, from === undefined ? git : cwd);
    if (!commit)
      throw new WorktreeError(
        `Git doesn't know ${start}, so nothing was made.`,
      );
    args = ['--no-track', '-b', branch, path, commit];
  }
  const { ok, message } = changeGit(git, ['worktree', 'add', ...args]);
  if (!ok) {
    const half = existsSync(path)
      ? ` ${path} is there, so look at it before you try again.`
      : '';
    throw new WorktreeError(`The worktree wasn't made. ${message}${half}`);
  }
  const worktree = listWorktrees(git)?.find(
    (other) => realPath(other.path) === realPath(path),
  );
  if (!worktree)
    throw new WorktreeError(`Git made ${path}, but doesn't list it.`);
  return await finishSetup('add', worktree, repository, io, {
    created,
    warnings,
    ...(base ? { base } : {}),
  });
}

async function finishSetup(
  command: 'add' | 'setup',
  worktree: GitWorktree,
  { main, prefix }: Repository,
  io: SetupIo,
  options: Pick<Parameters<typeof setUp>[1], 'created' | 'warnings' | 'base'>,
): Promise<WorktreeResult> {
  try {
    const { setup, cacheText, failed } = await setUp(
      worktree,
      { main, prefix, ...options },
      io,
    );
    return {
      report: worktreeReport(command, failed === undefined ? 'ok' : 'failed', {
        setup,
        ...(failed === undefined
          ? {}
          : { error: { code: 'failed', message: failed } }),
      }),
      ...(cacheText ? { cacheText } : {}),
    };
  } catch (error) {
    if (!(error instanceof SettingsError)) throw error;
    return {
      report: worktreeReport(command, 'failed', {
        error: {
          code: 'failed',
          message: `${worktree.path} isn't ready. ${error.message}`,
        },
      }),
    };
  }
}

export async function setupWorktree(
  cwd: string,
  path: string | undefined,
  io: SetupIo,
): Promise<WorktreeResult> {
  const repository = repositoryAt(resolve(cwd, path ?? '.'));
  const { current, prefix } = repository;
  if (!current)
    throw new WorktreeError(
      "This folder isn't in a checkout. Say which worktree to prepare: megamono worktree setup <path>",
    );
  const root = join(current.path, prefix);
  const earlier = baseBranch(root);
  if (earlier?.remote) io.say(`Fetching ${earlier.remote}`);
  const warnings = fetchBase(root, earlier);
  return await finishSetup('setup', current, repository, io, {
    created: null,
    warnings,
  });
}

function describe(
  worktree: GitWorktree,
  context: Pick<RemovalContext, 'base' | 'prefix'>,
): WorktreeInfo {
  const { path, main, bare, head, branch, locked } = worktree;
  const gone = !existsSync(path);
  const known = {
    path,
    main,
    bare,
    branch: branch ?? null,
    locked: locked ?? null,
    gone,
  };
  if (gone || bare)
    return {
      ...known,
      merged: null,
      lastCommit: null,
      uncommitted: null,
      unpushed: null,
      daemon: null,
      disk: null,
    };
  const commit = lastCommit(path);
  return {
    ...known,
    merged: main ? null : mergedStateOf(worktree, context),
    lastCommit: commit
      ? {
          hash: commit.hash,
          subject: commit.subject,
          date: new Date(commit.at).toISOString(),
        }
      : null,
    uncommitted: uncommittedFiles(path)?.length ?? null,
    unpushed: head ? (unpushedCommits(path, head, context.base) ?? null) : null,
    daemon: readDaemon(join(path, context.prefix)) ?? null,
    disk: diskByKind(path),
  };
}

export function listAll(cwd: string): WorktreeResult {
  const { worktrees, current, main, prefix } = repositoryAt(cwd);
  const base = baseBranch(join((current ?? main).path, prefix));
  return {
    report: worktreeReport('list', 'ok', {
      worktrees: worktrees.map((worktree) =>
        describe(worktree, { base, prefix }),
      ),
    }),
  };
}

export interface RemovalOptions {
  readonly yes: boolean;
  readonly deleteBranch: boolean;
  /** Called with the plan before anything in it is deleted. */
  beforeRemoving?(report: WorktreeReport): void;
}

async function removeAll(
  command: 'remove' | 'prune',
  chosen: readonly GitWorktree[],
  settings: Omit<RemovalContext, 'deleted'>,
  { yes, beforeRemoving }: RemovalOptions,
): Promise<WorktreeResult> {
  const refused: Refusal[] = [];
  const all = chosen.map((worktree) => ({
    worktree,
    merged: existsSync(worktree.path)
      ? mergedStateOf(worktree, settings)
      : ('unknown' as const),
  }));
  // Some of them can still be refused. Then their branches stay too, and this
  // counts them as deleted, which only keeps more.
  const context: RemovalContext = {
    ...settings,
    deleted: settings.deleteBranch ? branchesToDelete(all) : [],
  };
  const allowed = all.flatMap(({ worktree, merged }) => {
    const reasons = removalReasons(worktree, merged, context);
    if (reasons.length === 0) return [{ worktree, merged }];
    refused.push({
      path: worktree.path,
      branch: worktree.branch ?? null,
      reasons,
    });
    return [];
  });
  if (command === 'remove' && refused.length > 0)
    return {
      report: worktreeReport(command, 'refused', {
        refused,
        error: { code: 'preflight', message: 'Nothing was removed.' },
      }),
    };
  const plan = planRemovals(allowed, context);
  const planned = worktreeReport(command, 'planned', { plan, refused });
  if (!yes) return { report: planned };
  if (plan.length > 0) beforeRemoving?.(planned);
  const { removed, problems } = await applyRemovals(plan, context);
  return {
    report: worktreeReport(
      command,
      problems.length > 0 ? 'failed' : 'applied',
      {
        plan,
        refused,
        removed,
        ...(problems.length > 0
          ? { error: { code: 'failed', message: problems.join('\n') } }
          : {}),
      },
    ),
  };
}

function removalContext(
  cwd: string,
  repository: Repository,
  { deleteBranch }: RemovalOptions,
): Omit<RemovalContext, 'deleted'> {
  const { worktrees, current, main, prefix } = repository;
  const settings = settingsOf(repository);
  return {
    worktrees,
    base: baseBranch(join((current ?? main).path, prefix)),
    prefix,
    cwd,
    directory: worktreeDirectory(main, settings),
    copy: settings.copy,
    deleteBranch,
  };
}

export async function removeWorktree(
  cwd: string,
  target: string,
  options: RemovalOptions,
): Promise<WorktreeResult> {
  const repository = repositoryAt(cwd);
  const { worktrees } = repository;
  const byBranch = worktrees.find(({ branch }) => branch === target);
  const path = realPath(resolve(cwd, target));
  const byPath = worktrees.find((other) => realPath(other.path) === path);
  if (byBranch && byPath && byBranch !== byPath)
    throw new WorktreeError(
      `${target} is the branch in ${byBranch.path}, and also the folder of another worktree. Give the full path of the one you mean.`,
    );
  const worktree = byBranch ?? byPath;
  if (!worktree)
    throw new WorktreeError(
      `No worktree has the branch or the path ${target}. To see them all, run: megamono worktree list`,
    );
  return await removeAll(
    'remove',
    [worktree],
    removalContext(cwd, repository, options),
    options,
  );
}

export async function pruneWorktrees(
  cwd: string,
  {
    merged,
    olderThan,
    ...options
  }: RemovalOptions & {
    readonly merged: boolean;
    /** In days. */
    readonly olderThan?: number;
  },
  now = Date.now(),
): Promise<WorktreeResult> {
  const repository = repositoryAt(cwd);
  const context = removalContext(cwd, repository, options);
  const chosen = repository.worktrees.filter((worktree) => {
    if (worktree.main) return false;
    // Nothing can be read from it, but it isn't in use either, so it's named.
    if (!existsSync(worktree.path)) return true;
    if (merged && mergedStateOf(worktree, context) !== 'yes') return false;
    if (olderThan === undefined) return true;
    const active = lastActivity(worktree.path);
    return active !== undefined && now - active >= olderThan * DAY;
  });
  return await removeAll('prune', chosen, context, options);
}
