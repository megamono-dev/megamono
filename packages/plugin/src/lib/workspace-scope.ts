/*
 * The one rule for the scope a new project gets from the root package's name.
 * @megamono/nx-extension is published on its own and can't depend on
 * @megamono/plugin, so it ships this file. Edit it only in
 * packages/plugin/src/lib/workspace-scope.ts, then run
 * `node tools/sync-shared-files.mjs`.
 */
import { getProjects, readJson, type Tree } from '@nx/devkit';

/** The workspace's own name, as scopes and npm scopes spell it. */
export function workspaceScope({ name }: { readonly name?: string }): string {
  return (
    /^@([^/]+)\/source$/.exec(name ?? '')?.[1] ??
    (name?.replace(/^@/, '').replace(/\//g, '-') || 'workspace')
  );
}

/**
 * The scope of an app or a database. `@acme/source` used to give these
 * `acme-source`, so a workspace that has such projects keeps getting it.
 */
export function projectScope(tree: Tree): string {
  const manifest = readJson<{ name?: string }>(tree, 'package.json');
  const scope = workspaceScope(manifest);
  const earlier = `${scope}-source`;
  return manifest.name === `@${scope}/source` &&
    [...getProjects(tree).values()].some(({ tags }) =>
      tags?.includes(`scope:${earlier}`),
    )
    ? earlier
    : scope;
}
