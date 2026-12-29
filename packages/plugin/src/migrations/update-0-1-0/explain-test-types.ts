import { getProjects, logger, parseJson, type Tree } from '@nx/devkit';
import semver = require('semver');
import { workspaceDependencyVersion } from '../../lib/workspace-compatibility';

interface CompilerOptions {
  readonly strict?: boolean;
  readonly types?: readonly string[];
}

/**
 * From 0.1.0-next.0 or 0.1.0-next.1. The tests of new apps now have the types
 * that they need. An upgrade never edits a repository's projects, so this only
 * says what to change in the ones that are already there.
 */
export default async function explainTestTypes(tree: Tree): Promise<void> {
  const base = ['tsconfig.base.json', 'tsconfig.json']
    .map((path) => compilerOptions(tree, path))
    .find((options) => options !== undefined);
  const typescript = semver.coerce(
    workspaceDependencyVersion(tree, 'typescript'),
  );
  // Before TypeScript 6, every `@types` package counts unless `types` is set.
  const needsTypes = !base?.types && (typescript?.major ?? 0) >= 6;
  for (const { root } of getProjects(tree).values()) {
    const setup = `${root}/src/test-setup.ts`;
    if (
      base?.strict &&
      tree.read(setup, 'utf8')?.includes('defineGlobal = (name, value) =>')
    )
      logger.info(
        `\`typecheck\` fails for \`${setup}\`, because two parameters have no type. Change \`(name, value)\` to \`(name: string, value: unknown)\`.`,
      );
    const tsconfig = `${root}/tsconfig.json`;
    if (!needsTypes || !root.endsWith('-e2e')) continue;
    const own = compilerOptions(tree, tsconfig);
    const types = tree.exists(`${root}/playwright.config.mts`)
      ? '["node"]'
      : tree.exists(`${root}/src/support/global-setup.ts`)
        ? '["jest", "node"]'
        : undefined;
    if (own && !own.types && types)
      logger.info(
        `\`typecheck\` fails for \`${root}\`, because TypeScript 6 only includes the types that a project names. Add \`"types": ${types}\` to \`compilerOptions\` in \`${tsconfig}\`.`,
      );
  }
}

/** Undefined without the file, or when it can't be read. */
function compilerOptions(
  tree: Tree,
  path: string,
): CompilerOptions | undefined {
  const source = tree.read(path, 'utf8');
  if (!source) return undefined;
  try {
    return parseJson(source).compilerOptions ?? {};
  } catch {
    return undefined;
  }
}
