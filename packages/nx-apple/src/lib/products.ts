import { readdir, readFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { forConfiguration } from './publish';

/** The file names an Xcode container can build, by scheme and altogether. */
export interface XcodeProducts {
  schemes: Readonly<Record<string, readonly string[]>>;
  all: readonly string[];
  /** A build setting that puts them somewhere else. */
  movedBy?: string;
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

const FOLDER_SETTINGS =
  'SYMROOT|BUILD_DIR|BUILD_ROOT|CONFIGURATION_BUILD_DIR|BUILT_PRODUCTS_DIR|TARGET_BUILD_DIR';

/**
 * The argument that builds the products in another folder or with other names,
 * so that nobody knows where they are. An -xcconfig file can do that too.
 */
export const movesProducts = (args: readonly string[]): string | undefined =>
  args
    .map((word) => word.split('=')[0])
    .find((word) =>
      new RegExp(
        `^(-(derivedDataPath|archivePath|configuration|xcconfig)|--(scratch-path|build-path|build-system|arch|triple|sdk|swift-sdk)|${FOLDER_SETTINGS}|CONFIGURATION|DSTROOT|(FULL_)?PRODUCT_NAME|(EXECUTABLE|WRAPPER)_NAME)$`,
      ).test(word),
    );

export const notStored = (folder: string, because: string | undefined) =>
  `Nx stored none of what this built, because ${because ? `of ${because}` : `there are no products in ${folder}`}. Set \`cache\` to false for this target, or a build from the cache leaves you without them.`;

/** From a project, or from a workspace and the projects in it. */
export async function xcodeProducts(
  containers: readonly string[],
): Promise<XcodeProducts> {
  const schemes: Record<string, string[]> = {};
  const all = new Set<string>();
  let movedBy: string | undefined;
  for (const container of containers) {
    const folder = join(container, 'xcshareddata/xcschemes');
    for (const file of await readdir(folder).catch(() => []))
      if (file.endsWith('.xcscheme'))
        schemes[basename(file, '.xcscheme')] ??= parseSchemeProducts(
          await readFile(join(folder, file), 'utf8').catch(() => ''),
        );
    const project = join(container, 'project.pbxproj');
    const source = await readFile(project, 'utf8').catch(() => '');
    for (const name of parsePbxProducts(source)) all.add(name);
    movedBy ??= new RegExp(`\\b(?:${FOLDER_SETTINGS})\\b(?=\\s*=)`).exec(
      source,
    )?.[0];
  }
  return { schemes, all: [...all], ...(movedBy ? { movedBy } : {}) };
}

/** The folder a tool builds in. Target names can't have a dot in them. */
export const toolFolder = (folder: string) => `${folder}/.build`;

/**
 * Products are named with patterns: `*` is any part of a name, and `[*]` is a
 * `*` that the name has itself.
 */
export const exact = (name: string) => name.replace(/[*?[]/g, '[$&]');

/** Nx reads outputs as globs, and a name can have brackets in it. */
export const literal = (path: string) =>
  path.replace(/[[\]{}()!*?+@|\\]/g, '?');
const asOutput = (pattern: string) =>
  pattern.replace(/\[.\]|[\]{}()!?+@|\\]/g, '?');

/** A name that's empty or a path would be a folder that isn't a product. */
const isName = (name: string) =>
  name.trim() !== '' && !/^\.{1,2}$/.test(name) && !/[\\/]/.test(name);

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
 * The finished products of an Xcode build: what the scheme says it builds or,
 * without its file, what the project does.
 */
export function xcodeProductNames(
  products: XcodeProducts | undefined,
  scheme: string,
): string[] {
  const named = products?.schemes[scheme]?.filter(isName) ?? [];
  const known = named.length > 0 ? named : (products?.all.filter(isName) ?? []);
  const names = known.length > 0 ? known : ANY_PRODUCT;
  // An app's name can differ between configurations, so any app matches.
  // Libraries go by name, because packages leave theirs in the same folder.
  const files = new Set(
    names.map((name) => {
      const extension = /\.([A-Za-z]+)$/.exec(name)?.[1];
      return !extension || ['a', 'dylib'].includes(extension)
        ? exact(name)
        : `*.${extension}`;
    }),
  );
  if (names.some(isLoose))
    // Dynamic products of Swift packages go in a folder of their own.
    for (const file of [...BESIDE_A_TOOL, 'PackageFrameworks']) files.add(file);
  return [...files].sort();
}

/** Where a configuration's products are, below DerivedData. */
export const xcodeProductFiles = (
  configuration: string,
  names: readonly string[],
): string[] =>
  // Every SDK except the Mac's adds its name, as in Debug-iphonesimulator.
  names.flatMap((name) =>
    ['', '-*'].map(
      (sdk) => `Build/Products/${exact(configuration)}${sdk}/${name}`,
    ),
  );

/** Those files as outputs, without the DerivedData around them. */
export function xcodeOutputs(
  derivedData: string,
  configuration: string,
  products: XcodeProducts | undefined,
  scheme: string,
): string[] {
  const folder = `{workspaceRoot}/${literal(derivedData)}/Build/Products`;
  return xcodeProductNames(products, scheme).flatMap((name) =>
    ['', '-*'].map(
      (sdk) => `${folder}/${configuration}${sdk}/${asOutput(name)}`,
    ),
  );
}

/** A configuration's folder. An Nx configuration can choose another. */
export const configurationFolder = (name: string, isOption = false) =>
  isOption && literal(name) === name
    ? '{options.configuration}'
    : literal(name);

/**
 * The finished products of `swift build` below its scratch folder, and what an
 * executable needs beside it to run.
 */
export function swiftProductFiles(
  { executables, staticLibraries }: SwiftProducts,
  host: string = process.platform,
): string[] {
  const windows = host === 'win32';
  const files = [
    ...executables
      .filter(isName)
      .map((name) => exact(windows ? `${name}.exe` : name)),
    ...staticLibraries
      .filter(isName)
      .map((name) => exact(windows ? `${name}.lib` : `lib${name}.a`)),
    ...(windows
      ? ['*.dll', '*.resources']
      : host === 'darwin'
        ? ['*.bundle', '*.framework', 'lib*.dylib']
        : ['*.resources', 'lib*.so']),
  ];
  // Swift's newer build system uses the first, and the older one the last,
  // which starts with a target triple such as arm64-apple-macosx.
  return [
    'out/Products/{Configuration}',
    ...(host === 'darwin' ? [] : ['out/Products/{Configuration}-*']),
    '*-*/{configuration}',
  ].flatMap((folder) => files.map((file) => `${folder}/${file}`));
}

/** Those files as outputs, without the scratch folder around them. */
export const swiftOutputs = (
  scratch: string,
  products: SwiftProducts,
  host: string = process.platform,
): string[] =>
  ['debug', 'release'].flatMap((configuration) =>
    forConfiguration(swiftProductFiles(products, host), configuration).map(
      (file) => `{workspaceRoot}/${literal(scratch)}/${asOutput(file)}`,
    ),
  );
