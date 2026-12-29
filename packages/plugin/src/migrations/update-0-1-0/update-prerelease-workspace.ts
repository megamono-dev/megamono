import { logger, readJson, type Tree } from '@nx/devkit';
import semver = require('semver');
import { refreshManagedFiles } from '../../lib/managed-upgrade';
import { readPluginVersion } from '../../lib/managed-skills';
import {
  findRenamedNativePhpPackage,
  replaceRenamedNativePhpPackage,
} from '../../lib/renamed-packages';
import { updateNodeDeclarations } from '../../lib/workspace-runtime';
import { explainCiTypecheck, readWorkflows } from './ci-typecheck';

/** From 0.1.0-next.0 or 0.1.0-next.1. Running it again changes nothing. */
export default async function updatePrereleaseWorkspace(
  tree: Tree,
): Promise<void> {
  // First, because the workflows take their Node version from the pin.
  updateNodeDeclarations(tree);
  const workflows = readWorkflows(tree);
  await refreshManagedFiles(tree);
  explainCiTypecheck(tree, workflows);
  // Last, because the new package isn't installed until the migrations end.
  renameNativePhpPackage(tree);
}

function renameNativePhpPackage(tree: Tree): void {
  const finding = findRenamedNativePhpPackage(tree);
  if (!finding) return;
  const { dependencies, devDependencies } = readJson(tree, 'package.json');
  const declared =
    devDependencies?.['@megamono/plugin'] ?? dependencies?.['@megamono/plugin'];
  const left = replaceRenamedNativePhpPackage(
    tree,
    // `catalog:`, `workspace:` and `npm:` only mean something for the plugin.
    semver.validRange(declared) ? declared : readPluginVersion(),
  );
  if (left) logger.warn(left.message);
  else
    logger.info(
      // Doctor starts with the same words.
      `${finding.from} was renamed to ${finding.to}. Updated ${finding.paths.join(' and ')}.`,
    );
}
