import { parseJson, readNxJson, type Tree } from '@nx/devkit';
import { posix } from 'node:path';

export interface CompilerOptions {
  readonly strict?: boolean;
  readonly noImplicitAny?: boolean;
  readonly skipLibCheck?: boolean;
  readonly module?: string;
  readonly moduleResolution?: string;
  readonly lib?: readonly string[];
  readonly types?: readonly string[];
}

export interface TsConfig {
  readonly extends?: string | readonly string[];
  readonly files?: readonly string[];
  readonly include?: readonly string[];
  readonly compilerOptions?: CompilerOptions;
}

export interface InheritedOptions {
  /** Only what is certain: nothing that an unread file could override. */
  readonly options: CompilerOptions;
  /** False when part of what the file extends isn't in the tree. */
  readonly complete: boolean;
}

/** With Nx's TypeScript plugin, `typecheck` is in no project's own settings. */
export function infersTypecheck(tree: Tree): boolean {
  return (readNxJson(tree)?.plugins ?? []).some((entry) =>
    typeof entry === 'string'
      ? entry === '@nx/js/typescript'
      : entry.plugin === '@nx/js/typescript' &&
        (entry.options as { typecheck?: unknown } | undefined)?.typecheck !==
          false,
  );
}

/** Undefined without the file, or when it can't be read. */
export function readTsConfig(tree: Tree, path: string): TsConfig | undefined {
  const source = tree.read(path, 'utf8');
  if (!source) return undefined;
  try {
    return parseJson<TsConfig>(source);
  } catch {
    return undefined;
  }
}

/** A tsconfig's options, with those of the files that it extends. */
export function compilerOptions(
  tree: Tree,
  path: string,
  seen: readonly string[] = [],
): InheritedOptions {
  const config = readTsConfig(tree, path);
  if (!config || seen.includes(path)) return { options: {}, complete: false };
  let options: CompilerOptions = {};
  let complete = true;
  for (const name of [config.extends ?? []].flat()) {
    const target = posix.join(posix.dirname(path), name);
    const inherited = name.startsWith('.')
      ? compilerOptions(
          tree,
          target.endsWith('.json') ? target : `${target}.json`,
          [...seen, path],
        )
      : { options: {}, complete: false };
    options = inherited.complete
      ? { ...options, ...inherited.options }
      : inherited.options;
    complete &&= inherited.complete;
  }
  return { options: { ...options, ...config.compilerOptions }, complete };
}

/**
 * The `lib` that adds the browser's types to a tsconfig and takes nothing away.
 * Undefined when no `lib` is set: for every target, TypeScript's own default
 * has the browser's types, and naming a `lib` would replace it.
 */
export function browserLib(tree: Tree, path: string): string[] | undefined {
  const { options, complete } = compilerOptions(tree, path);
  if (!options.lib && complete) return undefined;
  // A package can set one that isn't in the tree. ESNext has every version's.
  const lib = options.lib ?? ['ESNext'];
  const included = new Set(lib.map((name) => name.toLowerCase()));
  return [
    ...lib,
    ...['DOM', 'DOM.Iterable'].filter(
      (name) => !included.has(name.toLowerCase()),
    ),
  ];
}
