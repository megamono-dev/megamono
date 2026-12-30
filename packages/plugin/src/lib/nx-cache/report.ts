import { formatBytes } from '../git-worktrees.js';
import { withoutHome } from '../run-tool.js';
import {
  usesMainWorktree,
  type CacheFinding,
  type CacheLocation,
} from './location';

export type PruneKind = 'stale-outputs' | 'fallbacks' | 'orphans';

/** A result whose files are gone, though a database still lists it. */
export interface MissingEntry {
  readonly hash: string;
  /** Every Nx that lists it sees that, and runs the task again. */
  readonly runsAgain: boolean;
  readonly project?: string;
  readonly target?: string;
}

/** A folder with a result that no database lists. */
export interface UnlistedFolder {
  readonly path: string;
  readonly bytes: number;
}

export interface CacheCheck {
  /** False when one of the databases couldn't be read, and `reason` says why. */
  readonly checked: boolean;
  readonly reason?: string;
  /** Two versions of Nx can each have one, for the same results. */
  readonly databases: readonly string[];
  readonly entries: number;
  readonly missing: readonly MissingEntry[];
  readonly unlisted: readonly UnlistedFolder[];
}

export interface CacheSize {
  /** Null when only the database would know, and it couldn't be read. */
  readonly entries: number | null;
  readonly bytes: number;
  /** As it's written in nx.json or NX_MAX_CACHE_SIZE. */
  readonly maxCacheSize: string | null;
  readonly maxCacheSizeFrom: 'nx.json' | 'NX_MAX_CACHE_SIZE' | null;
}

export interface PlannedDeletion {
  readonly kind: PruneKind;
  readonly path: string;
  readonly bytes: number;
  readonly why: string;
}

export interface KeptFolder {
  readonly kind: PruneKind;
  readonly path: string;
  readonly why: string;
}

/** Matches schemas/cache-report.schema.json. */
export interface CacheReport {
  readonly schemaVersion: 1;
  readonly type: 'megamono.cache';
  readonly command: 'status' | 'verify' | 'prune';
  /**
   * - `ok`: the cache is shared, or no task can pass without its files.
   * - `problems`: it isn't, or one can.
   * - `planned`: what prune would delete. Nothing was.
   * - `applied`: prune deleted what's in `deleted`.
   * - `failed`: `error` says why.
   */
  readonly status: 'ok' | 'problems' | 'planned' | 'applied' | 'failed';
  readonly location: Omit<CacheLocation, 'findings'> | null;
  readonly size: CacheSize | null;
  readonly findings: readonly CacheFinding[];
  readonly check: CacheCheck | null;
  readonly plan: readonly PlannedDeletion[];
  readonly kept: readonly KeptFolder[];
  readonly deleted: readonly string[];
  readonly error?: {
    readonly code: 'preflight' | 'delete-failed' | 'failed';
    readonly message: string;
  };
}

export function cacheReport(
  command: CacheReport['command'],
  status: CacheReport['status'],
  parts: Partial<CacheReport> = {},
): CacheReport {
  return {
    schemaVersion: 1,
    type: 'megamono.cache',
    command,
    status,
    location: null,
    size: null,
    findings: [],
    check: null,
    plan: [],
    kept: [],
    deleted: [],
    ...parts,
  };
}

export function cacheExitCode({ status, error }: CacheReport): number {
  if (error) return error.code === 'preflight' ? 3 : 1;
  return status === 'problems' ? 1 : 0;
}

const plural = (count: number, one: string, many = `${one}s`) =>
  `${count.toLocaleString('en-US')} ${count === 1 ? one : many}`;

function some(lines: readonly string[], limit = 10): string[] {
  return lines.length > limit
    ? [
        ...lines.slice(0, limit),
        `    and ${lines.length - limit} more. --json lists them all`,
      ]
    : [...lines];
}

function sizeText({ entries, bytes, maxCacheSize }: CacheSize): string {
  const limit =
    maxCacheSize === null
      ? 'no maxCacheSize, so Nx stops at a tenth of the disk'
      : maxCacheSize === '0'
        ? 'no limit'
        : `limit ${maxCacheSize}`;
  return `${formatBytes(bytes)}${entries === null ? '' : ` in ${plural(entries, 'result')}`} (${limit})`;
}

/** The name is what the rules in AGENTS.md tell agents to look for. */
function findingLines({ id, message, fix }: CacheFinding): string[] {
  return [
    `  ${message} (${id}).`,
    ...fix.commands.map((command) => `    → ${command}`),
    ...(fix.note
      ? [`    ${fix.commands.length > 0 ? '  ' : '→ '}${fix.note}`]
      : []),
  ];
}

function checkLines(check: CacheCheck, detailed: boolean): string[] {
  if (!check.checked)
    return [`  The results weren't checked. ${check.reason ?? ''}`.trimEnd()];
  if (check.missing.length === 0 && check.unlisted.length === 0)
    return detailed
      ? [`  Every result has its files (${plural(check.entries, 'result')}).`]
      : [];
  const passing = check.missing.filter(({ runsAgain }) => !runsAgain).length;
  return [
    ...(check.missing.length > 0
      ? [
          `  ${plural(check.missing.length, 'result has', 'results have')} no files any more.`,
          ...(detailed
            ? some(
                check.missing.map(
                  ({ hash, project, target }) =>
                    `    ${hash}${project && target ? `  ${project}:${target}` : ''}`,
                ),
              )
            : []),
          ...(passing > 0
            ? [
                `    An Nx before 23.3 lists ${passing === check.missing.length ? (passing === 1 ? 'it' : 'them') : `${passing} of them`}, and can report ${passing === 1 ? 'that task' : 'those tasks'} as passed without running ${passing === 1 ? 'it' : 'them'}. Use Nx 23.3 or later on every branch. Until then, use --skip-nx-cache to run one again.`,
              ]
            : [
                `    Nx notices, and runs ${check.missing.length === 1 ? 'that task' : 'those tasks'} again.`,
              ]),
        ]
      : []),
    ...(check.unlisted.length > 0
      ? [
          `  ${plural(check.unlisted.length, "folder isn't", "folders aren't")} in any of Nx's databases, so nothing uses ${check.unlisted.length === 1 ? 'it' : 'them'} (${formatBytes(check.unlisted.reduce((sum, { bytes }) => sum + bytes, 0))}).`,
          ...(detailed
            ? some(check.unlisted.map(({ path }) => `    ${withoutHome(path)}`))
            : []),
        ]
      : []),
    ...(detailed ? [] : ['    To list them, run: megamono cache verify']),
  ];
}

const KIND_TITLES: Readonly<Record<PruneKind, string>> = {
  'stale-outputs': 'Old Apple builds in the cache',
  fallbacks: "Caches in a checkout's own .nx folder",
  orphans: 'Caches of repositories that are gone',
};

function pruneLines(report: CacheReport, applying: boolean): string[] {
  const { plan, kept, deleted, status } = report;
  const applied = status !== 'planned';
  const listed = applied
    ? plan.filter(({ path }) => deleted.includes(path))
    : plan;
  const kinds = Object.keys(KIND_TITLES) as PruneKind[];
  const lines = kinds.flatMap((kind) => {
    const mine = listed.filter((entry) => entry.kind === kind);
    return mine.length === 0
      ? []
      : [
          `  ${KIND_TITLES[kind]}`,
          ...mine.map(
            ({ path, bytes, why }) =>
              `    ${applied ? 'deleted' : 'delete'}  ${withoutHome(path)}  ${formatBytes(bytes)}  ${why}`,
          ),
          '',
        ];
  });
  if (kept.length > 0)
    lines.push(
      '  Left alone',
      ...kept.map(({ path, why }) => `    ${withoutHome(path)}: ${why}`),
      '',
    );
  const total = formatBytes(listed.reduce((sum, { bytes }) => sum + bytes, 0));
  return [
    ...lines,
    applying
      ? `Deleting ${plural(plan.length, 'folder')}, ${total}...`
      : applied
        ? `Deleted ${plural(listed.length, 'folder')}, ${total}.`
        : plan.length > 0
          ? `Nothing has changed. To delete ${plan.length === 1 ? 'this folder' : `these ${plan.length} folders`} (${total}), run the same command with --yes.`
          : 'Nothing to delete.',
  ];
}

function sharingText(
  { shared, nx }: NonNullable<CacheReport['location']>,
  findings: readonly CacheFinding[],
): string {
  if (shared) return 'Shared by every checkout of this repository';
  // From 22.7 to 23.1, worktrees share the main checkout's .nx/cache.
  return usesMainWorktree(nx) ||
    findings.some(({ id }) => id === 'nx-version-too-old')
    ? 'Not in the shared folder in ~/.nx'
    : 'Not shared: only this checkout uses it';
}

export function renderCacheReport(
  report: CacheReport,
  {
    applying = false,
  }: {
    /** The plan is about to be carried out. */
    readonly applying?: boolean;
  } = {},
): string {
  const { command, location, size, findings, check, error } = report;
  const lines = [`megamono cache ${command}`, ''];
  if (location && command !== 'prune')
    lines.push(
      `  ${sharingText(location, findings)} (Nx ${location.nx})`,
      `  cache      ${withoutHome(location.cache)}`,
      `  database   ${withoutHome(location.databases)}`,
      `  this copy  ${withoutHome(location.workspaceData)}`,
    );
  if (size) lines.push(`  size       ${sizeText(size)}`);
  if (findings.length > 0)
    lines.push('', ...findings.flatMap((finding) => findingLines(finding)));
  if (check && location) {
    const found = checkLines(check, command === 'verify');
    if (found.length > 0) lines.push('', ...found);
  }
  if (
    command === 'prune' &&
    (report.status !== 'failed' || report.deleted.length)
  )
    lines.push(...pruneLines(report, applying));
  if (error) lines.push('', error.message);
  return lines
    .map((line) =>
      // Paths and project names can hold anything, so keep each on its line.
      // eslint-disable-next-line no-control-regex
      line.replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' '),
    )
    .join('\n');
}
