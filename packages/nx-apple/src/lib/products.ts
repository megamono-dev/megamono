import { readdir, readFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { forConfiguration } from './publish';
import { packageLibraries } from './xcode-packages';

/** The file names an Xcode container can build, by scheme and altogether. */
export interface XcodeProducts {
  schemes: Readonly<Record<string, readonly string[]>>;
  all: readonly string[];
  /** A build setting that puts them somewhere else. */
  movedBy?: string;
  /** Why the build of a scheme needs Xcode's build folder to run. */
  boundBy?: Readonly<Record<string, string>>;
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

/** An attribute of what a scheme's build action has. */
function inBuildAction(source: string, attribute: string): string[] {
  const action = /<BuildAction\b[\s\S]*?<\/BuildAction>/.exec(source)?.[0];
  return [
    ...new Set(
      [
        ...(action ?? '').matchAll(
          new RegExp(`\\b${attribute}\\s*=\\s*"([^"]+)"`, 'g'),
        ),
      ].map(([, value]) => unescapeXml(value)),
    ),
  ];
}

/** What a scheme's build action builds. Its test action has bundles too. */
export const parseSchemeProducts = (source: string): string[] =>
  inBuildAction(source, 'BuildableName').filter((name) => !isTest(name));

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
 * The xcodebuild argument that builds the products in another folder or with
 * other names, so that nobody knows where they are. An -xcconfig file can do
 * that too.
 */
export const movesProducts = (args: readonly string[]): string | undefined =>
  args
    .map((word) => word.split('=')[0])
    .find((word) =>
      new RegExp(
        `^(-(derivedDataPath|archivePath|configuration|xcconfig)|${FOLDER_SETTINGS}|CONFIGURATION|DSTROOT|(FULL_)?PRODUCT_NAME|(EXECUTABLE|WRAPPER)_NAME)$`,
      ).test(word),
    );

/** What `swift build` can be given without a change to where products go. */
const SWIFT_FLAGS = new Set([
  ...['-v', '--verbose', '--very-verbose', '--vv', '-q', '--quiet'],
  ...['--color-diagnostics', '--no-color-diagnostics', '--disable-sandbox'],
  ...['--build-tests', '--enable-all-traits', '--disable-default-traits'],
  ...['--static-swift-stdlib', '--no-static-swift-stdlib', '--skip-update'],
  ...['--force-resolved-versions', '--disable-automatic-resolution'],
  ...['--enable-code-coverage', '--disable-code-coverage'],
]);
const SWIFT_VALUES = new Set([
  ...['-j', '--jobs', '--traits', '--sanitize'],
  ...['-Xcc', '-Xcxx', '-Xlinker', '-Xswiftc'],
]);

/**
 * Which configuration `swift build` builds with these arguments. Everything
 * has to be known: SwiftPM has several ways to write an option, and an older
 * product of another configuration can be right beside the new one.
 */
export function swiftConfiguration(
  args: readonly string[],
  values: ReadonlySet<string> = SWIFT_VALUES,
): {
  configuration: 'debug' | 'release';
  unclear?: string;
} {
  let configuration: 'debug' | 'release' = 'debug';
  for (let index = 0; index < args.length; index++) {
    const word = args[index];
    const [, option, joined] = /^(--?[^=]+)(?:=(.*))?$/.exec(word) ?? [];
    const isConfiguration = option === '-c' || option === '--configuration';
    if (joined === undefined && SWIFT_FLAGS.has(word)) continue;
    if (!isConfiguration && !values.has(option))
      return { configuration, unclear: word };
    const value = joined ?? args[++index] ?? '';
    if (isConfiguration && (value === 'debug' || value === 'release'))
      configuration = value;
    // A shell could make something else of the other characters.
    else if (isConfiguration || !/^[\w@%+=:,./-]+$/.test(value))
      return { configuration, unclear: `${word} ${value}`.trim() };
  }
  return { configuration };
}

/** The processors that `swift build` is told to build for. */
export const swiftArchs = (args: readonly string[]) =>
  args.flatMap((word, index) =>
    /^--arch(?:=|$)/.test(word) ? [word.split('=')[1] ?? args[index + 1]] : [],
  );

/** Where an older `swift build` puts what it builds for several of those. */
export const SEVERAL_ARCHS = 'apple/Products';

/**
 * What `swift build` certainly builds with these arguments, even when it has
 * nothing to compile. `--arch` changes where that is, and still builds it all.
 * With several, only the newer build system uses a folder that's known here.
 */
export function swiftBuilds(
  args: readonly string[],
  files: readonly string[],
): string[] {
  const { configuration, unclear } = swiftConfiguration(
    args,
    new Set([...SWIFT_VALUES, '--arch']),
  );
  if (unclear) return [];
  const archs = swiftArchs(args);
  const built = forConfiguration(files, configuration);
  return archs.length > 1
    ? built.filter((file) => file.startsWith('out/Products/'))
    : // SwiftPM's older build system has a folder for each one.
      archs.flatMap((arch) =>
        built.map((file) => file.replace(/^\*-\*\//, `${arch}-*/`)),
      );
}

/** The folder that `swift build` is told to build in with these arguments. */
export function swiftFolder(args: readonly string[]): string | undefined {
  const index = args.findIndex((word) =>
    /^["']?--(?:scratch|build)-path(?:["']?$|=)/.test(word),
  );
  if (index < 0) return undefined;
  return /=(.*)/.exec(args[index])?.[1] ?? args[index + 1];
}

/** From a project, or from a workspace and the projects in it. */
export async function xcodeProducts(
  containers: readonly string[],
): Promise<XcodeProducts> {
  const schemes: Record<string, string[]> = {};
  const targets: Record<string, string[]> = {};
  const all = new Set<string>();
  const boundBy: Record<string, string> = {};
  const projects: [string, string][] = [];
  let movedBy: string | undefined;
  for (const container of containers) {
    const folder = join(container, 'xcshareddata/xcschemes');
    for (const file of await readdir(folder).catch(() => []))
      if (file.endsWith('.xcscheme')) {
        const scheme = basename(file, '.xcscheme');
        const source = await readFile(join(folder, file), 'utf8').catch(
          () => '',
        );
        schemes[scheme] ??= parseSchemeProducts(source);
        targets[scheme] ??= inBuildAction(
          // `xcodebuild build` leaves these out, such as tests.
          source.replace(
            /<BuildActionEntry\b[^>]*\bbuildForRunning\s*=\s*"NO"[\s\S]*?<\/BuildActionEntry>/g,
            '',
          ),
          'BlueprintIdentifier',
        );
      }
    const project = join(container, 'project.pbxproj');
    const source = await readFile(project, 'utf8').catch(() => '');
    projects.push([dirname(container), source]);
    for (const name of parsePbxProducts(source)) all.add(name);
    movedBy ??= new RegExp(`\\b(?:${FOLDER_SETTINGS})\\b(?=\\s*=)`).exec(
      source,
    )?.[0];
  }
  for (const [folder, source] of projects)
    Object.assign(boundBy, packageLibraries(folder, source, targets));
  return {
    schemes,
    all: [...all],
    ...(movedBy ? { movedBy } : {}),
    ...(Object.keys(boundBy).length > 0 ? { boundBy } : {}),
  };
}

/** The folder a tool builds in. Target names can't have a dot in them. */
export const toolFolder = (folder: string) => `${folder}/.build`;

/**
 * Products are named with patterns: `*` is any part of a name, `{a,b}` is one
 * of these, and `[*]` is a `*` that the name has itself.
 */
export const exact = (name: string) => name.replace(/[*?[{]/g, '[$&]');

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
  if (names.some(isLoose)) for (const file of BESIDE_A_TOOL) files.add(file);
  return [...files].sort();
}

/**
 * What Xcode adds to a configuration's name for every SDK except the Mac's, as
 * in Debug-iphonesimulator. A configuration can have a name like Debug-Staging.
 */
const SDKS = `-{${[
  ...['iphoneos', 'iphonesimulator', 'appletvos', 'appletvsimulator'],
  ...['watchos', 'watchsimulator', 'xros', 'xrsimulator'],
  ...['maccatalyst', 'driverkit'],
].join()}}`;

/** Where a configuration's products are, below DerivedData. */
export const xcodeProductFiles = (
  configuration: string,
  names: readonly string[],
): string[] =>
  names.flatMap((name) =>
    ['', SDKS].map(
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
    ['', SDKS].map(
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

/** Whether these are files of `swift build`, which has two configurations. */
export const isFromSwift = (products?: { files?: readonly string[] }) =>
  products?.files?.some((file) => /\{[cC]onfiguration\}/.test(file)) ?? false;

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
