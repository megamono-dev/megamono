import { relative, resolve, sep } from 'node:path';
import matter = require('gray-matter');
import {
  DOCS_INDEX_ARTIFACTS,
  renderDocsIndexes,
  type RepositoryDocument,
} from '../docs';
import {
  readArtifactRegistry,
  refreshDerivedArtifactHashesInTree,
} from '../managed-artifacts';
import type { TidyContext } from './types';

export function documentPath(
  context: Pick<TidyContext, 'docsRoot'>,
  document: Pick<RepositoryDocument, 'relativePath'>,
): string {
  return `${context.docsRoot}/${document.relativePath}`;
}

export function documentAt(
  context: TidyContext,
  path: string | undefined,
): RepositoryDocument | undefined {
  return context.documents.find(
    (document) => documentPath(context, document) === path,
  );
}

/** Documents that only a person changes, even to repair a link. */
export function isSettled(
  context: TidyContext,
  document: RepositoryDocument,
): boolean {
  const { data } = document;
  return (
    context.ownership(documentPath(context, document)) !== 'repository' ||
    data.visibility === 'public' ||
    (['spec', 'decision'].includes(data.type) && data.status === 'accepted')
  );
}

export function indexPaths({ docsRoot }: Pick<TidyContext, 'docsRoot'>): {
  readonly hot: string;
  readonly archive: string;
} {
  return {
    hot: `${docsRoot}/INDEX.md`,
    archive: `${docsRoot}/archives/INDEX.md`,
  };
}

/** What both index files should hold, by path. */
export async function renderedIndexes(
  context: TidyContext,
): Promise<ReadonlyMap<string, string>> {
  const indexes = await renderDocsIndexes(
    context.root,
    context.config,
    context.documents,
    context.docsRoot,
  );
  return new Map(
    indexes.map(({ path, content }) => [
      relative(context.root, path).split(sep).join('/'),
      content,
    ]),
  );
}

/** Stage current indexes, after a fix has moved documents. */
export async function refreshIndexes(context: TidyContext): Promise<void> {
  if (!context.documentsReadable) return;
  for (const [path, content] of await renderedIndexes(context))
    // Written even if only the line endings differ, because the registry holds
    // the hash with LF. The plan then gives the file its own endings back.
    if (context.ownership(path) !== 'ejected')
      context.tree.write(path, content);
  if (readArtifactRegistry(context.tree).artifacts.length > 0)
    refreshDerivedArtifactHashesInTree(context.tree, DOCS_INDEX_ARTIFACTS);
}

/** Replace a document in the list after moving it. */
export function moveDocument(
  context: TidyContext,
  document: RepositoryDocument,
  to: string,
  source: string,
  data: RepositoryDocument['data'],
): void {
  const absolutePath = resolve(context.root, to);
  context.documents = context.documents.map((current) =>
    current === document
      ? {
          absolutePath,
          relativePath: relative(
            resolve(context.root, context.docsRoot),
            absolutePath,
          )
            .split(sep)
            .join('/'),
          archived: true,
          content: matter(source).content,
          source,
          data,
        }
      : current,
  );
}
