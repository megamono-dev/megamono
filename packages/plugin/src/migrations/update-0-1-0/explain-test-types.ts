import {
  getProjects,
  logger,
  parseJson,
  readNxJson,
  type ProjectConfiguration,
  type Tree,
} from '@nx/devkit';
import { posix } from 'node:path';
import semver = require('semver');
import { workspaceDependencyVersion } from '../../lib/workspace-compatibility';

interface CompilerOptions {
  readonly strict?: boolean;
  readonly noImplicitAny?: boolean;
  readonly types?: readonly string[];
}

interface TsConfig {
  readonly extends?: string | readonly string[];
  readonly files?: readonly string[];
  readonly include?: readonly string[];
  readonly compilerOptions?: CompilerOptions;
}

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
    const options = path && compilerOptions(tree, path);
    if (!options) continue;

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
      const config = readConfig(tree, path);
      if (!config) return false;
      const { files, include } = config;
      // One with an empty `files` only points to the others.
      return files || include ? !!(files?.length || include?.length) : true;
    });
}

/** With what the file extends. Undefined when part of that isn't in the tree. */
function compilerOptions(
  tree: Tree,
  path: string,
  seen: readonly string[] = [],
): CompilerOptions | undefined {
  const config = readConfig(tree, path);
  if (!config || seen.includes(path)) return undefined;
  let options: CompilerOptions = {};
  for (const name of [config.extends ?? []].flat()) {
    if (!name.startsWith('.')) return undefined;
    const target = posix.join(posix.dirname(path), name);
    const inherited = compilerOptions(
      tree,
      target.endsWith('.json') ? target : `${target}.json`,
      [...seen, path],
    );
    if (!inherited) return undefined;
    options = { ...options, ...inherited };
  }
  return { ...options, ...config.compilerOptions };
}

/** Undefined without the file, or when it can't be read. */
function readConfig(tree: Tree, path: string): TsConfig | undefined {
  const source = tree.read(path, 'utf8');
  if (!source) return undefined;
  try {
    return parseJson<TsConfig>(source);
  } catch {
    return undefined;
  }
}
