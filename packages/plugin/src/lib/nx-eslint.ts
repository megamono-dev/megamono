import { workspaceRoot } from '@nx/devkit';
import { dirname } from 'node:path';
import { installedNxVersion } from './nx-cache/location';
import type { PackageManagerAdapter } from './package-manager';

// Not a dependency of this package. Nx would take a plain name below as one.
const NX_ESLINT = '@nx/eslint';

/** The folders that Nx's library generator loads `@nx/eslint` from. */
const nxFolders = (): readonly string[] => [
  workspaceRoot,
  dirname(require.resolve('@nx/devkit')),
];

/**
 * Whether Nx's library generator has the `@nx/eslint` that it sets up lint with.
 * Without it, Nx refuses a dry run. Otherwise it downloads a copy for the moment.
 * That works in Nx 21, but the copy stops with an error in Nx 22.7 and 23.
 */
export function hasNxEslint(folders = nxFolders()): boolean {
  try {
    require.resolve(NX_ESLINT, { paths: [...folders] });
    return true;
  } catch {
    return false;
  }
}

/** What to do about a missing `@nx/eslint`, for a plan. */
export function missingNxEslint({ install }: PackageManagerAdapter): string {
  const nx = installedNxVersion(workspaceRoot);
  return [
    '## Before you run this',
    '',
    `\`@nx/eslint\` isn't installed, and Nx needs it to create the library. Without it, a dry run can't list the files, and the real run can stop with an error before it writes any.`,
    '',
    `Add \`@nx/eslint\`${nx ? ` ${nx}` : ', in the same version as Nx,'} to \`devDependencies\` in the root \`package.json\`, run \`${install}\` and commit that.`,
    '',
  ].join('\n');
}
