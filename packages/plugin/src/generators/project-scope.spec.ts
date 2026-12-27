import {
  addProjectConfiguration,
  getProjects,
  updateJson,
  writeJson,
  type Tree,
} from '@nx/devkit';
import { createTreeWithEmptyWorkspace } from '@nx/devkit/testing';
import { DEFAULT_MEGAMONO_CONFIG } from '../lib/config';
import { projectScope, workspaceScope } from '../lib/workspace-scope';
import { appGenerator } from './app/app';
import { databaseGenerator } from './database/database';
import { libraryGenerator } from './library/library';

const ANSWERS = { yes: true, interactive: false, skipInstall: true };

function workspace(name?: string, ...scopes: string[]): Tree {
  const tree = createTreeWithEmptyWorkspace();
  tree.write('package-lock.json', '{}');
  writeJson(tree, 'megamono.json', DEFAULT_MEGAMONO_CONFIG);
  updateJson(tree, 'package.json', (manifest) => ({
    ...manifest,
    name,
    workspaces: ['apps/*', 'packages/*', 'libs/*'],
  }));
  for (const scope of scopes)
    addProjectConfiguration(tree, `${scope}-first`, {
      root: `apps/${scope}-first`,
      projectType: 'application',
      tags: ['type:app', `scope:${scope}`, 'platform:web'],
    });
  return tree;
}

const added = (tree: Tree) =>
  [...getProjects(tree)]
    .filter(([name]) => !/-(?:first|e2e)$/.test(name))
    .map(([name, { tags }]) => [
      name,
      tags?.find((tag) => tag.startsWith('scope:')),
    ]);

describe('the scope of a new project', () => {
  it.each([
    ['@acme/source', 'acme'],
    ['acme', 'acme'],
    ['@acme/tools', 'acme-tools'],
    ['@acme/open-source', 'acme-open-source'],
    ['acme-source', 'acme-source'],
    ['', 'workspace'],
    [undefined, 'workspace'],
  ])('is, for a root package named %s, %s', (name, scope) => {
    expect(workspaceScope({ name })).toBe(scope);
    expect(projectScope(workspace(name))).toBe(scope);
  });

  it('stays what it was in a workspace that has the earlier one', () => {
    expect(projectScope(workspace('@acme/source', 'acme'))).toBe('acme');
    for (const scopes of [['acme-source'], ['acme', 'acme-source']])
      expect(projectScope(workspace('@acme/source', ...scopes))).toBe(
        'acme-source',
      );
    expect(projectScope(workspace('@acme/tools', 'acme-source'))).toBe(
      'acme-tools',
    );
  });

  it('is the same for an app, a database and a library', async () => {
    const tree = workspace('@acme/source', 'acme');
    await appGenerator(tree, { type: 'worker', ...ANSWERS });
    await databaseGenerator(tree, {
      name: 'reports',
      adapter: 'drizzle',
      ...ANSWERS,
    });
    await libraryGenerator(tree, { name: 'shared', ...ANSWERS });
    const projects = added(tree);
    expect(projects.length).toBeGreaterThanOrEqual(3);
    for (const [name, scope] of projects) {
      expect(scope).toBe('scope:acme');
      expect(name).not.toContain('source');
    }
  });

  it('adds nothing again when an app has the earlier scope', async () => {
    const tree = workspace('@acme/source');
    const app = { type: 'worker' as const, ...ANSWERS };
    await appGenerator(tree, { ...app, scope: 'acme-source' });
    const before = tree.listChanges();
    await appGenerator(tree, app);
    expect(tree.listChanges()).toEqual(before);
  });
});
