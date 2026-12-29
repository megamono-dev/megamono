import { writeJson } from '@nx/devkit';
import { createTreeWithEmptyWorkspace } from '@nx/devkit/testing';
import { readFileSync } from 'node:fs';
import { getDefaultLibFilePath, ScriptTarget } from 'typescript';
import { browserLib, compilerOptions } from './tsconfig';

const E2E = 'apps/web-e2e/tsconfig.json';

function repository(base: object, shared?: object) {
  const tree = createTreeWithEmptyWorkspace();
  writeJson(tree, 'tsconfig.base.json', base);
  if (shared) writeJson(tree, 'tools/tsconfig.shared.json', shared);
  writeJson(tree, E2E, { extends: '../../tsconfig.base.json' });
  return tree;
}

describe('the lib of browser tests', () => {
  it("keeps the base's entries and adds the browser's", () => {
    const tree = repository({ compilerOptions: { lib: ['es2023'] } });
    expect(browserLib(tree, E2E)).toEqual(['es2023', 'DOM', 'DOM.Iterable']);
  });

  it('adds nothing twice', () => {
    const lib = ['es2022', 'dom', 'dom.iterable', 'webworker'];
    const tree = repository({ compilerOptions: { lib } });
    expect(browserLib(tree, E2E)).toEqual(lib);
    writeJson(tree, 'tsconfig.base.json', {
      compilerOptions: { lib: ['es2022', 'dom'] },
    });
    expect(browserLib(tree, E2E)).toEqual(['es2022', 'dom', 'DOM.Iterable']);
  });

  it('finds one that the base inherits', () => {
    const tree = repository(
      { extends: './tools/tsconfig.shared' },
      { compilerOptions: { lib: ['ES2024'] } },
    );
    expect(browserLib(tree, E2E)).toEqual(['ES2024', 'DOM', 'DOM.Iterable']);
  });

  it('sets none when the base has none', () => {
    const tree = repository({ compilerOptions: { target: 'es2024' } });
    expect(browserLib(tree, E2E)).toBeUndefined();
  });

  it.each([undefined, ScriptTarget.ES2015, ScriptTarget.ES2022])(
    "has the browser's types by default for target %s",
    (target) => {
      const file = getDefaultLibFilePath({ target });
      expect(readFileSync(file, 'utf8')).toContain('<reference lib="dom" />');
    },
  );

  it("names every version's when a package can set one", () => {
    const tree = repository({ extends: '@acme/tsconfig' });
    expect(browserLib(tree, E2E)).toEqual(['ESNext', 'DOM', 'DOM.Iterable']);
    // The base's own entries win over the package's.
    writeJson(tree, 'tsconfig.base.json', {
      extends: '@acme/tsconfig',
      compilerOptions: { lib: ['es2023', 'webworker'] },
    });
    expect(browserLib(tree, E2E)).toEqual([
      'es2023',
      'webworker',
      'DOM',
      'DOM.Iterable',
    ]);
  });
});

describe('inherited compiler options', () => {
  it('leaves out what an unread file could override', () => {
    const tree = repository(
      { extends: ['./tools/tsconfig.shared.json', '@acme/tsconfig'] },
      { compilerOptions: { strict: true } },
    );
    expect(compilerOptions(tree, E2E)).toEqual({
      options: {},
      complete: false,
    });
    writeJson(tree, 'tsconfig.base.json', {
      extends: ['@acme/tsconfig', './tools/tsconfig.shared.json'],
    });
    expect(compilerOptions(tree, E2E)).toEqual({
      options: { strict: true },
      complete: false,
    });
  });
});
