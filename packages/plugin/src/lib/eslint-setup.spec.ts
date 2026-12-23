import { createTreeWithEmptyWorkspace } from '@nx/devkit/testing';
import { hasRootEslintConfig, missingNxEslintPackages } from './eslint-setup';

describe('Nx ESLint packages', () => {
  const treeWith = (devDependencies: Record<string, string>) => {
    const tree = createTreeWithEmptyWorkspace();
    tree.write('package.json', JSON.stringify({ devDependencies }));
    return tree;
  };

  it.each([
    ['24.1.1', '^10.0.0'],
    ['23.3.3', '^9.8.0'],
  ])('uses the versions that Nx %s installs', (nx, eslint) => {
    expect(missingNxEslintPackages(treeWith({ nx }))).toEqual({
      '@eslint/js': eslint,
      '@nx/eslint-plugin': nx,
      eslint,
      'eslint-config-prettier': '^10.0.0',
      'typescript-eslint': '^8.58.0',
    });
  });

  it('adds only what is missing and follows the ESLint that is there', () => {
    expect(
      missingNxEslintPackages(
        treeWith({
          nx: '24.1.1',
          eslint: '~9.39.0',
          'typescript-eslint': '^8.0.0',
        }),
      ),
    ).toEqual({
      '@eslint/js': '^9.8.0',
      '@nx/eslint-plugin': '24.1.1',
      'eslint-config-prettier': '^10.0.0',
    });
  });

  it('adds nothing before Nx 20, which has no flat configs by default', () => {
    expect(missingNxEslintPackages(treeWith({ nx: '19.8.0' }))).toEqual({});
  });

  it.each(['eslint.config.cjs', 'eslint.config.mts', '.eslintrc.json'])(
    'finds %s',
    (path) => {
      const tree = treeWith({});
      expect(hasRootEslintConfig(tree)).toBe(false);
      tree.write(path, '');
      expect(hasRootEslintConfig(tree)).toBe(true);
    },
  );
});
