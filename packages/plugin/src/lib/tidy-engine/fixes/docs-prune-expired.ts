import type { RepositoryDocument } from '../../docs';
import { findExpiredReports } from '../../docs-lifecycle';
import { documentAt, documentPath, refreshIndexes } from '../documents';
import { linkingFiles } from '../links';
import type { TidyContext, TidyFix } from '../types';

/** Files outside `deleting` that refer to a report by ID or link to it. */
async function mentions(
  context: TidyContext,
  report: RepositoryDocument,
  deleting: ReadonlySet<RepositoryDocument>,
): Promise<readonly string[]> {
  const byId = context.documents
    .filter(
      ({ data }) =>
        data.references.includes(report.data.id) ||
        data.supersedes === report.data.id,
    )
    .map((document) => documentPath(context, document));
  const links = await linkingFiles(context, documentPath(context, report));
  const gone = new Set(
    [report, ...deleting].map((document) => documentPath(context, document)),
  );
  return [...new Set([...byId, ...links])].filter((path) => !gone.has(path));
}

/** Expired reports that Git can bring back and that nothing kept refers to. */
async function deletable(
  context: TidyContext,
): Promise<ReadonlySet<RepositoryDocument>> {
  const reports = new Set(
    findExpiredReports(context.documents, context.config, context.now).filter(
      (report) => !context.restoreProblem(documentPath(context, report)),
    ),
  );
  for (;;) {
    const kept: RepositoryDocument[] = [];
    for (const report of reports)
      if ((await mentions(context, report, reports)).length > 0)
        kept.push(report);
    if (kept.length === 0) return reports;
    for (const report of kept) reports.delete(report);
  }
}

/** Deletes old reports, by the rules of `megamono-docs:prune-reports`. */
export const docsPruneExpired: TidyFix = {
  id: 'docs-prune-expired',
  group: 'reports',
  codes: ['docs-report-expired'],
  headline: (count) => `${count} reports past their retention period`,
  find: (context) =>
    findExpiredReports(context.documents, context.config, context.now).map(
      (report) => {
        const path = documentPath(context, report);
        const days =
          report.data.retention_days ?? context.config.docs.reportRetentionDays;
        return {
          source: 'survey',
          code: 'docs-report-expired',
          message: `${path} is older than ${days} days`,
          path,
        };
      },
    ),
  async plan({ path, message }, context) {
    const report = documentAt(context, path);
    if (!path || !report) return;
    const reports = await deletable(context);
    // Tidy asks about the second kind itself, as it does for every fix.
    if (reports.has(report) || context.restoreProblem(path))
      return {
        safe: true,
        summary: message,
        deletes: [path],
        apply: (tree) => {
          tree.delete(path);
          context.documents = context.documents.filter(
            (document) => document !== report,
          );
        },
      };
    const by = await mentions(context, report, reports);
    return {
      safe: false,
      summary: message,
      next: `Still mentioned by ${by.join(', ')}. Remove the reference, or keep the report.`,
      skill: 'archive-review',
    };
  },
  after: refreshIndexes,
};
