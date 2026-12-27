import { readJson, updateJson, writeJson, type Tree } from '@nx/devkit';
import { createTreeWithEmptyWorkspace } from '@nx/devkit/testing';
import { maxSatisfying, satisfies } from 'semver';
import { appGenerator } from './app';
import { alignReactDomTypes } from './react-types';

/** What npm had when this broke, so that a new release can't change the test. */
const REACT_TYPES = ['19.0.14', '19.1.17', '19.2.7', '19.2.18', '19.3.4'];
const DOM_TYPES: Readonly<Record<string, string>> = {
  '19.0.4': '^19.0.0',
  '19.1.11': '^19.0.0',
  '19.2.7': '^19.2.0',
  '19.3.0': '^19.3.0',
};

const domTypes = (tree: Tree, path = 'package.json') =>
  readJson(tree, path).devDependencies?.['@types/react-dom'];

/** Whether npm can put the mobile app's types and the web app's together. */
function expectInstallable(tree: Tree): void {
  const sdk = readJson(tree, 'apps/mobile/package.json').devDependencies[
    '@types/react'
  ];
  const react = maxSatisfying(REACT_TYPES, sdk);
  const dom = maxSatisfying(Object.keys(DOM_TYPES), domTypes(tree));
  expect(react).toBe('19.2.18');
  expect(dom).toBe('19.2.7');
  expect(satisfies(react ?? '', DOM_TYPES[dom ?? ''])).toBe(true);
}

function workspace(): Tree {
  const tree = createTreeWithEmptyWorkspace();
  tree.write('package-lock.json', '{}');
  writeJson(tree, 'megamono.json', { version: 1 });
  return tree;
}

const add = (tree: Tree, type: 'web' | 'mobile') =>
  appGenerator(tree, {
    type,
    scope: 'acme',
    yes: true,
    interactive: false,
    skipInstall: true,
  });

describe('React types next to an Expo app', () => {
  it.each([[['mobile', 'web']], [['web', 'mobile']]] as const)(
    'can be installed together after adding %j',
    async (types) => {
      const tree = workspace();
      for (const type of types) await add(tree, type);
      expectInstallable(tree);
    },
  );

  it('are the newest without an Expo app', async () => {
    const tree = workspace();
    await add(tree, 'web');
    expect(maxSatisfying(Object.keys(DOM_TYPES), domTypes(tree))).toBe(
      '19.3.0',
    );
  });

  it.each([
    ['^19.0.0', undefined, '~19.2.0'],
    ['^19.2.3', '^19.2.0', '~19.2.3'],
    ['>=18', undefined, '~19.2.0'],
    // Already within it, or older.
    ['~19.2.1', undefined, '~19.2.1'],
    ['19.2.7', undefined, '19.2.7'],
    ['^18.3.0', '^18.3.0', '^18.3.0'],
    // npm can install these next to the ones that Expo uses.
    ['^19.3.0', '^19.3.0', '^19.3.0'],
    ['^19.0.0', '19.3.4', '^19.0.0'],
    ['catalog:', undefined, 'catalog:'],
  ])('turns %s next to @types/react %s into %s', (dom, react, expected) => {
    const tree = workspace();
    writeJson(tree, 'apps/mobile/package.json', {
      name: '@acme/mobile',
      dependencies: { expo: '57.0.34' },
      devDependencies: { '@types/react': '~19.2.0' },
    });
    const devDependencies = {
      ...(react ? { '@types/react': react } : {}),
      '@types/react-dom': dom,
    };
    updateJson(tree, 'package.json', (value) => ({
      ...value,
      workspaces: ['apps/*'],
      devDependencies,
    }));
    writeJson(tree, 'apps/web/package.json', {
      name: '@acme/web',
      devDependencies,
    });
    alignReactDomTypes(tree);
    expect(domTypes(tree)).toBe(expected);
    expect(domTypes(tree, 'apps/web/package.json')).toBe(expected);
  });
});
