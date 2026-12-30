import { workspaceRoot } from '@nx/devkit';
import { dirname } from 'node:path';
import { installedNxVersion } from './nx-cache/location';
import type { PackageManagerAdapter } from './package-manager';

/** The folders that a package of Nx's is loaded from. */
export interface NxFolders {
  /** `createLibrary` loads `@nx/js` from the root. */
  readonly root: string;
  /** Nx itself also looks for `@nx/eslint` next to `@nx/devkit`. */
  readonly devkit: string;
}

const isInstalled = (name: string, paths: string[]): boolean => {
  try {
    require.resolve(name, { paths });
    return true;
  } catch {
    return false;
  }
};

/**
 * Which of the packages that a new library needs aren't installed.
 *
 * Without `@nx/js` nothing can create it. Without `@nx/eslint`, Nx refuses a dry
 * run. Otherwise it downloads a copy for the moment. That works in Nx 21, but
 * the copy stops with an error in Nx 22.7 and 23.
 */
export function missingNxPackages(
  { root, devkit }: NxFolders = {
    root: workspaceRoot,
    devkit: dirname(require.resolve('@nx/devkit')),
  },
): readonly string[] {
  return [
    ...(isInstalled('@nx/js', [root]) ? [] : ['@nx/js']),
    ...(isInstalled('@nx/eslint', [root, devkit]) ? [] : ['@nx/eslint']),
  ];
}

/** The packages that `megamono add` installs before it runs the generator. */
function plannedInstall(
  value = process.env['MEGAMONO_INSTALL_PLAN'],
): readonly unknown[] {
  try {
    const names: unknown = JSON.parse(value ?? '[]');
    return Array.isArray(names) ? names : [];
  } catch {
    return [];
  }
}

/** What to do about the missing packages, for a plan. */
export function missingNxPackagesNote(
  missing: readonly string[],
  { install }: PackageManagerAdapter,
): string {
  const nx = installedNxVersion(workspaceRoot);
  const names = missing.map((name) => `\`${name}\``).join(' and ');
  const planned = plannedInstall();
  if (missing.every((name) => planned.includes(name)))
    return `The new files aren't listed, because Nx needs ${names} for that. The real run installs ${missing.length > 1 ? 'them' : 'it'} first.\n`;
  const [are, them] = missing.length > 1 ? ["aren't", 'them'] : ["isn't", 'it'];
  const stops = missing.includes('@nx/js') ? 'stops' : 'can stop';
  return [
    '## Before you run this',
    '',
    `${names} ${are} installed, and Nx needs ${them} to create the library. Without ${them}, a dry run can't list the files, and the real run ${stops} with an error before it writes any.`,
    '',
    `Add ${names}${nx ? ` ${nx}` : ', in the same version as Nx,'} to \`devDependencies\` in the root \`package.json\`, run \`${install}\` and commit that.`,
    '',
  ].join('\n');
}
