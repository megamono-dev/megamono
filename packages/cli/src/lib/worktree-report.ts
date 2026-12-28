import { formatBytes } from './git-worktrees.js';
import { withoutHome } from './run-tool.js';
import type { MergedState } from './worktree-state.js';

/** What one worktree's files are for. */
export type DiskKind =
  'source' | 'installs' | 'nx' | 'cargo' | 'apple' | 'other';

export interface WorktreeInfo {
  readonly path: string;
  readonly main: boolean;
  /** A repository without files of its own, which other worktrees belong to. */
  readonly bare: boolean;
  readonly branch: string | null;
  readonly merged: MergedState | null;
  readonly lastCommit: {
    readonly hash: string;
    readonly subject: string;
    readonly date: string;
  } | null;
  /** Changed and new files. Null when Git can't say. */
  readonly uncommitted: number | null;
  readonly unpushed: number | null;
  readonly daemon: { readonly pid: number; readonly running: boolean } | null;
  readonly disk: {
    readonly total: number;
    readonly byKind: Readonly<Record<DiskKind, number>>;
  } | null;
  readonly locked: string | null;
  /** Its folder is gone, but Git still lists it. */
  readonly gone: boolean;
}

export type RefusalCode =
  | 'main-checkout'
  | 'current-folder'
  | 'locked'
  | 'gone'
  | 'uncommitted-changes'
  | 'unpushed-commits'
  | 'git-operation'
  | 'contains-repository'
  | 'submodules'
  | 'branch-not-merged'
  | 'behind-a-link'
  | 'read-only-folder'
  | 'local-settings'
  | 'left-behind-commits'
  | 'unreadable';

export interface Refusal {
  readonly path: string;
  readonly branch: string | null;
  readonly reasons: readonly {
    readonly code: RefusalCode;
    readonly message: string;
  }[];
}

export interface PlannedPath {
  readonly path: string;
  readonly kind: 'worktree' | 'git' | 'socket' | 'empty-folder';
  readonly bytes: number;
}

export interface WorktreeRemoval {
  readonly path: string;
  readonly branch: string | null;
  /** The commit that's checked out, to bring the work back from. */
  readonly commit: string | null;
  readonly merged: MergedState;
  /** Everything that's deleted. A folder goes with all that's in it. */
  readonly paths: readonly PlannedPath[];
  /** The Nx daemon that's stopped first. */
  readonly daemon: number | null;
  /** The branch that's deleted, with the commit to bring it back from. */
  readonly deleteBranch: {
    readonly name: string;
    readonly commit: string;
  } | null;
  /**
   * Every ignored file and folder that's deleted, except what a tool is known
   * to make again and files that the main checkout has too.
   */
  readonly onlyHere: readonly string[];
  /**
   * Commits that no branch, tag, remote or stash has, and that nobody has to
   * keep. An amend or a rebase replaced them, they were made somewhere else, a
   * branch's history still has them, or their changes are in the base branch.
   * Each one also brings back those before it.
   */
  readonly replacedCommits: readonly string[];
}

export interface SetupReport {
  readonly path: string;
  readonly branch: string | null;
  readonly base: string | null;
  /** Null for a worktree that was there before. */
  readonly created: 'new-branch' | 'local-branch' | 'remote-branch' | null;
  readonly copied: readonly string[];
  readonly notCopied: readonly {
    readonly path: string;
    readonly why: string;
  }[];
  readonly install: {
    readonly command: string;
    readonly status: 'ran' | 'up-to-date' | 'failed';
  } | null;
  /** What `megamono cache status --json` prints. */
  readonly cache: unknown;
  readonly missingEnv: readonly {
    readonly contract: string;
    readonly file: string;
    readonly names: readonly string[];
  }[];
  readonly warnings: readonly string[];
  readonly next: readonly string[];
}

/** Matches schemas/worktree-report.schema.json. */
export interface WorktreeReport {
  readonly schemaVersion: 1;
  readonly type: 'megamono.worktree';
  readonly command: 'add' | 'setup' | 'list' | 'remove' | 'prune';
  /**
   * - `ok`: the list is complete, or the worktree is ready.
   * - `planned`: what would be removed. Nothing was.
   * - `applied`: everything in the plan was removed.
   * - `refused`: nothing was done, and `refused` or `error` says why.
   * - `failed`: something went wrong on the way, and `error` says what.
   */
  readonly status: 'ok' | 'planned' | 'applied' | 'refused' | 'failed';
  readonly worktrees: readonly WorktreeInfo[];
  readonly setup: SetupReport | null;
  readonly plan: readonly WorktreeRemoval[];
  readonly refused: readonly Refusal[];
  /** Paths that were deleted. */
  readonly removed: readonly string[];
  readonly warnings: readonly string[];
  readonly error?: {
    readonly code: 'invalid-options' | 'preflight' | 'failed';
    readonly message: string;
  };
}

export function worktreeReport(
  command: WorktreeReport['command'],
  status: WorktreeReport['status'],
  parts: Partial<WorktreeReport> = {},
): WorktreeReport {
  return {
    schemaVersion: 1,
    type: 'megamono.worktree',
    command,
    status,
    worktrees: [],
    setup: null,
    plan: [],
    refused: [],
    removed: [],
    warnings: [],
    ...parts,
  };
}

export function worktreeExitCode({ status, error }: WorktreeReport): number {
  if (error?.code === 'invalid-options') return 2;
  if (error?.code === 'preflight' || status === 'refused') return 3;
  return status === 'failed' ? 1 : 0;
}

const plural = (count: number, one: string, many = `${one}s`) =>
  `${count} ${count === 1 ? one : many}`;

/** Paths and commit messages can hold anything, so keep each on its line. */
const print = (lines: readonly string[]) =>
  lines
    // eslint-disable-next-line no-control-regex
    .map((line) => line.replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' '))
    .join('\n');

const MERGED: Readonly<Record<MergedState, string>> = {
  yes: 'merged',
  no: 'not merged',
  'no-commits': 'nothing committed yet',
  unknown: 'no base branch to compare with',
};

const KINDS: Readonly<Record<DiskKind, string>> = {
  source: 'source',
  installs: 'installs',
  nx: 'Nx workspace data',
  cargo: 'Cargo',
  apple: 'Apple',
  other: 'other build output',
};

function infoLines(info: WorktreeInfo): string[] {
  const { branch, main, merged, uncommitted, unpushed, daemon, disk } = info;
  const title = `  ${branch ?? '(no branch)'}${main ? '  (main checkout)' : ''}`;
  if (info.bare)
    return [`  (bare repository)`, `    ${withoutHome(info.path)}`];
  if (info.gone)
    return [
      title,
      `    ${withoutHome(info.path)}`,
      '    The folder is gone. To make Git forget it, run: git worktree prune',
    ];
  const state = [
    ...(main || merged === null ? [] : [MERGED[merged]]),
    uncommitted === null
      ? "changes couldn't be read"
      : uncommitted === 0
        ? 'no uncommitted changes'
        : plural(uncommitted, 'uncommitted file'),
    ...(unpushed ? [plural(unpushed, 'unpushed commit')] : []),
    ...(info.locked === null
      ? []
      : [`locked${info.locked ? `: ${info.locked}` : ''}`]),
    daemon?.running ? `Nx daemon running (${daemon.pid})` : 'no Nx daemon',
  ];
  const kinds = disk
    ? (Object.keys(KINDS) as DiskKind[])
        .filter((kind) => disk.byKind[kind] > 0)
        .map((kind) => `${KINDS[kind]} ${formatBytes(disk.byKind[kind])}`)
    : [];
  return [
    title,
    `    ${withoutHome(info.path)}`,
    ...(info.lastCommit
      ? [
          `    ${info.lastCommit.date.slice(0, 10)}  ${info.lastCommit.hash}  ${info.lastCommit.subject}`,
        ]
      : []),
    `    ${state.join(', ')}`,
    ...(disk ? [`    ${formatBytes(disk.total)}: ${kinds.join(', ')}`] : []),
  ];
}

const PATH_NOTES: Readonly<Record<PlannedPath['kind'], string>> = {
  worktree: '',
  git: "  Git's own files for it",
  socket: '  sockets of its Nx daemon',
  'empty-folder': '  empty after this',
};

function removalLines(removal: WorktreeRemoval): string[] {
  const {
    branch,
    commit,
    merged,
    paths,
    daemon,
    deleteBranch,
    onlyHere,
    replacedCommits,
  } = removal;
  return [
    `  ${branch ?? '(no branch)'}  ${MERGED[merged]}`,
    ...(daemon === null ? [] : [`    stop    its Nx daemon (${daemon})`]),
    ...paths.map(
      ({ path, kind, bytes }) =>
        `    delete  ${withoutHome(path)}${kind === 'empty-folder' ? '' : `  ${formatBytes(bytes)}`}${PATH_NOTES[kind]}`,
    ),
    deleteBranch
      ? `    delete  the branch ${deleteBranch.name}`
      : branch
        ? `    keep    the branch ${branch}`
        : '    keep    no branch, because none is checked out',
    ...(commit === null
      ? []
      : [
          `    commit  ${commit}${deleteBranch || !branch ? '. To get it back, run: git branch <name> <commit>' : ''}`,
        ]),
    ...(onlyHere.length > 0
      ? [
          `    Git ignores these, so they could be only here: ${onlyHere.join(', ')}`,
        ]
      : []),
    ...(replacedCommits.length > 0
      ? [
          `    No branch has these older commits any more: ${replacedCommits.join(', ')}`,
        ]
      : []),
    '',
  ];
}

function setupLines(setup: SetupReport, cacheText: string | undefined) {
  const { install } = setup;
  const row = (name: string, text: string) => `  ${name.padEnd(11)}${text}`;
  const INSTALL = {
    ran: 'installed with',
    'up-to-date': 'up to date, so this was skipped:',
    failed: 'failed:',
  } as const;
  return [
    row('worktree', withoutHome(setup.path)),
    row(
      'branch',
      `${setup.branch ?? 'none'}${setup.created === 'new-branch' ? ' (new)' : ''}`,
    ),
    row('base', setup.base ?? 'none found'),
    ...(setup.copied.length > 0
      ? [row('copied', setup.copied.join(', '))]
      : []),
    ...setup.notCopied.map(({ path, why }) =>
      row('not copied', `${path}: ${why}`),
    ),
    ...(install
      ? [row('packages', `${INSTALL[install.status]} ${install.command}`)]
      : []),
    ...setup.missingEnv.map(({ file, names, contract }) =>
      row('env', `add ${names.join(', ')} to ${file} (see ${contract})`),
    ),
    ...(cacheText ? ['', ...cacheText.split('\n')] : []),
  ];
}

export function renderWorktreeReport(
  report: WorktreeReport,
  {
    cacheText,
    applying = false,
  }: { readonly cacheText?: string; readonly applying?: boolean } = {},
): string {
  const { command, status, worktrees, setup, plan, refused, removed } = report;
  const lines = [`megamono worktree ${command}`, ''];
  if (command === 'list')
    lines.push(
      ...worktrees.flatMap((info) => [...infoLines(info), '']),
      worktrees.some(({ disk }) => disk)
        ? 'Sizes count files that pnpm shares between checkouts each time.'
        : '',
    );
  if (setup) lines.push(...setupLines(setup, cacheText));
  if (status === 'planned')
    lines.push(...plan.flatMap((removal) => removalLines(removal)));
  if (refused.length > 0)
    lines.push(
      '  Left alone',
      ...refused.flatMap(({ path, branch, reasons }) => [
        `    ${branch ?? withoutHome(path)}`,
        ...reasons.map(({ message }) => `      ${message}`),
      ]),
      '',
    );
  if (removed.length > 0)
    lines.push(...removed.map((path) => `  deleted  ${withoutHome(path)}`), '');
  const warnings = [...report.warnings, ...(setup?.warnings ?? [])];
  if (warnings.length > 0)
    lines.push('', ...warnings.map((warning) => `  Note: ${warning}`), '');
  if (report.error) lines.push('', ...report.error.message.split('\n'));
  else if (setup)
    lines.push('', 'To start:', ...setup.next.map((next) => `  ${next}`));
  else if (command === 'remove' || command === 'prune')
    lines.push(
      applying
        ? `Removing ${plural(plan.length, 'worktree')}...`
        : status === 'applied'
          ? `Removed ${plural(plan.length, 'worktree')}.`
          : plan.length > 0
            ? `Nothing has changed. To remove ${plan.length === 1 ? 'it' : 'them'}, run the same command with --yes.`
            : 'Nothing to remove.',
    );
  // One empty line at most between two parts.
  return print(
    lines.filter((line, index) => line !== '' || lines[index - 1] !== ''),
  ).trimEnd();
}
