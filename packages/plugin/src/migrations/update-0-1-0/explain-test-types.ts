import {
  getProjects,
  logger,
  readNxJson,
  type ProjectConfiguration,
  type Tree,
} from '@nx/devkit';
import semver = require('semver');
import { compilerOptions, readTsConfig } from '../../lib/tsconfig';
import { workspaceDependencyVersion } from '../../lib/workspace-compatibility';

/**
 * From 0.1.0-next.0 or 0.1.0-next.1. The tests of new apps now have the types
 * that they need. An upgrade never edits a repository's projects, so this only
 * says what to change in the ones that are already there. It says nothing about
 * tests that Megamono didn't make, or about settings that it can't read.
 */
export default async function explainTestTypes(tree: Tree): Promise<void> {
  const version = workspaceDependencyVersion(tree, 'typescript');
  // It checks strictly by default, and only includes the `types` that are set.
  const typescript6 = (semver.coerce(version)?.major ?? 0) >= 6;
  const inferred = infersTypecheck(tree);
  for (const project of getProjects(tree).values()) {
    if (!inferred && !project.targets?.typecheck) continue;
    const path = testConfig(tree, project.root);
    if (!path) continue;
    const { options, complete } = compilerOptions(tree, path);
    if (!complete) continue;

    const setup = `${project.root}/src/test-setup.ts`;
    if (
      (options.noImplicitAny ?? options.strict ?? typescript6) &&
      tree.read(setup, 'utf8')?.includes('defineGlobal = (name, value) =>')
    )
      logger.info(
        `Two parameters in \`${setup}\` have no type, which TypeScript refuses in a strict project. Change \`(name, value)\` to \`(name: string, value: unknown)\`.`,
      );

    const needed = e2eTypes(tree, project);
    const { types } = options;
    if (types ? types.includes('*') : !typescript6) continue;
    const missing = needed.filter((name) => !types?.includes(name));
    if (missing.length > 0)
      logger.info(
        `The tests in \`${project.root}\` use types that \`${path}\` doesn't include: ${missing.map((name) => `\`${name}\``).join(' and ')}. Set \`"types": ${JSON.stringify([...(types ?? []), ...missing]).replaceAll(',', ', ')}\` in its \`compilerOptions\`.`,
      );
  }
}

/** With Nx's TypeScript plugin, `typecheck` is in no project's own settings. */
function infersTypecheck(tree: Tree): boolean {
  return (readNxJson(tree)?.plugins ?? []).some((entry) =>
    typeof entry === 'string'
      ? entry === '@nx/js/typescript'
      : entry.plugin === '@nx/js/typescript' &&
        (entry.options as { typecheck?: unknown } | undefined)?.typecheck !==
          false,
  );
}

/** What the e2e tests that Megamono made use. Empty for any other project. */
function e2eTypes(
  tree: Tree,
  { root }: ProjectConfiguration,
): readonly string[] {
  if (!root.endsWith('-e2e')) return [];
  const has = (file: string, text: RegExp) =>
    text.test(tree.read(`${root}/${file}`, 'utf8') ?? '');
  if (has('playwright.config.mts', /^const port = process\.env\b/m))
    return ['node'];
  return has('jest.config.cjs', /^const swcJestConfig = /m)
    ? ['jest', 'node']
    : [];
}

/** The project's tsconfig that includes its tests, or undefined. */
function testConfig(tree: Tree, root: string): string | undefined {
  return ['tsconfig.spec.json', 'tsconfig.e2e.json', 'tsconfig.json']
    .map((name) => `${root}/${name}`)
    .find((path) => {
      const config = readTsConfig(tree, path);
      if (!config) return false;
      const { files, include } = config;
      // One with an empty `files` only points to the others.
      return files || include ? !!(files?.length || include?.length) : true;
    });
}
