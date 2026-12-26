import { isDocsIndexStale } from '../../docs';
import { indexPaths, refreshIndexes, renderedIndexes } from '../documents';
import type { TidyFix } from '../types';

/** Runs the index renderer, as `megamono-docs:index` does. */
export const docsIndex: TidyFix = {
  id: 'docs-index',
  group: 'docs',
  codes: [
    'docs-index-stale',
    'managed-artifact-modified',
    'managed-artifact-missing',
  ],
  async find(context) {
    const reported = new Set(
      context.findings
        .filter(({ code }) => code.startsWith('managed-artifact-'))
        .map(({ path }) => path),
    );
    return [...(await renderedIndexes(context))].flatMap(([path, content]) =>
      reported.has(path) ||
      context.ownership(path) === 'ejected' ||
      !isDocsIndexStale(
        context.tree.read(path, 'utf8'),
        content,
        context.documents,
      )
        ? []
        : [
            {
              source: 'survey' as const,
              code: 'docs-index-stale',
              message: `${path} is out of date`,
              path,
            },
          ],
    );
  },
  plan({ path }, context) {
    if (!path || !Object.values(indexPaths(context)).includes(path)) return;
    if (!context.documentsReadable)
      return {
        safe: false,
        summary: `${path} is out of date`,
        next: "Fix the documents that can't be read first, or they would drop out of the index.",
        skill: 'docs-placement',
      };
    return {
      safe: true,
      summary: `${path} is out of date`,
      apply: () => refreshIndexes(context),
    };
  },
};
