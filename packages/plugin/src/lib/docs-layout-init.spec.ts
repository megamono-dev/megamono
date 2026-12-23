import {
  addProjectConfiguration,
  readJson,
  readProjectConfiguration,
  type Tree,
} from '@nx/devkit';
import { createTreeWithEmptyWorkspace } from '@nx/devkit/testing';
import Ajv from 'ajv';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { workspaceInitGenerator } from '../generators/workspace-init/workspace-init';
import { newWorkspaceDocsLayout } from './docs-layout-init';

describe('the layout of a new repository', () => {
  let tree: Tree;

  const addLibrary = (scope: string) =>
    addProjectConfiguration(tree, scope, {
      root: `libs/${scope}`,
      tags: ['type:util', `scope:${scope}`],
    });

  beforeEach(() => {
    tree = createTreeWithEmptyWorkspace();
  });

  it('is flat with one product scope and nested with two', () => {
    addLibrary('shared');
    addLibrary('acme');
    expect(newWorkspaceDocsLayout(tree, undefined, 'docs')).toEqual({
      layout: 'flat',
    });
    addLibrary('shop');
    expect(newWorkspaceDocsLayout(tree, undefined, 'docs')).toEqual({
      layout: 'nested',
    });
  });

  it('is left alone in a repository with a configuration or its own specs', () => {
    expect(newWorkspaceDocsLayout(tree, {}, 'docs')).toEqual({});
    tree.write('docs/specs/README.md', '# Specs\n');
    expect(newWorkspaceDocsLayout(tree, undefined, 'docs')).toEqual({
      layout: 'flat',
    });
    tree.write('docs/archives/specs/old/0012-routing.md', '# Routing\n');
    expect(newWorkspaceDocsLayout(tree, undefined, 'docs')).toEqual({});
  });

  it('is written once by workspace-init, with the relayout target', async () => {
    const options = { only: 'docs', yes: true };
    await workspaceInitGenerator(tree, options);
    const config = readJson(tree, 'megamono.json');
    expect(config.docs.layout).toBe('flat');
    expect(
      readProjectConfiguration(tree, 'megamono-docs').targets?.relayout,
    ).toEqual({ executor: '@megamono/plugin:docs-relayout', cache: false });

    const validate = new Ajv({ strict: false }).compile(
      JSON.parse(
        readFileSync(
          resolve(__dirname, '../../schemas/megamono.schema.json'),
          'utf8',
        ).replace(/"\$schema": "[^"]*draft\/2020-12[^"]*",?/, ''),
      ),
    );
    expect(validate(config)).toBe(true);
    expect(
      validate({ ...config, docs: { ...config.docs, layout: 'folders' } }),
    ).toBe(false);

    delete config.docs.layout;
    tree.write('megamono.json', JSON.stringify(config));
    await workspaceInitGenerator(tree, options);
    expect(readJson(tree, 'megamono.json').docs).not.toHaveProperty('layout');
  });
});
