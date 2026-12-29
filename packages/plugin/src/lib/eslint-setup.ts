import { NX_VERSION, type Tree } from '@nx/devkit';
import semver = require('semver');
import { findEslintFlatConfig } from './eslint-flat-config';
import { workspaceDependencyVersion } from './workspace-compatibility';

const LEGACY_CONFIG_FILES = [
  '.eslintrc',
  '.eslintrc.json',
  '.eslintrc.js',
  '.eslintrc.cjs',
  '.eslintrc.yml',
  '.eslintrc.yaml',
];

export const NX_ESLINT_PACKAGES: readonly string[] = [
  '@eslint/js',
  '@nx/eslint-plugin',
  'eslint',
  'eslint-config-prettier',
  'typescript-eslint',
];

/** The root config for a repository that has no ESLint yet, as Nx starts one. */
export const NEW_ESLINT_CONFIG = `import nx from '@nx/eslint-plugin';

export default [
  ...nx.configs['flat/base'],
  ...nx.configs['flat/typescript'],
  ...nx.configs['flat/javascript'],
  {
    ignores: ['**/dist', '**/out-tsc'],
  },
];
`;

export function hasRootEslintConfig(tree: Tree): boolean {
  return (
    findEslintFlatConfig((path) => tree.exists(path)) !== undefined ||
    LEGACY_CONFIG_FILES.some((path) => tree.exists(path))
  );
}

/** The root `.eslintrc` file, when the repo has no flat config yet. */
export function legacyEslintConfig(tree: Tree): string | undefined {
  return findEslintFlatConfig((path) => tree.exists(path))
    ? undefined
    : LEGACY_CONFIG_FILES.find((path) => tree.exists(path));
}

function declaredVersion(tree: Tree, name: string): string | undefined {
  const manifest = JSON.parse(tree.read('package.json', 'utf8') ?? '{}');
  return ['dependencies', 'devDependencies', 'peerDependencies']
    .map((section) => manifest[section]?.[name])
    .find((version) => typeof version === 'string');
}

/**
 * The running Nx is exact, where the manifest may hold a range. An in-memory
 * tree has no Nx of its own.
 */
export function installedNx(tree: Tree): string | undefined {
  return tree.root === '/virtual'
    ? semver.coerce(workspaceDependencyVersion(tree, 'nx'))?.version
    : NX_VERSION;
}

/**
 * The packages that Nx's flat ESLint configs load and this repository doesn't
 * declare, at the versions its own Nx release installs. Nx skips them when a
 * root config is already there. Empty before Nx 20, whose generators don't
 * write flat configs by default.
 */
export function missingNxEslintPackages(tree: Tree): Record<string, string> {
  const nx = installedNx(tree);
  if (!nx || semver.major(nx) < 20) return {};
  const declared = semver.coerce(declaredVersion(tree, 'eslint'))?.major;
  const eslint = (declared ?? (semver.major(nx) >= 24 ? 10 : 9)) as number;
  const range =
    { 8: '^8.57.0', 9: '^9.8.0' }[eslint as 8 | 9] ?? `^${eslint}.0.0`;
  return Object.fromEntries(
    Object.entries({
      '@eslint/js': range,
      '@nx/eslint-plugin': nx,
      eslint: range,
      'eslint-config-prettier': semver.major(nx) >= 21 ? '^10.0.0' : '^9.0.0',
      'typescript-eslint': '^8.58.0',
    }).filter(([name]) => !declaredVersion(tree, name)),
  );
}

/** What init has to install for the root config that it writes or edits. */
export function adoptionEslintPackages(tree: Tree): Record<string, string> {
  if (!hasRootEslintConfig(tree)) return missingNxEslintPackages(tree);
  // Megamono leaves its boundary rule out when the plugin isn't there.
  const nx = installedNx(tree);
  return nx &&
    findEslintFlatConfig((path) => tree.exists(path)) &&
    !declaredVersion(tree, '@nx/eslint-plugin')
    ? { '@nx/eslint-plugin': nx }
    : {};
}
