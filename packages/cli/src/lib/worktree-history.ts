import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { readGit, type GitWorktree } from './git-worktrees.js';
import { mergedState, type BaseBranch } from './worktree-state.js';

/**
 * Commits that no branch, tag, remote or stash has, and neither does the commit
 * that's checked out. Each list has the last ones, because keeping one also
 * keeps the commits before it.
 */
export interface WorktreeHistory {
  /** Work that someone moved away from, and that would be gone for good. */
  readonly leftBehind: readonly string[];
  /** The same, but it's safe when the command doesn't delete branches. */
  readonly leftOnBranch: readonly string[];
  /** Ones that nobody has to keep, for the plan to name. */
  readonly replaced: readonly string[];
  /** The worktree's own refs, with what only they have. */
  readonly refs: readonly { readonly name: string; readonly object: string }[];
}

/** A branch that the command deletes, at the commit that the plan names. */
export interface DeletedBranch {
  readonly name: string;
  readonly commit: string;
}

/** One line of a reflog: where a ref was, where it went, and why. */
interface Move {
  readonly before: string;
  readonly after: string;
  readonly action: string;
}

interface Reflog {
  readonly moves: readonly Move[];
  /** Nothing is missing from it, from the first line to the last. */
  readonly complete: boolean;
}

const NOWHERE = /^0+$/;

const refOf = ({ name }: DeletedBranch) => `refs/heads/${name}`;

/** `rebase (start): …`, and also `pull --rebase origin main (start): …`. */
const rebaseStep = ({ action }: Move) =>
  /^(?:rebase|pull)\b.*? \(([a-z]+)\): /.exec(action)?.[1];

/** Steps that make a copy of a commit, and nothing that wasn't there. */
const COPIES = /^(?:pick|reword|edit|squash|fixup)$/;

/** Steps that put another version in the place. A branch only has the last one. */
const REPLACES = /^(?:reword|edit|squash|fixup|continue|finish)$/;

/** What goes to a commit that was there already. All else could make one. */
const ARRIVES =
  /^(?:(?:checkout|reset|clone|branch|Branch): |(?:pull|merge|fetch)\b.*: (?:[Ff]ast-forward|forced-update|storing head)$|rebase: fast-forward$)/;

const lines = (output: string | undefined) =>
  output?.split('\n').filter(Boolean);

/** Every place a ref has been, or undefined when that can't be read. */
function readReflog(folder: string, ref: string): Reflog | undefined {
  const file = readGit(folder, ['rev-parse', '--git-path', `logs/${ref}`]);
  if (file === undefined) return undefined;
  let entries: Move[];
  let complete = true;
  try {
    entries = readFileSync(resolve(folder, file.replace(/\n$/, '')), 'utf8')
      .split('\n')
      .flatMap((line) => {
        const [, before, after, action = ''] =
          /^([\da-f]{40,64}) ([\da-f]{40,64}) [^\t]*(?:\t(.*))?$/.exec(line) ??
          [];
        return before && after ? [{ before, after, action }] : [];
      });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return undefined;
    // Git's other format has no such file. What Git prints leaves out where the
    // ref came from, so there the reasons don't count.
    const places = lines(
      readGit(folder, ['reflog', 'show', '--format=%H', ref]),
    )?.reverse();
    if (!places) return undefined;
    complete = false;
    entries = places.map((after, index) => ({
      before: places[index - 1] ?? after,
      after,
      action: '',
    }));
  }
  if (!NOWHERE.test(entries[0]?.before ?? '')) complete = false;
  const now = readGit(folder, ['rev-parse', '--verify', ref])?.trim();
  if (now) entries.push({ before: now, after: now, action: '' });
  // Git deletes old lines, and then the reason for that step isn't known.
  const moves = entries.flatMap((entry, index) => {
    const last = entries[index - 1]?.after;
    if (last === undefined || last === entry.before) return [entry];
    complete = false;
    return [{ before: last, after: entry.before, action: '' }, entry];
  });
  return { moves, complete };
}

/** The commits that only these have, each with the ones before it. */
function commitsOnlyIn(
  folder: string,
  places: readonly string[],
  deleted: readonly DeletedBranch[],
): Map<string, readonly string[]> | undefined {
  const stashes = lines(readGit(folder, ['stash', 'list', '--format=%H']));
  if (!stashes) return undefined;
  const elsewhere = [
    ...['--not', '--branches', '--tags', '--remotes'],
    ...(readGit(folder, ['rev-parse', '--verify', 'HEAD']) ? ['HEAD'] : []),
    ...stashes,
    // The plan names these, so they can be brought back.
    ...deleted.map(({ commit }) => commit),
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
function originsOf(
  folder: string,
  commits: readonly string[],
): ReadonlyMap<string, string> {
  const found = new Map<string, string>();
  // One command for many commits, because a rebase can have hundreds.
  for (let index = 0; index < commits.length; index += 1000)
    for (const line of lines(
      readGit(folder, [
        ...['log', '--no-walk=unsorted', '--ignore-missing'],
        '--format=%H%x00%an%x00%ae%x00%at%x00%s',
        ...commits.slice(index, index + 1000),
        '--',
      ]),
    ) ?? [])
      found.set(line.slice(0, line.indexOf('\0')), line);
  return new Map(
    [...found].map(([commit, line]) => [commit, line.slice(commit.length)]),
  );
}

/** How a ref got away from a commit for the last time. */
type Departure = 'replaced' | 'made-elsewhere' | 'left-behind';

function departuresFrom(
  folder: string,
  { moves, complete }: Reflog,
  /** A commit and those before it, as far as nothing else has them. */
  upTo: (place: string) => ReadonlySet<string>,
): Map<string, Departure> {
  const departures = new Map<string, number>();
  moves.forEach(({ before, after }, index) => {
    const still = upTo(after);
    for (const commit of upTo(before))
      if (!still.has(commit)) departures.set(commit, index);
  });

  /** Whether the rebase that starts here replaced what it started from. */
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
    const originals = [...departures].flatMap(([commit, at]) =>
      at === start ? commit : [],
    );
    const origins = originsOf(folder, [...new Set([...copies, ...originals])]);
    const made = new Map<string | undefined, number>();
    for (const copy of new Set(copies)) {
      const origin = origins.get(copy);
      made.set(origin, (made.get(origin) ?? 0) + 1);
    }
    return originals.every((commit) => {
      const origin = origins.get(commit);
      const count = made.get(origin) ?? 0;
      made.set(origin, count - 1);
      return origin !== undefined && count > 0;
    });
  };
  const replacedBy = new Map<number, boolean>();
  const copies = new Set(
    moves.flatMap((move) =>
      COPIES.test(rebaseStep(move) ?? '') ? move.after : [],
    ),
  );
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
    if (step === 'abort') return copies.has(commit);
    return REPLACES.test(step);
  };

  const made = new Set(
    moves.flatMap((move) => {
      const { before, after, action } = move;
      return ARRIVES.test(action) ||
        rebaseStep(move) === 'start' ||
        before === after ||
        // The first line of a new worktree has no reason.
        (action === '' && NOWHERE.test(before))
        ? []
        : after;
    }),
  );
  return new Map(
    [...departures].map(([commit, at]) => [
      commit,
      isReplaced(commit, at)
        ? 'replaced'
        : complete && !made.has(commit)
          ? 'made-elsewhere'
          : 'left-behind',
    ]),
  );
}

export function worktreeHistory(
  { path: folder, branch }: Pick<GitWorktree, 'path' | 'branch'>,
  base: BaseBranch | undefined,
  /** Every branch that the command deletes, also those of other worktrees. */
  deleted: readonly DeletedBranch[] = [],
): WorktreeHistory | undefined {
  // The history of its own branch goes with it. Another worktree's branch is
  // looked at together with that one.
  const goes = ({ name }: DeletedBranch) => name === branch;
  const reflogs = ['HEAD', ...deleted.filter(goes).map(refOf)].map((ref) =>
    readReflog(folder, ref),
  );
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
  if (!reflogs.every((reflog) => reflog !== undefined) || !refs)
    return undefined;
  const places = new Set([
    ...reflogs.flatMap(({ moves }) =>
      moves.flatMap(({ before, after }) => [before, after]),
    ),
    ...refs.filter(({ type }) => type === 'commit').map(({ object }) => object),
  ]);
  const only = commitsOnlyIn(
    folder,
    [...places].filter((place) => !NOWHERE.test(place)),
    deleted,
  );
  if (!only) return undefined;
  const ownRefs = refs
    // Anything but a commit can't be compared with what the branches have.
    .filter(({ object, type }) => type !== 'commit' || only.has(object))
    .map(({ name, object }) => ({ name, object }));
  if (only.size === 0)
    return { leftBehind: [], leftOnBranch: [], replaced: [], refs: ownRefs };

  /** These commits and those before them, as far as nothing else has them. */
  const allUpTo = (commits: readonly string[]): ReadonlySet<string> => {
    const found = new Set<string>();
    const next = [...commits];
    for (let commit = next.pop(); commit; commit = next.pop())
      if (!found.has(commit) && only.has(commit)) {
        found.add(commit);
        next.push(...(only.get(commit) ?? []));
      }
    return found;
  };
  const known = new Map<string, ReadonlySet<string>>();
  const upTo = (place: string): ReadonlySet<string> => {
    const found = known.get(place) ?? allUpTo([place]);
    known.set(place, found);
    return found;
  };
  /** The last ones of these. */
  const lastOf = (commits: readonly string[]): string[] => {
    const before = allUpTo(commits.flatMap((commit) => only.get(commit) ?? []));
    return commits.filter((commit) => !before.has(commit));
  };
  /** What the histories of all branches have, except for these. */
  const inBranches = (except: readonly DeletedBranch[]) =>
    allUpTo(
      lines(
        readGit(folder, [
          ...['reflog', 'show', '--format=%H'],
          ...except.flatMap(({ name }) => [`--exclude=${name}`]),
          '--branches',
        ]),
      ) ?? [],
    );

  const departures = reflogs.map((reflog) =>
    departuresFrom(folder, reflog, upTo),
  );
  const gone = [...new Set(departures.flatMap((each) => [...each.keys()]))];
  // A branch has its own history, which stays when the worktree goes.
  const kept = inBranches(deleted);
  const left = lastOf(
    gone.filter(
      (commit) =>
        !kept.has(commit) &&
        departures.some((each) => each.get(commit) === 'left-behind'),
    ),
  ).filter((commit) => mergedState(folder, commit, base) !== 'yes');
  const onBranch = deleted.length > 0 ? inBranches([]) : kept;
  const named = allUpTo(left);
  return {
    leftBehind: left.filter((commit) => !onBranch.has(commit)),
    leftOnBranch: left.filter((commit) => onBranch.has(commit)),
    replaced: lastOf(gone.filter((commit) => !named.has(commit))),
    refs: ownRefs,
  };
}
