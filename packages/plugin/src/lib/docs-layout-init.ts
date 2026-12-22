import { getProjects, type Tree } from '@nx/devkit';
import {
  initialDocsLayout,
  PROJECT_DOCUMENT_DIRECTORIES,
  RESERVED_DOCUMENT_NAMES,
  type DocsLayout,
} from './docs-layout';

function hasMarkdown(tree: Tree, directory: string): boolean {
  return tree.children(directory).some((child) => {
    const path = `${directory}/${child}`;
    return tree.isFile(path)
      ? child.endsWith('.md') && !RESERVED_DOCUMENT_NAMES.has(child)
      : hasMarkdown(tree, path);
  });
}

/**
 * The `docs.layout` to write for a repository that is starting with Megamono.
 * A repository that already has a configuration, or specs and plans of its own,
 * keeps whatever it has: choosing a layout for it is a separate, reviewed step.
 */
export function newWorkspaceDocsLayout(
  tree: Tree,
  existingConfig: object | undefined,
  docsRoot: string,
): { readonly layout?: DocsLayout } {
  if (existingConfig) return {};
  const directories = Object.values(PROJECT_DOCUMENT_DIRECTORIES).flatMap(
    (directory) => [
      `${docsRoot}/${directory}`,
      `${docsRoot}/archives/${directory}`,
    ],
  );
  if (directories.some((directory) => hasMarkdown(tree, directory))) return {};
  const scopes = [...getProjects(tree).values()].flatMap(({ tags }) =>
    (tags ?? [])
      .filter((tag) => tag.startsWith('scope:'))
      .map((tag) => tag.slice('scope:'.length)),
  );
  return { layout: initialDocsLayout(scopes) };
}
