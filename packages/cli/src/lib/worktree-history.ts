import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { readGit } from './git-worktrees.js';
import {
  mergedState,
  worktreeGitDirectory,
  type BaseBranch,
} from './worktree-state.js';

/**
 * Commits that only the worktree's own history has: no branch, tag, remote or
 * stash does, and neither does the commit that's checked out. Each list has the
 * last ones, because keeping one also keeps the commits before it.
 */
export interface WorktreeHistory {
  /** Work that someone moved away from, and that would be gone for good. */
  readonly leftBehind: readonly string[];
  /** Ones that an amend or a rebase replaced, or that are safe otherwise. */
  readonly replaced: readonly string[];
  /** The worktree's own refs, with what only they have. */
  readonly refs: readonly { readonly name: string; readonly object: string }[];
}

/** One line of the reflog: where HEAD was, where it went, and why. */
interface Move {
  readonly before: string;
  readonly after: string;
  readonly action: string;
}

/** `rebase (start): …`, and also `pull --rebase origin main (start): …`. */
const rebaseStep = ({ action }: Move) =>
  /^(?:rebase|pull)\b.*? \(([a-z]+)\): /.exec(action)?.[1];

/** Steps that make a copy of a commit, and nothing that wasn't there. */
const COPIES = /^(?:pick|reword|edit|squash|fixup)$/;

/** Steps that put another version in the place of the last commit. */
const AMENDS = /^(?:reword|edit|squash|fixup|continue)$/;

const lines = (output: string | undefined) =>
  output?.split('\n').filter(Boolean);

/** Every place HEAD has been, or undefined when that can't be read. */
function headMoves(folder: string, git: string): Move[] | undefined {
  let entries: Move[];
  try {
    entries = readFileSync(join(git, 'logs', 'HEAD'), 'utf8')
      .split('\n')
      .flatMap((line) => {
        const [, before, after, action = ''] =
          /^([\da-f]{40,64}) ([\da-f]{40,64}) [^\t]*(?:\t(.*))?$/.exec(line) ??
          [];
        return before && after ? [{ before, after, action }] : [];
      });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return undefined;
    // Git's other format has no such file. What Git prints leaves out where
    // HEAD came from, so there the reasons don't count.
    const places = lines(
      readGit(folder, ['reflog', 'show', '--format=%H', 'HEAD']),
    )?.reverse();
    if (!places) return undefined;
    entries = places.map((after, index) => ({
      before: places[index - 1] ?? after,
      after,
      action: '',
    }));
  }
  const head = readGit(folder, ['rev-parse', '--verify', 'HEAD'])?.trim();
  if (head) entries.push({ before: head, after: head, action: '' });
  // Git deletes old lines, and then the reason for that step isn't known.
  return entries.flatMap((entry, index) => {
    const last = entries[index - 1]?.after;
    return last === undefined || last === entry.before
      ? [entry]
      : [{ before: last, after: entry.before, action: '' }, entry];
  });
}

/** The commits that only these have, each with the ones before it. */
function commitsOnlyIn(
  folder: string,
  places: readonly string[],
): Map<string, readonly string[]> | undefined {
  const stashes = lines(readGit(folder, ['stash', 'list', '--format=%H']));
  if (!stashes) return undefined;
  const elsewhere = [
    ...['--not', '--branches', '--tags', '--remotes'],
    ...(readGit(folder, ['rev-parse', '--verify', 'HEAD']) ? ['HEAD'] : []),
    ...stashes,
  ];
  const found = new Map<string, readonly string[]>();
  // A command can only be so long.
  for (let index = 0; index < places.length; index += 1000) {
    const commits = lines(
      readGit(folder, [
        ...['rev-list', '--topo-order', '--parents', '--ignore-missing'],
        ...places.slice(index, index + 1000),
        ...elsewhere,
      ]),
    );
    if (!commits) return undefined;
    for (const line of commits) {
      const [commit, ...parents] = line.split(' ');
      found.set(commit, parents);
    }
  }
  return found;
}

/** What says that two commits are versions of one: who made it, when, and why. */
function originOf(folder: string, commits: readonly string[]): string[] {
  return commits.flatMap(
    (commit) =>
      readGit(folder, [
        ...['log', '-1', '--format=%an%x00%ae%x00%at%x00%s'],
        ...[commit, '--'],
      ]) ?? [],
  );
}

export function worktreeHistory(
  folder: string,
  base: BaseBranch | undefined,
  /** A branch that goes too, with its own history. */
  deletedBranch?: string,
): WorktreeHistory | undefined {
  const git = worktreeGitDirectory(folder);
  const moves = git === undefined ? undefined : headMoves(folder, git);
  // Git keeps these for each worktree, and lists only this one's.
  const refs = lines(
    readGit(folder, [
      'for-each-ref',
      '--format=%(objectname) %(objecttype) %(refname)',
      ...['refs/worktree', 'refs/bisect', 'refs/rewritten'],
    ]),
  )?.map((line) => {
    const [object, type, ...name] = line.split(' ');
    return { object, type, name: name.join(' ') };
  });
  if (!moves || !refs) return undefined;
  const places = new Set([
    ...moves.flatMap(({ before, after }) => [before, after]),
    ...refs.filter(({ type }) => type === 'commit').map(({ object }) => object),
  ]);
  const only = commitsOnlyIn(
    folder,
    [...places].filter((place) => !/^0+$/.test(place)),
  );
  if (!only) return undefined;
  const ownRefs = refs
    // Anything but a commit can't be compared with what the branches have.
    .filter(({ object, type }) => type !== 'commit' || only.has(object))
    .map(({ name, object }) => ({ name, object }));
  if (only.size === 0) return { leftBehind: [], replaced: [], refs: ownRefs };

  const known = new Map<string, ReadonlySet<string>>();
  /** A commit and those before it, as far as nothing else has them. */
  const upTo = (place: string): ReadonlySet<string> => {
    const earlier = known.get(place);
    if (earlier) return earlier;
    const found = new Set<string>();
    const next = [place];
    for (let commit = next.pop(); commit; commit = next.pop())
      if (!found.has(commit) && only.has(commit)) {
        found.add(commit);
        next.push(...(only.get(commit) ?? []));
      }
    known.set(place, found);
    return found;
  };
  /** The last ones of these. */
  const lastOf = (commits: ReadonlySet<string>): string[] => {
    const before = new Set(
      [...commits].flatMap((commit) =>
        (only.get(commit) ?? []).flatMap((parent) => [...upTo(parent)]),
      ),
    );
    return [...commits].filter((commit) => !before.has(commit));
  };

  // How HEAD got away from each of them for the last time.
  const departures = new Map<string, number>();
  moves.forEach(({ before, after }, index) => {
    const still = upTo(after);
    for (const commit of upTo(before))
      if (!still.has(commit)) departures.set(commit, index);
  });

  /** Whether the rebase that starts here replaced what it started from. */
  const replacedBy = new Map<number, boolean>();
  const isFinished = (start: number): boolean => {
    const copies: string[] = [];
    for (const move of moves.slice(start + 1)) {
      const step = rebaseStep(move);
      if (step === 'finish') return true;
      // Another rebase, so this one's last line is missing.
      if (step === 'start') break;
      if (step !== undefined) copies.push(move.after);
    }
    // Without a branch, Git writes no last line. It could have stopped halfway,
    // so there has to be a copy of each.
    const made = originOf(folder, copies);
    return originOf(
      folder,
      [...departures].flatMap(([commit, at]) => (at === start ? commit : [])),
    ).every((origin) => {
      const index = made.indexOf(origin);
      if (index >= 0) made.splice(index, 1);
      return index >= 0;
    });
  };
  const isReplaced = (commit: string, at: number): boolean => {
    const move = moves[at];
    if (/^commit \(amend\): /.test(move.action)) return true;
    const step = rebaseStep(move) ?? '';
    if (step === 'start') {
      const answer = replacedBy.get(at) ?? isFinished(at);
      replacedBy.set(at, answer);
      return answer;
    }
    // Back to the commits it started from. What the rebase made are copies, and
    // what someone committed on the way isn't.
    if (step === 'abort')
      return moves.some(
        (other) =>
          other.after === commit && COPIES.test(rebaseStep(other) ?? ''),
      );
    return AMENDS.test(step);
  };

  // A branch has its own history, which stays when the worktree goes.
  const inBranchHistory = new Set(
    lines(
      readGit(folder, [
        ...['reflog', 'show', '--format=%H'],
        ...(deletedBranch ? [`--exclude=${deletedBranch}`] : []),
        '--branches',
      ]),
    )?.flatMap((place) => [...upTo(place)]),
  );
  const unclear = new Set(
    [...departures]
      .filter(
        ([commit, at]) =>
          !inBranchHistory.has(commit) && !isReplaced(commit, at),
      )
      .map(([commit]) => commit),
  );
  const leftBehind = lastOf(unclear).filter(
    (commit) => mergedState(folder, commit, base) !== 'yes',
  );
  const kept = new Set(leftBehind.flatMap((commit) => [...upTo(commit)]));
  return {
    leftBehind,
    replaced: lastOf(
      new Set([...departures.keys()].filter((commit) => !kept.has(commit))),
    ),
    refs: ownRefs,
  };
}
