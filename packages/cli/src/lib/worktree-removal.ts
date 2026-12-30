import { existsSync, readdirSync, rmdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import {
  diskUsage,
  isInside,
  listWorktrees,
  readGit,
  realPath,
  type GitWorktree,
} from './git-worktrees.js';
import { applyRemoval, planRemoval } from './safe-removal.js';
import { daemonLeftovers, readDaemon, stopDaemon } from './worktree-daemon.js';
import { folderProblems, onlyHere } from './worktree-disk.js';
import { changeGit } from './worktree-git.js';
import {
  worktreeHistory,
  type DeletedBranch,
  type WorktreeHistory,
} from './worktree-history.js';
import { lostLocalFiles } from './worktree-local-files.js';
import type {
  PlannedPath,
  Refusal,
  WorktreeRemoval,
} from './worktree-report.js';
import { SettingsError } from './worktree-settings.js';
import {
  gitOperation,
  mergedState,
  uncommittedFiles,
  unpushedCommits,
  worktreeGitDirectory,
  type BaseBranch,
  type MergedState,
} from './worktree-state.js';

export interface RemovalContext {
  readonly worktrees: readonly GitWorktree[];
  readonly base: BaseBranch | undefined;
  /** Where the workspace is in a checkout, or empty for its root. */
  readonly prefix: string;
  /** The folder that the command runs in. */
  readonly cwd: string;
  /** The folder for new worktrees. Empty folders in it are cleaned up. */
  readonly directory: string;
  /** `worktrees.copy`: local files that a worktree gets from the main checkout. */
  readonly copy: readonly string[];
  readonly deleteBranch: boolean;
  /** Every branch that goes with a worktree, in the whole command. */
  readonly deleted: readonly DeletedBranch[];
}

type Reason = Refusal['reasons'][number];

const files = (paths: readonly string[]) =>
  `${paths.slice(0, 5).join(', ')}${paths.length > 5 ? ` and ${paths.length - 5} more` : ''}`;

const isBaseBranch = (
  { branch }: GitWorktree,
  { base }: Pick<RemovalContext, 'base'>,
) => branch !== undefined && branch === base?.name;

/** Whether a worktree's work is done, which the base branch's never is. */
export function mergedStateOf(
  worktree: GitWorktree,
  context: Pick<RemovalContext, 'base'>,
): MergedState {
  if (!worktree.head) return 'unknown';
  const state = mergedState(worktree.path, worktree.head, context.base);
  return state === 'yes' && isBaseBranch(worktree, context)
    ? 'no-commits'
    : state;
}

/** The branches that --delete-branch deletes together with these worktrees. */
export const branchesToDelete = (
  worktrees: readonly {
    readonly worktree: GitWorktree;
    readonly merged: MergedState;
  }[],
): DeletedBranch[] =>
  worktrees.flatMap(({ worktree: { branch, head }, merged }) =>
    branch && head && merged === 'yes' ? [{ name: branch, commit: head }] : [],
  );

const historyOf = (
  worktree: GitWorktree,
  { base, deleted }: Pick<RemovalContext, 'base' | 'deleted'>,
) => worktreeHistory(worktree, base, deleted);

function historyReasons(history: WorktreeHistory | undefined): Reason[] {
  if (!history)
    return [
      {
        code: 'unreadable',
        message: "Git can't say which commits were made in it.",
      },
    ];
  const { leftBehind, leftOnBranch, refs } = history;
  const keep =
    'To keep one with those before it, run: git branch <name> <commit>. If they can go, use git worktree remove yourself.';
  return [
    ...(leftBehind.length > 0
      ? [
          {
            code: 'left-behind-commits' as const,
            message: `No branch, tag, remote or stash has these commits, so they could be lost: ${leftBehind.join(', ')}. ${keep}`,
          },
        ]
      : []),
    ...(leftOnBranch.length > 0
      ? [
          {
            code: 'left-behind-commits' as const,
            message: `Only the history of a branch that would be deleted has these commits: ${leftOnBranch.join(', ')}. Leave out --delete-branch to keep that branch and its history. Or keep one with those before it, with: git branch <name> <commit>.`,
          },
        ]
      : []),
    ...(refs.length > 0
      ? [
          {
            code: 'left-behind-commits' as const,
            message: `Only its own refs lead to these: ${refs.map(({ name, object }) => `${object} (${name})`).join(', ')}. ${keep}`,
          },
        ]
      : []),
  ];
}

/** Local settings that would be gone for good. The names, and never a value. */
function localSettingsReason(
  worktree: GitWorktree,
  context: RemovalContext,
): Reason | undefined {
  let lost;
  try {
    lost = lostLocalFiles(worktree, context.worktrees[0], context);
  } catch (error) {
    if (!(error instanceof SettingsError)) throw error;
    return { code: 'unreadable', message: error.message };
  }
  if (!lost)
    return {
      code: 'unreadable',
      message: "Git can't say which local settings are in it.",
    };
  return lost.length === 0
    ? undefined
    : {
        code: 'local-settings',
        message: `It has local settings that would be lost: ${lost.map(({ path, why }) => `${path} (${why})`).join(', ')}. Copy what you need to the main checkout, or keep it somewhere else and delete it here. Then run the command again.`,
      };
}

/** Every reason to leave a worktree alone. */
export function removalReasons(
  worktree: GitWorktree,
  merged: MergedState,
  context: RemovalContext,
): Reason[] {
  const { path, head, branch, locked } = worktree;
  if (worktree.main)
    return [
      {
        code: 'main-checkout',
        message: "It's the main checkout, which is never removed.",
      },
    ];
  if (!existsSync(path))
    return [
      {
        code: 'gone',
        message:
          'Its folder is gone. To make Git forget it, run: git worktree prune',
      },
    ];
  const reasons: Reason[] = [];
  if (
    isInside(path, context.cwd) ||
    isInside(path, fileURLToPath(import.meta.url))
  )
    reasons.push({
      code: 'current-folder',
      message:
        "This command is running in it. Run it from another checkout, with that one's megamono.",
    });
  if (locked !== undefined)
    reasons.push({
      code: 'locked',
      message: `It's locked${locked ? ` (${locked})` : ''}. To unlock it, run: git worktree unlock ${path}`,
    });
  const link = planRemoval(dirname(path), path);
  if (typeof link === 'string')
    reasons.push({ code: 'behind-a-link', message: `Its folder: ${link}.` });
  // This looks in every folder, so it goes before what can change meanwhile.
  const { repositories, unreadable, readOnly } = folderProblems(path);
  const git = worktreeGitDirectory(path);
  const changed = uncommittedFiles(path);
  const ignored = onlyHere(path, undefined);
  // The folder has to be this worktree, and not one that something put there.
  if (
    git === undefined ||
    changed === undefined ||
    ignored === undefined ||
    !listWorktrees(path)?.some(
      (other) => realPath(other.path) === realPath(path),
    ) ||
    realPath(
      readGit(path, ['rev-parse', '--show-toplevel'])?.replace(/\n$/, '') ?? '',
    ) !== realPath(path)
  ) {
    reasons.push({
      code: 'unreadable',
      message: "Git can't read it, so nothing says whether it holds work.",
    });
    return reasons;
  }
  if (changed.length > 0)
    reasons.push({
      code: 'uncommitted-changes',
      message: `It has uncommitted changes: ${files(changed)}. Commit them or undo them first.`,
    });
  const settings = localSettingsReason(worktree, context);
  if (settings) reasons.push(settings);
  const operation = gitOperation(git);
  if (operation)
    reasons.push({
      code: 'git-operation',
      message: `A ${operation} isn't finished in it.`,
    });
  if (merged !== 'yes') {
    const unpushed = head
      ? unpushedCommits(path, head, context.base)
      : undefined;
    if (unpushed === undefined)
      reasons.push({
        code: 'unreadable',
        message: "Git can't say whether its commits are on a remote.",
      });
    else if (unpushed > 0)
      reasons.push({
        code: 'unpushed-commits',
        message: `It has ${unpushed} ${unpushed === 1 ? "commit that isn't" : "commits that aren't"} on a remote or in ${context.base?.name ?? 'another branch'}. Push ${branch ?? 'them to a branch'} first.`,
      });
  }
  reasons.push(...historyReasons(historyOf(worktree, context)));
  if (existsSync(join(git, 'modules')))
    reasons.push({
      code: 'submodules',
      message:
        "It has submodules, and Git doesn't remove such a worktree safely. Check them, then use git worktree remove yourself.",
    });
  if (unreadable.length > 0)
    reasons.push({
      code: 'unreadable',
      message: `These folders can't be read, so nothing says whether they hold work: ${files(unreadable)}.`,
    });
  if (readOnly.length > 0)
    reasons.push({
      code: 'read-only-folder',
      message: `These folders are read-only, so deleting would stop halfway: ${files(readOnly)}. If they can go, make them writable with chmod -R u+w.`,
    });
  const inside = [
    ...context.worktrees
      .filter((other) => other.path !== path && isInside(path, other.path))
      .map((other) => other.path),
    ...repositories,
  ];
  if (inside.length > 0)
    reasons.push({
      code: 'contains-repository',
      message: `It has another checkout or repository in it: ${files(inside)}. Move or remove that first.`,
    });
  if (context.deleteBranch && branch && merged !== 'yes')
    reasons.push({
      code: 'branch-not-merged',
      message: isBaseBranch(worktree, context)
        ? `${branch} is the base branch, so it isn't deleted. Leave out --delete-branch.`
        : `${branch} isn't merged, so it isn't deleted. Leave out --delete-branch to keep it.`,
    });
  return reasons;
}

/** Folders between a worktree and the worktrees folder that end up empty. */
function emptyFolders(
  removed: readonly string[],
  directory: string,
): PlannedPath[] {
  const gone = new Set(removed.map(realPath));
  const top = realPath(directory);
  const found: PlannedPath[] = [];
  for (const path of removed)
    for (
      let folder = dirname(realPath(path));
      folder !== top && isInside(top, folder) && !gone.has(folder);
      folder = dirname(folder)
    ) {
      if (!readdirSync(folder).every((name) => gone.has(join(folder, name))))
        break;
      gone.add(folder);
      found.push({ path: folder, kind: 'empty-folder', bytes: 0 });
    }
  return found;
}

/** What removing these worktrees deletes. Each has to have no reasons against. */
export function planRemovals(
  worktrees: readonly {
    readonly worktree: GitWorktree;
    readonly merged: MergedState;
  }[],
  context: RemovalContext,
): WorktreeRemoval[] {
  const { deleteBranch, directory, prefix, worktrees: all } = context;
  const main = all[0];
  const plans = worktrees.map(({ worktree, merged }): WorktreeRemoval => {
    const { path, branch, head } = worktree;
    const root = join(path, prefix);
    const git = worktreeGitDirectory(path);
    const daemon = readDaemon(root);
    return {
      path,
      branch: branch ?? null,
      commit: head ?? null,
      merged,
      paths: [
        { path, kind: 'worktree', bytes: diskUsage(path).bytes },
        ...(git
          ? [{ path: git, kind: 'git' as const, bytes: diskUsage(git).bytes }]
          : []),
        ...daemonLeftovers(root).map((leftover) => ({
          path: leftover.path,
          kind: 'socket' as const,
          bytes: diskUsage(leftover.path).bytes,
        })),
      ],
      daemon: daemon?.running ? daemon.pid : null,
      deleteBranch:
        deleteBranch && branch && head && merged === 'yes'
          ? { name: branch, commit: head }
          : null,
      onlyHere: onlyHere(path, main.bare ? undefined : main.path) ?? [],
      replacedCommits: [...(historyOf(worktree, context)?.replaced ?? [])],
    };
  });
  // Several worktrees can leave one folder empty together, so the last has it.
  const empty = emptyFolders(
    plans.map(({ path }) => path),
    directory,
  );
  return plans.map((plan, index) =>
    index === plans.length - 1
      ? { ...plan, paths: [...plan.paths, ...empty] }
      : plan,
  );
}

export interface RemovalResult {
  readonly removed: string[];
  readonly problems: string[];
}

/**
 * Why a worktree in the plan can't go after all, or undefined when it still can.
 * Every check is in here, because it runs before the daemon stops, and again
 * right before the worktree is deleted.
 */
function whyNot(
  removal: WorktreeRemoval,
  context: RemovalContext,
): string | undefined {
  const { path } = removal;
  const [main] = context.worktrees;
  const asPlanned = (): GitWorktree | undefined => {
    const now = listWorktrees(main.path)?.find((other) => other.path === path);
    return now &&
      (now.head ?? null) === removal.commit &&
      (now.branch ?? null) === removal.branch
      ? now
      : undefined;
  };
  const changed = 'It changed after the plan was made';
  const now = asPlanned();
  if (!now) return `${changed}.`;
  const merged = mergedStateOf(now, context);
  const reasons = removalReasons(now, merged, context);
  if (reasons.length > 0)
    return reasons.map(({ message }) => message).join(' ');
  const daemon = readDaemon(join(path, context.prefix));
  if (daemon?.running && daemon.pid !== removal.daemon)
    return 'An Nx daemon has started in it.';
  // Something new could be only here, and nobody has seen it in the plan.
  const replaced = historyOf(now, context)?.replaced;
  const ignored = onlyHere(path, main.bare ? undefined : main.path);
  if (!replaced || !ignored) return `${changed}.`;
  const added = [
    ...ignored.filter((file) => !removal.onlyHere.includes(file)),
    ...replaced.filter((commit) => !removal.replacedCommits.includes(commit)),
  ];
  if (added.length > 0) return `${changed}: ${files(added)} is new.`;
  // The checks take a while themselves, and Git looks at files, not at commits.
  return asPlanned() ? undefined : `${changed}.`;
}

/** Carry out a plan. Whatever has changed since then is left alone. */
export async function applyRemovals(
  plan: readonly WorktreeRemoval[],
  context: RemovalContext,
): Promise<RemovalResult> {
  const removed: string[] = [];
  const problems: string[] = [];
  const [main] = context.worktrees;
  for (const removal of plan) {
    const { path, branch, deleteBranch } = removal;
    const name = branch ?? path;
    const git = removal.paths.find(({ kind }) => kind === 'git')?.path;
    const left = () => [path, git].filter((each) => each && existsSync(each));
    /** Another command can be removing it too, and need a moment to finish. */
    const isGone = async (isGoing = left().length === 1): Promise<boolean> => {
      for (
        let waited = 0;
        isGoing && waited < 2000 && left().length > 0;
        waited += 100
      )
        await wait(100);
      return left().length === 0;
    };
    const gone = `${name} is gone already. Something else removed it.`;
    const early = whyNot(removal, context);
    if (early) {
      problems.push(
        (await isGone()) ? gone : `${name} was left alone. ${early}`,
      );
      continue;
    }
    const root = join(path, context.prefix);
    const planned = new Set(removal.paths.map((entry) => entry.path));
    // Their names come from the daemon's file, which is gone once it stops.
    const sockets = daemonLeftovers(root).filter((leftover) =>
      planned.has(leftover.path),
    );
    if (!(await stopDaemon(root, removal.daemon))) {
      problems.push(
        `${name} was left alone, because an Nx daemon is still running in it.`,
      );
      continue;
    }
    // Stopping a daemon takes a while, and people and agents go on working.
    const late = whyNot(removal, context);
    if (late) {
      problems.push(
        (await isGone()) ? gone : `${name} was left alone. ${late}`,
      );
      continue;
    }
    // Without --force, so Git makes its own checks too.
    const { ok, message } = changeGit(main.path, ['worktree', 'remove', path]);
    if (!ok) {
      // Git can also stop because files disappear while it looks at them.
      if (await isGone(true)) {
        problems.push(gone);
        continue;
      }
      // Git deletes its own files last, and also when the folder didn't work.
      if (git === undefined || existsSync(git))
        problems.push(`${name} wasn't removed. ${message}`);
      else {
        removed.push(git);
        problems.push(
          `${name} is only partly removed. Git has forgotten the worktree, and deleted files until it had to stop. ${existsSync(path) ? `Still in ${path}: ${files(readdirSync(path))}. ` : ''}${removal.commit ? `Its commit was ${removal.commit}. ` : ''}${message}`,
        );
      }
      continue;
    }
    for (const { path: deleted, kind } of removal.paths)
      if (kind === 'worktree' || kind === 'git') {
        if (existsSync(deleted)) problems.push(`${deleted} is still there.`);
        else removed.push(deleted);
      }
    for (const socket of sockets) {
      // The daemon deletes its own when it stops in time.
      const problem = existsSync(socket.path)
        ? applyRemoval(socket)
        : undefined;
      if (problem) problems.push(`${socket.path} is still there: ${problem}.`);
      else removed.push(socket.path);
    }
    if (deleteBranch) {
      const ref = `refs/heads/${deleteBranch.name}`;
      const commit = readGit(main.path, ['rev-parse', '--verify', ref])?.trim();
      const result =
        commit === deleteBranch.commit
          ? changeGit(main.path, ['branch', '-D', '--', deleteBranch.name])
          : { ok: false, message: 'It has changed.' };
      if (!result.ok)
        problems.push(
          `The branch ${deleteBranch.name} wasn't deleted. ${result.message}`,
        );
    }
  }
  for (const { path, kind } of plan.flatMap(({ paths }) => paths))
    if (kind === 'empty-folder')
      try {
        // This only deletes an empty folder.
        rmdirSync(path);
        removed.push(path);
      } catch {
        // Something is in it after all, or a worktree in it was left alone.
      }
  return { removed, problems };
}
