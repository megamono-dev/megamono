import type { RepositoryHealthReport } from '../health';
import { TIDY_FIXES } from './fixes';
import { STALE_WORKTREE } from './fixes/stale-worktree';
import { planTidy } from './plan';
import { unfinishedRelayout } from './relayout';
import { surveyWorkspace, type TidySurveyOptions } from './survey';

/** The command the weekly issue tells people to run. */
export const TIDY_COMMAND = 'megamono tidy --yes';

/**
 * Add what tidy can fix to a health report. This only plans: health never
 * changes a file apart from its own report. While a docs relayout is unfinished
 * there is no sound plan, so the report goes out without one.
 */
export async function withTidyPlan(
  report: RepositoryHealthReport,
  options: Omit<TidySurveyOptions, 'health'>,
): Promise<RepositoryHealthReport> {
  if (await unfinishedRelayout(options.root)) return report;
  const { items, summary } = (
    await planTidy(await surveyWorkspace({ ...options, health: report }), {
      // Worktrees are on one machine, and other people read this report.
      fixes: TIDY_FIXES.filter(({ id }) => id !== STALE_WORKTREE),
    })
  ).report;
  // Tidy lists a managed file once when check reports it too, without the
  // health fingerprint, so those match on the file.
  const fixes = new Map(
    items.flatMap((item) =>
      item.safe
        ? [
            [
              item.source === 'health'
                ? `${item.check}:${item.fingerprint}`
                : `${item.code}:${item.path}`,
              item.fix,
            ] as const,
          ]
        : [],
    ),
  );
  return {
    ...report,
    findings: report.findings.map((finding) => {
      const fixable =
        fixes.get(`${finding.check}:${finding.fingerprint}`) ??
        fixes.get(`${finding.state}:${finding.evidence[0]}`);
      return fixable ? { ...finding, fixable } : finding;
    }),
    tidy: {
      command: options.profile
        ? `${TIDY_COMMAND} --profile=${options.profile}`
        : TIDY_COMMAND,
      ...summary,
      needsYou: items.flatMap((item) =>
        item.safe
          ? []
          : [
              {
                code: item.code,
                ...(item.check ? { check: item.check } : {}),
                ...(item.fingerprint ? { fingerprint: item.fingerprint } : {}),
                summary: item.summary,
                next: item.next,
                ...(item.skill ? { skill: item.skill } : {}),
                ...(item.command ? { command: item.command } : {}),
              },
            ],
      ),
    },
  };
}
