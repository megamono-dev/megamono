import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

export const PACKAGE_MANAGERS = ['npm', 'pnpm', 'yarn', 'bun'] as const;
export type PackageManager = (typeof PACKAGE_MANAGERS)[number];

export interface PackageManagerAdapter {
  readonly name: PackageManager;
  readonly lockfiles: readonly string[];
  exec(
    binary: string,
    args: readonly string[],
  ): readonly [string, readonly string[]];
  installArgs(): readonly string[];
  /** Install what the lockfile says, and fail when it doesn't fit. */
  frozenInstallArgs(root: string): readonly string[];
  addArgs(
    packages: readonly string[],
    options?: {
      readonly development?: boolean;
      readonly exact?: boolean;
      /** The folder it runs in, when that may be a workspace root. */
      readonly root?: string;
    },
  ): readonly string[];
}

/** pnpm won't add to a workspace root without `-w`, or take `-w` elsewhere. */
function pnpmWorkspaceRoot(root: string | undefined): boolean {
  return root !== undefined && existsSync(join(root, 'pnpm-workspace.yaml'));
}

const readIn = (root: string, file: string) =>
  existsSync(join(root, file)) ? readFileSync(join(root, file), 'utf8') : '';

interface RootManifest {
  readonly packageManager?: unknown;
  readonly workspaces?: unknown;
}

function isClassicYarn(root: string, { packageManager }: RootManifest) {
  return typeof packageManager === 'string'
    ? packageManager.startsWith('yarn@1.')
    : readIn(root, 'yarn.lock').includes('# yarn lockfile v1');
}

const rootManifest = (root: string) =>
  JSON.parse(readIn(root, 'package.json') || '{}') as RootManifest;

/** Yarn 1 won't add to a workspace root without `-W`. Later versions reject it. */
function classicYarnWorkspaceRoot(root: string | undefined): boolean {
  if (root === undefined) return false;
  const manifest = rootManifest(root);
  return Boolean(manifest.workspaces) && isClassicYarn(root, manifest);
}

const adapters: Readonly<Record<PackageManager, PackageManagerAdapter>> = {
  npm: {
    name: 'npm',
    lockfiles: ['package-lock.json', 'npm-shrinkwrap.json'],
    exec: (binary, args) => ['npm', ['exec', binary, '--', ...args]],
    installArgs: () => ['install'],
    frozenInstallArgs: () => ['ci'],
    addArgs: (packages, options = {}) => [
      'install',
      ...(options.development ? ['--save-dev'] : []),
      ...(options.exact ? ['--save-exact'] : []),
      ...packages,
    ],
  },
  pnpm: {
    name: 'pnpm',
    lockfiles: ['pnpm-lock.yaml'],
    exec: (binary, args) => ['pnpm', ['exec', binary, ...args]],
    installArgs: () => ['install', '--no-frozen-lockfile'],
    frozenInstallArgs: () => ['install', '--frozen-lockfile'],
    addArgs: (packages, options = {}) => [
      'add',
      ...(pnpmWorkspaceRoot(options.root) ? ['-w'] : []),
      ...(options.development ? ['--save-dev'] : []),
      ...(options.exact ? ['--save-exact'] : []),
      ...packages,
    ],
  },
  yarn: {
    name: 'yarn',
    lockfiles: ['yarn.lock'],
    exec: (binary, args) => ['yarn', [binary, ...args]],
    installArgs: () => ['install'],
    // Yarn 1 doesn't know the new flag, and later versions refuse the old one.
    frozenInstallArgs: (root) => [
      'install',
      isClassicYarn(root, rootManifest(root))
        ? '--frozen-lockfile'
        : '--immutable',
    ],
    addArgs: (packages, options = {}) => [
      'add',
      ...(classicYarnWorkspaceRoot(options.root) ? ['-W'] : []),
      ...(options.development ? ['--dev'] : []),
      ...(options.exact ? ['--exact'] : []),
      ...packages,
    ],
  },
  bun: {
    name: 'bun',
    lockfiles: ['bun.lock', 'bun.lockb'],
    exec: (binary, args) => ['bunx', [binary, ...args]],
    installArgs: () => ['install'],
    frozenInstallArgs: () => ['install', '--frozen-lockfile'],
    addArgs: (packages, options = {}) => [
      'add',
      ...(options.development ? ['--dev'] : []),
      ...(options.exact ? ['--exact'] : []),
      ...packages,
    ],
  },
};

export function packageManagerAdapter(
  manager: PackageManager,
): PackageManagerAdapter {
  return adapters[manager];
}

export function isPackageManager(value: string): value is PackageManager {
  return (PACKAGE_MANAGERS as readonly string[]).includes(value);
}
