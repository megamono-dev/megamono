import { readdir, readFile } from 'node:fs/promises';
import { basename, join } from 'node:path';

/** The file names an Xcode container can build, by scheme and altogether. */
export interface XcodeProducts {
  schemes: Readonly<Record<string, readonly string[]>>;
  all: readonly string[];
}

export interface SwiftProducts {
  executables: readonly string[];
  staticLibraries: readonly string[];
}

const isTest = (name: string) => /\.(?:xc|oc)test$/.test(name);
const unescapeXml = (value: string) =>
  value
    .replaceAll('&quot;', '"')
    .replaceAll('&apos;', "'")
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&amp;', '&');

/** What a scheme's build action builds. Its test action has bundles too. */
export function parseSchemeProducts(source: string): string[] {
  const action = /<BuildAction\b[\s\S]*?<\/BuildAction>/.exec(source)?.[0];
  return [
    ...new Set(
      [...(action ?? '').matchAll(/\bBuildableName\s*=\s*"([^"]+)"/g)].map(
        ([, name]) => unescapeXml(name),
      ),
    ),
  ].filter((name) => !isTest(name));
}

/** Every product that a project's targets build. */
export function parsePbxProducts(source: string): string[] {
  return [
    ...new Set(
      [...source.matchAll(/\{[^{}]*\bisa\s*=\s*PBXFileReference;[^{}]*\}/g)]
        .map(([reference]) => reference)
        .filter((reference) =>
          /\bsourceTree\s*=\s*"?BUILT_PRODUCTS_DIR"?\s*;/.test(reference),
        )
        .flatMap(
          (reference) =>
            /\bpath\s*=\s*(?:"((?:\\.|[^"\\])*)"|([^;]+?))\s*;/
              .exec(reference)
              ?.slice(1)
              .filter(Boolean) ?? [],
        )
        .map((name) => name.replaceAll('\\"', '"')),
    ),
  ].filter((name) => !isTest(name));
}

/** From a project, or from a workspace and the projects in it. */
export async function xcodeProducts(
  containers: readonly string[],
): Promise<XcodeProducts> {
  const schemes: Record<string, string[]> = {};
  const all = new Set<string>();
  for (const container of containers) {
    const folder = join(container, 'xcshareddata/xcschemes');
    for (const file of await readdir(folder).catch(() => []))
      if (file.endsWith('.xcscheme'))
        schemes[basename(file, '.xcscheme')] ??= parseSchemeProducts(
          await readFile(join(folder, file), 'utf8').catch(() => ''),
        );
    const project = join(container, 'project.pbxproj');
    for (const name of parsePbxProducts(
      await readFile(project, 'utf8').catch(() => ''),
    ))
      all.add(name);
  }
  return { schemes, all: [...all] };
}

/** Nx reads outputs as globs, and a name can have brackets in it. */
export const literal = (path: string) =>
  path.replace(/[[\]{}()!*?+@|\\]/g, '?');

/**
 * What a command-line tool or a dynamic library needs beside it to run. An app
 * holds its own copies.
 */
const BESIDE_A_TOOL = ['*.bundle', '*.framework', '*.dylib'];
const isLoose = (name: string) =>
  !/\.(?:a|app|appex|bundle|framework|xpc)$/.test(name);

/** For a project whose products can't be read. */
const ANY_PRODUCT = ['any.app', 'any.appex', 'any.framework', 'any.xpc'];

/**
 * The finished products of an Xcode build, without the DerivedData around them:
 * what the scheme says it builds or, without its file, what the project does.
 */
export function xcodeOutputs(
  derivedData: string,
  configuration: string,
  products: XcodeProducts | undefined,
  scheme: string,
): string[] {
  const named = products?.schemes[scheme] ?? [];
  const known = named.length > 0 ? named : (products?.all ?? []);
  const names = known.length > 0 ? known : ANY_PRODUCT;
  // An app's name can differ between configurations, so any app matches.
  // Libraries go by name, because packages leave theirs in the same folder.
  const files = new Set(
    names.map((name) => {
      const extension = /\.([A-Za-z]+)$/.exec(name)?.[1];
      return !extension || ['a', 'dylib'].includes(extension)
        ? literal(name)
        : `*.${extension}`;
    }),
  );
  if (names.some(isLoose))
    // Dynamic products of Swift packages go in a folder of their own.
    for (const file of [...BESIDE_A_TOOL, 'PackageFrameworks']) files.add(file);
  const folder = `{workspaceRoot}/${literal(derivedData)}/Build/Products`;
  // Every SDK except the Mac's adds its name, as in Debug-iphonesimulator.
  return [...files]
    .sort()
    .flatMap((file) => [
      `${folder}/${configuration}/${file}`,
      `${folder}/${configuration}-*/${file}`,
    ]);
}

/** A configuration's folder. An Nx configuration can choose another. */
export const configurationFolder = (name: string, isOption = false) =>
  isOption && literal(name) === name
    ? '{options.configuration}'
    : literal(name);

/**
 * The finished products of `swift build`, without the scratch folder around
 * them, and what an executable needs beside it to run.
 */
export function swiftOutputs(
  scratch: string,
  { executables, staticLibraries }: SwiftProducts,
  host: string = process.platform,
): string[] {
  const windows = host === 'win32';
  const files = [
    ...executables.map((name) => literal(windows ? `${name}.exe` : name)),
    ...staticLibraries.map((name) =>
      literal(windows ? `${name}.lib` : `lib${name}.a`),
    ),
    ...(windows
      ? ['*.dll', '*.resources']
      : host === 'darwin'
        ? ['*.bundle', '*.framework', 'lib*.dylib']
        : ['*.resources', 'lib*.so']),
  ];
  const folder = `{workspaceRoot}/${literal(scratch)}`;
  // Swift's newer build system uses the first, and the older one the last.
  return [
    'out/Products/Debug',
    ...(host === 'darwin' ? [] : ['out/Products/Debug-*']),
    '*/debug',
  ].flatMap((products) => files.map((file) => `${folder}/${products}/${file}`));
}
