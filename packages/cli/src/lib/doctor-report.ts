/*
 * What `megamono doctor` prints, as text and as JSON. The CLI ships a copy, for
 * repositories where the plugin isn't installed. Edit it only in
 * packages/plugin/src/lib/doctor-report.ts, then run
 * `node tools/sync-shared-files.mjs`.
 */
import type {
  DoctorFinding,
  DoctorNote,
  DoctorResult,
  DoctorStatus,
} from './doctor-types.js';

/** Matches schemas/doctor-report.schema.json. */
export interface DoctorReport {
  readonly schemaVersion: 1;
  readonly type: 'megamono.doctor';
  /** `failed` means doctor couldn't check anything, and `error` says why. */
  readonly status: 'ok' | 'needs-fixes' | 'failed';
  /** False when something kept doctor from checking everything. */
  readonly complete: boolean;
  /** The operating system it ran on, as Node names it. */
  readonly platform: string;
  /** The project from `--project`, or null for the whole repository. */
  readonly project: string | null;
  readonly summary: {
    readonly ok: number;
    readonly missing: number;
    readonly wrongVersion: number;
    readonly warnings: number;
    /** Missing plus wrong version. Above zero means exit code 1. */
    readonly toFix: number;
  };
  readonly results: readonly DoctorResult[];
  readonly notes: readonly DoctorNote[];
  readonly error?: {
    readonly code: 'invalid-options' | 'preflight' | 'failed';
    readonly message: string;
  };
}

/** The same words whether or not the plugin is installed. */
export const NOT_ADOPTED_NOTE: DoctorNote = {
  id: 'not-adopted',
  message:
    "This repository doesn't use Megamono yet. megamono adopt shows what it would add, and changes nothing",
  neededBy: [],
};

export function isDoctorResult(
  finding: DoctorFinding,
): finding is DoctorResult {
  return 'status' in finding;
}

/** Whether a value from another package's check can go in the report. */
export function isDoctorFinding(value: unknown): value is DoctorFinding {
  if (typeof value !== 'object' || value === null) return false;
  const { id, message, neededBy, status, category, fix } =
    value as Partial<DoctorResult>;
  return (
    [id, message].every((text) => typeof text === 'string' && text !== '') &&
    Array.isArray(neededBy) &&
    (!('status' in value) ||
      (typeof status === 'string' &&
        Object.hasOwn(LABELS, status) &&
        typeof category === 'string' &&
        (fix === undefined || Array.isArray(fix?.commands))))
  );
}

export function doctorReport(
  findings: readonly DoctorFinding[],
  options: {
    readonly complete: boolean;
    readonly platform?: string;
    readonly project?: string;
    readonly error?: DoctorReport['error'];
  },
): DoctorReport {
  const results = findings.filter(isDoctorResult);
  const count = (status: DoctorStatus) =>
    results.filter((result) => result.status === status).length;
  const missing = count('missing');
  const wrongVersion = count('wrong-version');
  const toFix = missing + wrongVersion;
  return {
    schemaVersion: 1,
    type: 'megamono.doctor',
    status: options.error ? 'failed' : toFix > 0 ? 'needs-fixes' : 'ok',
    complete: options.complete && !results.some(({ unchecked }) => unchecked),
    platform: options.platform ?? process.platform,
    project: options.project ?? null,
    summary: {
      ok: count('ok'),
      missing,
      wrongVersion,
      warnings: count('warning'),
      toFix,
    },
    results,
    notes: findings.filter(
      (finding): finding is DoctorNote => !isDoctorResult(finding),
    ),
    ...(options.error ? { error: options.error } : {}),
  };
}

export function doctorExitCode({ status, error }: DoctorReport): number {
  if (error)
    return { 'invalid-options': 2, preflight: 3, failed: 1 }[error.code];
  return status === 'ok' ? 0 : 1;
}

const LABELS: Readonly<Record<DoctorStatus, string>> = {
  ok: 'ok',
  missing: 'missing',
  'wrong-version': 'version',
  warning: 'warning',
};
const INDENT = ' '.repeat(11);

/** File and project names can hold anything, so keep them to one plain line. */
function oneLine(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ');
}

function list(names: readonly string[], limit = 6): string {
  return names.length > limit
    ? `${names.slice(0, limit).join(', ')} and ${names.length - limit} more`
    : names.join(', ');
}

function resultLines(result: DoctorResult, platform: string): string[] {
  const { status, category, message, neededBy, fix } = result;
  // These name their project in the message.
  const named = ['env', 'port'].includes(category);
  const lines = [
    `  ${LABELS[status].padEnd(9)}${category === 'env' ? 'env  ' : ''}${message}${
      status !== 'ok' && !named && neededBy.length > 0
        ? `  needed by: ${list(neededBy)}`
        : ''
    }`,
  ];
  if (status === 'ok' || !fix) return lines;
  // The PowerShell that comes with Windows has no &&.
  const commands =
    platform === 'win32' || fix.commands.length === 0
      ? fix.commands
      : [fix.commands.join(' && ')];
  commands.forEach((command, index) =>
    lines.push(
      `${INDENT}→ ${command}${fix.alternative && index === commands.length - 1 ? `   (or: ${fix.alternative})` : ''}`,
    ),
  );
  if (fix.note)
    lines.push(`${INDENT}${commands.length > 0 ? '  ' : '→ '}${fix.note}`);
  return lines;
}

export function renderDoctorReport(report: DoctorReport): string {
  const { summary, results, notes, project } = report;
  const section = (cache: boolean) =>
    results
      .filter(({ category }) => (category === 'cache') === cache)
      .flatMap((result) => resultLines(result, report.platform));
  const cache = section(true);
  const lines = [
    `megamono doctor${project ? ` --project=${project}` : ''}`,
    '',
    ...section(false),
    ...notes.map(
      ({ message, neededBy }) =>
        `  ${'note'.padEnd(9)}${message}${neededBy.length > 0 ? `: ${list(neededBy)}` : ''}`,
    ),
    ...(cache.length > 0 ? ['', 'Worktrees and cache', ...cache] : []),
    '',
    summary.toFix > 0
      ? `${summary.toFix} to fix. Run megamono doctor again when done.`
      : summary.warnings > 0
        ? `Nothing needs fixing. ${summary.warnings} ${summary.warnings === 1 ? 'warning' : 'warnings'} above.`
        : report.complete
          ? 'Nothing needs fixing.'
          : 'Nothing found so far needs fixing.',
  ];
  return lines.map(oneLine).join('\n');
}
