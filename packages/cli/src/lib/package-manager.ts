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

/** Yarn 1 won't add to a workspace root without `-W`. Later versions reject it. */
function classicYarnWorkspaceRoot(root: string | undefined): boolean {
  if (root === undefined) return false;
  const read = (file: string) =>
    existsSync(join(root, file)) ? readFileSync(join(root, file), 'utf8') : '';
  const manifest = JSON.parse(read('package.json') || '{}') as {
    packageManager?: unknown;
    workspaces?: unknown;
  };
  if (!manifest.workspaces) return false;
  return typeof manifest.packageManager === 'string'
    ? manifest.packageManager.startsWith('yarn@1.')
    : read('yarn.lock').includes('# yarn lockfile v1');
}

const adapters: Readonly<Record<PackageManager, PackageManagerAdapter>> = {
  npm: {
    name: 'npm',
    lockfiles: ['package-lock.json', 'npm-shrinkwrap.json'],
    exec: (binary, args) => ['npm', ['exec', binary, '--', ...args]],
    installArgs: () => ['install'],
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
