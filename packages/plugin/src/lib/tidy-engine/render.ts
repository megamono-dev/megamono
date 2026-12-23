import { HEALTH_GUIDES, guideFor } from './decisions';
import type { TidyPlan } from './plan';
import type {
  TidyChange,
  TidyDecisionItem,
  TidyItem,
  TidyReport,
  TidySafeItem,
} from './types';

function plural(count: number, one: string, many = `${one}s`): string {
  return `${count} ${count === 1 ? one : many}`;
}

function changeLine({ path, action, from }: TidyChange): string {
  return action === 'move' ? `${from} → ${path}` : `${action} ${path}`;
}

function uniqueChanges(items: readonly TidySafeItem[]): readonly string[] {
  return [...new Set(items.flatMap(({ files }) => files.map(changeLine)))];
}

function label(item: TidyDecisionItem): string {
  const guide = guideFor({ ...item, message: item.summary });
  return (
    guide.label ?? (item.check && HEALTH_GUIDES[item.check].label) ?? item.code
  );
}

function isSafe(item: TidyItem): item is TidySafeItem {
  return item.safe;
}

function rows(entries: readonly (readonly [string, string])[]): string[] {
  const width = Math.max(...entries.map(([name]) => name.length)) + 2;
  return entries.map(([name, text]) => `  ${name.padEnd(width)}${text}`);
}

function safeSection(
  items: readonly TidySafeItem[],
  headlines: ReadonlyMap<string, string>,
): string[] {
  const fixes = [...new Set(items.map(({ fix }) => fix))];
  const width = Math.max(...fixes.map((fix) => fix.length)) + 4;
  return fixes.flatMap((fix) => {
    const own = items.filter((item) => item.fix === fix);
    const headline = headlines.get(fix);
    const lines = [...new Set(own.map(({ summary }) => summary))];
    const pad = ' '.repeat(width);
    return [
      `  ${fix.padEnd(width - 2)}${headline ?? lines[0]}`,
      ...(headline ? lines : lines.slice(1)).map(
        (line) => `${pad}${headline ? '- ' : ''}${line}`,
      ),
      ...uniqueChanges(own).map((line) => `${pad}  ${line}`),
    ];
  });
}

/** Generated files that a fix refreshed because of what the others changed. */
function followed({ items, changes }: TidyReport): string[] {
  const listed = new Set(
    items.filter(isSafe).flatMap(({ files }) => files.map(({ path }) => path)),
  );
  const rest = changes.filter(({ path }) => !listed.has(path));
  return rest.length
    ? ['', `  Then, to match: ${rest.map(changeLine).join(', ')}`]
    : [];
}

function decisionSection(items: readonly TidyDecisionItem[]): string[] {
  const named = rows(items.map((item) => [label(item), item.summary] as const));
  return items.flatMap((item, index) => [
    named[index],
    `      ${item.next}${item.skill ? ` → ${item.skill}` : ''}`,
    ...(item.command ? [`      ${item.command}`] : []),
  ]);
}

function needsYou(items: readonly TidyItem[]): string[] {
  const decisions = items.filter(
    (item): item is TidyDecisionItem => !item.safe,
  );
  return decisions.length
    ? ['', `Needs you (${decisions.length})`, ...decisionSection(decisions)]
    : [];
}

/** The plan, as a short review. It reads the same report `--json` prints. */
export function renderTidyPlan(
  { report, headlines }: Pick<TidyPlan, 'report' | 'headlines'>,
  options: { readonly applying?: boolean } = {},
): string {
  const { items, summary } = report;
  const only = report.only ? ` in ${report.only.join(', ')}` : '';
  if (summary.findings === 0) return `megamono tidy · nothing to do${only}`;
  const safe = items.filter(isSafe);
  return [
    `megamono tidy · ${plural(summary.findings, 'finding')}${only}`,
    ...(safe.length
      ? [
          '',
          `${options.applying ? 'Fixing' : 'Will fix with --yes'} (${safe.length})`,
          ...safeSection(safe, headlines),
          ...followed(report),
        ]
      : []),
    ...needsYou(items),
    ...(options.applying
      ? []
      : [
          '',
          safe.length
            ? 'Nothing has changed. To apply the fixes, run megamono tidy --yes.'
            : 'Nothing has changed. There is nothing here that tidy can fix safely.',
        ]),
  ].join('\n');
}

export function renderTidyResult(report: TidyReport): string {
  const fixed = plural(report.summary.safe, 'finding');
  const files = plural(report.changes.length, 'file');
  const lines = [`Fixed ${fixed} in ${files}.`];
  if (report.remaining)
    lines.push(
      report.remaining.summary.findings === 0
        ? 'Check and health have nothing left to report.'
        : `Check and health ran again: ${plural(report.remaining.summary.decisions, 'finding needs', 'findings need')} you.`,
    );
  if (report.error) lines.push(report.error.message);
  return lines.join('\n');
}
