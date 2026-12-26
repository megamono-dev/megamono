import matter = require('gray-matter');
import type { RepositoryDocument } from '../../docs';
import { planDocumentArchive, renderDocument } from '../../docs-lifecycle';
import { documentAt, moveDocument, refreshIndexes } from '../documents';
import { isForPeople, linkEdits, movedLinks, type LinkEdit } from '../links';
import type { TidyContext, TidyFix } from '../types';

export const TERMINAL_REASON = 'Terminal status';

function isTerminalPlan({ archived, data }: RepositoryDocument): boolean {
  return (
    data.type === 'plan' &&
    !archived &&
    ['completed', 'aborted'].includes(data.status)
  );
}

async function archive(
  context: TidyContext,
  from: string,
  to: string,
): Promise<void> {
  const document = documentAt(context, from);
  if (!document) return;
  const { data } = planDocumentArchive(
    context.documents,
    {
      id: document.data.id,
      status: document.data.status,
      completedAt: document.data.completed_at,
      reason: document.data.aborted_because ?? TERMINAL_REASON,
    },
    context.now,
  );
  const { content } = matter(context.tree.read(from, 'utf8') ?? '');
  const source = await movedLinks(
    await renderDocument(content, data),
    from,
    to,
  );
  const edits = await linkEdits(context, from, to);
  context.tree.write(to, source);
  context.tree.delete(from);
  moveDocument(context, document, to, source, data);
  for (const { path, content: next } of edits)
    if (next !== undefined) context.tree.write(path, next);
}

/** Moves finished plans to the archive, by the rules of `megamono-docs:archive`. */
export const docsArchiveTerminal: TidyFix = {
  id: 'docs-archive-terminal',
  group: 'docs',
  codes: [
    'docs-plan-location',
    'docs-plan-completed-at',
    'docs-plan-abort-reason',
  ],
  headline: (count, { docsRoot }) =>
    `${count} finished plans → ${docsRoot}/archives/`,
  async plan({ path }, context) {
    const document = documentAt(context, path);
    if (!path || !document) return;
    if (!isTerminalPlan(document)) return;
    const { id, status } = document.data;
    const to = `${context.docsRoot}/archives/${document.relativePath}`;
    const summary = `${path} is ${status}`;
    if (context.tree.exists(to))
      return {
        safe: false,
        summary,
        next: `${to} already exists. Compare the two, then keep one.`,
        skill: 'archive-review',
      };
    if (context.documents.filter(({ data }) => data.id === id).length > 1)
      return {
        safe: false,
        summary,
        next: `Another document has the ID ${id}. Give each its own first.`,
        skill: 'docs-placement',
      };
    let edits: readonly LinkEdit[];
    try {
      await movedLinks(context.tree.read(path, 'utf8') ?? '', path, to);
      edits = await linkEdits(context, path, to);
    } catch (error) {
      return {
        safe: false,
        summary,
        next: `Its links can't be updated for you. ${(error as Error).message}`,
        skill: 'archive-review',
      };
    }
    const settled = edits.find((edit) => isForPeople(context, edit.path));
    if (settled)
      return {
        safe: false,
        summary,
        next: `${settled.path} links to it by path, and tidy doesn't edit that file for you. Update the link, then archive the plan.`,
        skill: 'archive-review',
      };
    const unreadable = edits.find((edit) => edit.content === undefined);
    if (unreadable)
      return {
        safe: false,
        summary,
        next: `${unreadable.path} links to it by path and isn't UTF-8, so tidy can't change it safely. Update the link, then archive the plan.`,
        skill: 'archive-review',
      };
    return {
      safe: true,
      summary: `${path} is ${status}, so it moves to ${to} (${TERMINAL_REASON})`,
      moves: [{ from: path, to }],
      apply: () => archive(context, path, to),
    };
  },
  after: refreshIndexes,
};
