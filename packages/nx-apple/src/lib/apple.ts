import {
  DependencyType,
  normalizePath,
  validateDependency,
  type CreateDependencies,
  type CreateNodes,
  type NxJsonConfiguration,
  type ProjectConfiguration,
  type RawProjectGraphDependency,
  type TargetConfiguration,
} from '@nx/devkit';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
} from 'node:path';
import { promisify } from 'node:util';
import { inferAppTypeTags, workspaceFiles } from './app-type';
import { parseJsonSource } from './json-source';
import {
  configurationFolder,
  literal,
  movesProducts,
  swiftOutputs,
  swiftProductFiles,
  toolFolder,
  xcodeOutputs,
  xcodeProductFiles,
  xcodeProductNames,
  xcodeProducts,
  type SwiftProducts,
  type XcodeProducts,
} from './products';
import { NEVER_THE_SAME } from './outputs';
import { cachedBy, ownBuildReason } from './own-build';
import {
  PROJECT_NOTES_METADATA_KEY,
  type ProjectNotesMetadata,
} from './project-notes';
import type { PublishedProducts } from './publish';

import {
  APPLE_PLATFORM_PROFILES,
  appleSdkPlatform,
  validateAppleApplicationConfiguration,
  type AppleApplicationConfiguration,
  type ApplePlatform,
} from './platforms';

const execFileAsync = promisify(execFile);

export interface ApplePluginOptions {
  scheme?: string;
  configuration?: string;
  destination?: string;
  derivedDataPath?: string;
  scope?: string;
  buildTargetName?: string;
  testTargetName?: string;
  lintTargetName?: string;
  archiveTargetName?: string;
  deployTargetName?: string;
  fastlaneLane?: string;
  fastlanePlatform?: string;
  /**
   * Extra xcodebuild arguments for the default targets, by action. They go
   * just before the action. Named targets set their own.
   */
  xcodebuildArgs?: Partial<Record<XcodeAction, readonly string[]>>;
  targets?: Readonly<Record<string, AppleNamedTargetOptions>>;
}

export type XcodeAction = 'build' | 'test' | 'archive';

export interface AppleNamedTargetOptions {
  action: 'build' | 'test' | 'archive' | 'deploy';
  scheme: string;
  project?: string;
  configuration?: string;
  destination?: string;
  derivedDataPath?: string;
  fastlaneLane?: string;
  fastlanePlatform?: string;
  /** Extra xcodebuild arguments for this target, just before the action. */
  xcodebuildArgs?: readonly string[];
  dependsOn?: readonly string[];
}

export interface SwiftPackageDump {
  name: string;
  dependencies?: Array<{
    fileSystem?: Array<{ identity?: string; path: string }>;
  }>;
  targets?: Array<{ name: string; type: string }>;
  products?: Array<{
    name: string;
    targets?: string[];
    type: Record<string, unknown>;
  }>;
}

export type SwiftPackageDumpRunner = (
  packageRoot: string,
) => Promise<SwiftPackageDump>;

export interface AppleDiagnostic {
  manifest: string;
  message: string;
}

export interface ApplePreflightDiagnostic {
  severity: 'error' | 'warning';
  code: string;
  message: string;
  path: string;
}

export interface AppleRequiredTool {
  executable: string;
  reason: string;
}

export interface AppleManifestRecord {
  manifest: string;
  root: string;
  kind: 'workspace' | 'project' | 'package';
  name: string;
  localPaths: string[];
  application: boolean;
  schemes: string[];
  swiftLint: boolean;
  selected: boolean;
  diagnostics?: AppleDiagnostic[];
  appleConfiguration?: AppleApplicationConfiguration;
  /** What the project or workspace can build. */
  xcodeProducts?: XcodeProducts;
  /** What the Swift package builds. */
  swiftProducts?: SwiftProducts;
}

const PROJECT_PREFLIGHT_METADATA_KEY = 'megamono:preflight';

let diagnostics: AppleDiagnostic[] = [];
let lastRecords:
  { workspaceRoot: string; records: AppleManifestRecord[] } | undefined;

export function getAppleDiagnostics(): readonly AppleDiagnostic[] {
  return diagnostics;
}

function workspacePath(workspaceRoot: string, path: string): string {
  return normalizePath(relative(workspaceRoot, path)) || '.';
}

function quote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

function command(parts: readonly string[]): string {
  return parts.map(quote).join(' ');
}

/**
 * SwiftLint 0.56 removed `--path`, and earlier versions take the folder this way
 * too. It runs at the root of the repository, so a config there still applies
 * under the project's own.
 */
function swiftLintCommand(root: string): string {
  return command(['swiftlint', 'lint', '--strict', root]);
}

function manifestKind(path: string): AppleManifestRecord['kind'] {
  if (path.endsWith('contents.xcworkspacedata')) return 'workspace';
  if (path.endsWith('project.pbxproj')) return 'project';
  return 'package';
}

function manifestRoot(path: string, kind: AppleManifestRecord['kind']): string {
  if (kind === 'workspace' || kind === 'project') return dirname(dirname(path));
  return dirname(path);
}

function manifestName(path: string, kind: AppleManifestRecord['kind']): string {
  if (kind === 'workspace') return basename(dirname(path), '.xcworkspace');
  if (kind === 'project') return basename(dirname(path), '.xcodeproj');
  return basename(dirname(path));
}

async function sharedSchemes(manifest: string): Promise<string[]> {
  const schemeRoot = resolve(dirname(manifest), 'xcshareddata/xcschemes');
  try {
    const entries = await readdir(schemeRoot, { withFileTypes: true });
    return entries
      .filter((entry) => entry.isFile() && entry.name.endsWith('.xcscheme'))
      .map((entry) => basename(entry.name, '.xcscheme'))
      .sort();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
}

function hasSwiftLintConfig(root: string): boolean {
  return (
    existsSync(resolve(root, '.swiftlint.yml')) ||
    existsSync(resolve(root, '.swiftlint.yaml'))
  );
}

function unquotePbxValue(value: string): string {
  const trimmed = value.trim();
  if (!trimmed.startsWith('"') || !trimmed.endsWith('"')) return trimmed;
  return trimmed.slice(1, -1).replaceAll('\\"', '"').replaceAll('\\\\', '\\');
}

export function parsePbxLocalPackagePaths(source: string): string[] {
  const section = source.match(
    /\/\* Begin XCLocalSwiftPackageReference section \*\/([\s\S]*?)\/\* End XCLocalSwiftPackageReference section \*\//,
  )?.[1];
  if (!section) return [];
  return [
    ...new Set(
      [...section.matchAll(/\brelativePath\s*=\s*("(?:\\.|[^"])*"|[^;]+);/g)]
        .map((match) => unquotePbxValue(match[1]))
        .filter(Boolean),
    ),
  ].sort();
}

/** The first section that begins and never ends, which is a damaged file. */
function unclosedPbxSection(source: string): string | undefined {
  return [...source.matchAll(/^\/\* Begin (\w+) section \*\//gm)]
    .map(([, section]) => section)
    .find((section) => !source.includes(`/* End ${section} section */`));
}

export function parseWorkspaceProjectPaths(source: string): string[] {
  return [
    ...new Set(
      [...source.matchAll(/\blocation\s*=\s*"([^"]+)"/g)]
        .map((match) => match[1].replace(/^(?:group|container|self):/, ''))
        .filter((path) => path.endsWith('.xcodeproj')),
    ),
  ].sort();
}

export function swiftPackageDumpArguments(
  packageRoot: string,
  cacheRoot: string,
): readonly string[] {
  return [
    'package',
    '--cache-path',
    join(cacheRoot, 'cache'),
    '--config-path',
    join(cacheRoot, 'config'),
    '--security-path',
    join(cacheRoot, 'security'),
    '--scratch-path',
    join(cacheRoot, 'scratch'),
    'dump-package',
    '--package-path',
    packageRoot,
  ];
}

const errorMessage = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

/**
 * The one line that says why swift can't read a package. It prints the
 * compiler's whole command first and the lines of the file last, and what goes
 * wrong is in between.
 */
function swiftProblem(error: unknown, packageRoot: string): string {
  const lines = errorMessage(error)
    // Node repeats the command that it ran before what it printed.
    .replace(/^Command failed: .*\n(?=\s*\S)/, '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('error: invalid manifests at '));
  const compiler = lines
    .map((line) =>
      /(?:^|\/)(Package[^/]*\.swift:\d+:\d+: error: .+)/.exec(line),
    )
    .find((match) => match !== null);
  if (compiler) return compiler[1];
  const start = Math.max(
    lines.findIndex((line) => /^(?:[\w-]+: )?error: /.test(line)),
    0,
  );
  const [first = '', next = ''] = lines.slice(start);
  // Without a compiler error, the line after the command says what's wrong.
  const reason = first.replace(/ \(compiled with: .*\)$/, `: ${next}`);
  return (
    reason
      // What the package itself printed can be anything.
      .replace(/((?:Fatal error|(?:Precondition|Assertion) failed)): .*/, '$1')
      .replaceAll(`${packageRoot}/`, '')
      // These differ on each run.
      .replaceAll(
        /(?:\/[^\s'"/]+)*\/(?:TemporaryDirectory\.|megamono-swiftpm\/)[^\s'"]*/g,
        'a temporary file',
      )
  );
}

function boundedDiagnostic(message: string): string {
  return message.length <= 800 ? message : `${message.slice(0, 797)}...`;
}

async function dumpSwiftPackage(
  packageRoot: string,
): Promise<SwiftPackageDump> {
  const cacheRoot = join(
    tmpdir(),
    'megamono-swiftpm',
    createHash('sha256').update(packageRoot).digest('hex').slice(0, 16),
  );
  await Promise.all(
    ['cache', 'config', 'security', 'scratch'].map((name) =>
      mkdir(join(cacheRoot, name), { recursive: true }),
    ),
  );
  const { stdout } = await execFileAsync(
    'swift',
    swiftPackageDumpArguments(packageRoot, cacheRoot),
    { encoding: 'utf8', maxBuffer: 10 * 1024 * 1024 },
  );
  return JSON.parse(stdout) as SwiftPackageDump;
}

function swiftLocalPaths(dump: SwiftPackageDump): string[] {
  return [
    ...new Set(
      (dump.dependencies ?? []).flatMap((dependency) =>
        (dependency.fileSystem ?? []).map(({ path }) => path),
      ),
    ),
  ].sort();
}

function isSwiftApplication(dump: SwiftPackageDump): boolean {
  return (dump.targets ?? []).some(({ type }) =>
    ['executable', 'macro', 'plugin'].includes(type),
  );
}

/**
 * SwiftPM makes an executable for each executable target, even one without a
 * product. It leaves a dynamic library beside them, and has no file for a
 * library that only other packages use.
 */
function swiftProducts({
  products = [],
  targets = [],
}: SwiftPackageDump): SwiftProducts {
  const declared = products.filter(({ type }) => 'executable' in type);
  const covered = new Set(declared.flatMap(({ targets = [] }) => targets));
  const executables = [
    ...declared,
    ...targets.filter(
      ({ name, type }) => type === 'executable' && !covered.has(name),
    ),
  ].map(({ name }) => name);
  return {
    executables: executables.sort(),
    staticLibraries: products
      .filter(
        ({ type: { library } }) =>
          Array.isArray(library) && !library.includes('dynamic'),
      )
      .map(({ name }) => name)
      .sort(),
  };
}

const precedence: Record<AppleManifestRecord['kind'], number> = {
  workspace: 0,
  project: 1,
  package: 2,
};

function isEmbeddedProjectWorkspace(path: string): boolean {
  return /(?:^|\/)[^/]+\.xcodeproj\/project\.xcworkspace\/contents\.xcworkspacedata$/.test(
    normalizePath(path),
  );
}

export async function collectAppleManifests(
  configFiles: readonly string[],
  workspaceRoot: string,
  runner: SwiftPackageDumpRunner = dumpSwiftPackage,
): Promise<{
  records: AppleManifestRecord[];
  diagnostics: AppleDiagnostic[];
}> {
  const records: AppleManifestRecord[] = [];
  const collectedDiagnostics: AppleDiagnostic[] = [];
  for (const file of [...configFiles]
    .filter(
      (path) =>
        !isEmbeddedProjectWorkspace(path) &&
        !path.endsWith('megamono.apple.json'),
    )
    .sort()) {
    const manifest = resolve(workspaceRoot, file);
    const kind = manifestKind(manifest);
    const root = manifestRoot(manifest, kind);
    let name = manifestName(manifest, kind);
    let localPaths: string[] = [];
    let application = kind !== 'package';
    let schemes: string[] = [];
    let appleConfiguration: AppleApplicationConfiguration | undefined;
    let builds: Pick<AppleManifestRecord, 'xcodeProducts' | 'swiftProducts'> =
      {};
    const recordDiagnostics: AppleDiagnostic[] = [];
    // The file that a failure is about.
    let reading = manifest;
    try {
      if (kind === 'package') {
        const dump = await runner(root);
        name = dump.name;
        localPaths = swiftLocalPaths(dump).map((path) => resolve(root, path));
        application = isSwiftApplication(dump);
        builds = { swiftProducts: swiftProducts(dump) };
      } else {
        const source = await readFile(manifest, 'utf8');
        schemes = await sharedSchemes(manifest);
        const applicationConfig = resolve(root, 'megamono.apple.json');
        if (existsSync(applicationConfig)) {
          reading = applicationConfig;
          appleConfiguration = validateAppleApplicationConfiguration(
            parseJsonSource(
              await readFile(applicationConfig, 'utf8'),
              'megamono.apple.json',
            ),
          );
          for (const scheme of Object.values(appleConfiguration.schemes)) {
            if (!schemes.includes(scheme))
              throw new Error(
                `megamono.apple.json references missing shared scheme ${scheme}.`,
              );
          }
          reading = manifest;
        } else if (kind === 'project' && schemes.length === 1) {
          // Existing single-SDK applications can be inferred without a Megamono
          // manifest. Ambiguous portfolios retain their explicit scheme contract.
          const sdks = [
            ...new Set(
              [...source.matchAll(/\bSDKROOT\s*=\s*"?([a-z]+)"?\s*;/g)].map(
                (match) => match[1],
              ),
            ),
          ];
          const profile = Object.entries(APPLE_PLATFORM_PROFILES).find(
            ([, value]) => sdks.length === 1 && value.sdk === sdks[0],
          );
          if (profile && profile[0] !== 'macos') {
            const platform = profile[0] as ApplePlatform;
            const minimum =
              source.match(
                new RegExp(
                  `\\b${profile[1].deploymentKey}\\s*=\\s*"?([0-9.]+)`,
                ),
              )?.[1] ?? profile[1].deploymentTarget;
            appleConfiguration = {
              schemaVersion: 1,
              platforms: [platform],
              targetLayout: 'multiplatform',
              deviceFamily: /TARGETED_DEVICE_FAMILY\s*=\s*"?2"?\s*;/.test(
                source,
              )
                ? 'ipad'
                : 'universal',
              deploymentTargets: { [appleSdkPlatform(platform)]: minimum },
              schemes: { [platform]: schemes[0] },
            };
          }
        }
        if (kind === 'project') {
          const unclosed = unclosedPbxSection(source);
          const damage = unclosed
            ? `has no end for its ${unclosed} section, so part of it may be missing`
            : /\bisa\s*=\s*PBXProject\s*;/.test(source)
              ? undefined
              : 'does not contain a PBXProject object';
          if (damage) {
            const diagnostic = {
              manifest,
              message: `Malformed Xcode project file: ${manifest} ${damage}.`,
            };
            collectedDiagnostics.push(diagnostic);
            recordDiagnostics.push(diagnostic);
          }
          localPaths = parsePbxLocalPackagePaths(source).map((path) =>
            resolve(root, path),
          );
        } else {
          localPaths = parseWorkspaceProjectPaths(source).map((path) =>
            resolve(root, path),
          );
        }
        builds = {
          xcodeProducts: await xcodeProducts([
            dirname(manifest),
            ...localPaths.filter((path) => path.endsWith('.xcodeproj')),
          ]),
        };
      }
    } catch (error) {
      if (kind !== 'package') {
        schemes = [];
        appleConfiguration = undefined;
      }
      const diagnostic = {
        manifest: reading,
        message: `${kind === 'package' ? 'swift package dump-package' : 'Apple manifest parsing'} failed for ${reading}: ${boundedDiagnostic(kind === 'package' ? swiftProblem(error, root) : errorMessage(error))}`,
      };
      collectedDiagnostics.push(diagnostic);
      recordDiagnostics.push(diagnostic);
    }
    records.push({
      manifest: workspacePath(workspaceRoot, manifest),
      root: workspacePath(workspaceRoot, root),
      kind,
      name,
      localPaths,
      application,
      schemes,
      swiftLint: hasSwiftLintConfig(root),
      selected: false,
      ...(appleConfiguration ? { appleConfiguration } : {}),
      ...builds,
      diagnostics: recordDiagnostics,
    });
  }

  const recordsByRoot = new Map<string, AppleManifestRecord[]>();
  for (const record of records) {
    const siblings = recordsByRoot.get(record.root) ?? [];
    siblings.push(record);
    recordsByRoot.set(record.root, siblings);
  }
  for (const siblings of recordsByRoot.values()) {
    siblings.sort(
      (left, right) =>
        precedence[left.kind] - precedence[right.kind] ||
        left.manifest.localeCompare(right.manifest),
    );
    siblings[0].selected = true;
  }
  return { records, diagnostics: collectedDiagnostics };
}

function schemeDiagnostic(
  record: AppleManifestRecord,
  options: ApplePluginOptions,
): AppleDiagnostic | undefined {
  if (
    record.kind === 'package' ||
    record.appleConfiguration ||
    // What went wrong there is why no scheme is known.
    record.diagnostics?.length ||
    options.scheme ||
    applicableNamedTargets(record, options).length > 0 ||
    record.schemes.length === 1
  )
    return undefined;
  const reason =
    record.schemes.length > 1
      ? `Multiple shared Xcode schemes were detected for ${record.name}: ${record.schemes.join(', ')}.`
      : `No shared Xcode scheme was detected for ${record.name}.`;
  return {
    manifest: record.manifest,
    message: `${reason} Build, test, and archive targets were omitted; configure scheme in nx.json.`,
  };
}

function applicableNamedTargets(
  record: AppleManifestRecord,
  options: ApplePluginOptions,
): Array<readonly [string, AppleNamedTargetOptions]> {
  return Object.entries(options.targets ?? {})
    .filter(([, target]) =>
      target.project
        ? [record.name, record.root, record.manifest].includes(target.project)
        : true,
    )
    .sort(([left], [right]) => left.localeCompare(right));
}

const XCODE_ACTIONS: readonly string[] = ['build', 'test', 'archive'];

/** Options come from nx.json, so nothing has checked their types yet. */
function isArgumentList(value: unknown): value is readonly string[] {
  return (
    Array.isArray(value) &&
    value.every((entry) => typeof entry === 'string' && entry !== '')
  );
}

function xcodebuildArgsProblem(
  options: ApplePluginOptions,
): string | undefined {
  const byAction: unknown = options.xcodebuildArgs;
  if (byAction === undefined) return undefined;
  if (!byAction || typeof byAction !== 'object' || Array.isArray(byAction))
    return 'xcodebuildArgs must map build, test or archive to a list of arguments.';
  for (const [action, args] of Object.entries(byAction)) {
    if (!XCODE_ACTIONS.includes(action))
      return `xcodebuildArgs has no action named ${action}; use build, test or archive.`;
    if (!isArgumentList(args))
      return `xcodebuildArgs.${action} must be a list of non-empty strings, one per argument.`;
  }
  return undefined;
}

function namedXcodebuildArgsProblem(
  name: string,
  target: AppleNamedTargetOptions,
): string | undefined {
  if (target.xcodebuildArgs === undefined) return undefined;
  if (target.action === 'deploy')
    return `Named Apple deploy target ${name} runs Fastlane, so it can't use xcodebuildArgs.`;
  if (!isArgumentList(target.xcodebuildArgs))
    return `Named Apple target ${name} needs xcodebuildArgs to be a list of non-empty strings, one per argument.`;
  return undefined;
}

function namedTargetDiagnostics(
  record: AppleManifestRecord,
  options: ApplePluginOptions,
): ApplePreflightDiagnostic[] {
  const defaultNames = new Set([
    options.buildTargetName ?? 'build',
    options.testTargetName ?? 'test',
    options.archiveTargetName ?? 'archive',
    options.deployTargetName ?? 'deploy',
    options.lintTargetName ?? 'lint',
  ]);
  return applicableNamedTargets(record, options).flatMap(([name, target]) => {
    const argsProblem = namedXcodebuildArgsProblem(name, target);
    const messages = [
      ...(!/^[a-z0-9][a-z0-9:_-]*$/.test(name)
        ? [`Named Apple target ${name} is not a valid Nx target name.`]
        : []),
      ...(defaultNames.has(name)
        ? [`Named Apple target ${name} collides with a default target name.`]
        : []),
      ...(record.schemes.length > 0 && !record.schemes.includes(target.scheme)
        ? [
            `Named Apple target ${name} selects unknown scheme ${target.scheme}; detected: ${record.schemes.join(', ')}.`,
          ]
        : []),
      ...(target.action === 'deploy' && !target.fastlaneLane
        ? [`Named Apple deploy target ${name} requires fastlaneLane.`]
        : []),
      ...(argsProblem ? [argsProblem] : []),
    ];
    return messages.map((message) => ({
      severity: 'error' as const,
      code: 'apple-target',
      message,
      path: record.manifest,
    }));
  });
}

function preflightMetadata(
  record: AppleManifestRecord,
  workspaceRoot: string,
  options: ApplePluginOptions,
): {
  diagnostics: ApplePreflightDiagnostic[];
  requiredTools: AppleRequiredTool[];
} {
  const diagnostics = [...(record.diagnostics ?? [])];
  const scheme = schemeDiagnostic(record, options);
  if (scheme) diagnostics.push(scheme);
  const argsProblem =
    record.kind === 'package' ? undefined : xcodebuildArgsProblem(options);
  const requiredTools: AppleRequiredTool[] = [
    record.kind === 'package'
      ? { executable: 'swift', reason: 'Swift package build and test targets' }
      : {
          executable: 'xcodebuild',
          reason: 'Xcode build, test, and archive targets',
        },
  ];
  if (record.swiftLint)
    requiredTools.push({
      executable: 'swiftlint',
      reason: 'the project has a SwiftLint configuration',
    });
  if (options.fastlaneLane)
    requiredTools.push({
      executable: 'bundle',
      reason: 'the configured Fastlane deploy target',
    });
  if (
    applicableNamedTargets(record, options).some(
      ([, target]) => target.action === 'deploy',
    )
  )
    requiredTools.push({
      executable: 'bundle',
      reason: 'a configured named Fastlane deploy target',
    });
  return {
    diagnostics: [
      ...diagnostics.map((diagnostic) => ({
        severity: 'error' as const,
        code: diagnostic === scheme ? 'apple-scheme' : 'apple-manifest',
        message: diagnostic.message,
        path: isAbsolute(diagnostic.manifest)
          ? workspacePath(workspaceRoot, diagnostic.manifest)
          : normalizePath(diagnostic.manifest),
      })),
      ...(argsProblem
        ? [
            {
              severity: 'error' as const,
              code: 'apple-target',
              message: argsProblem,
              path: record.manifest,
            },
          ]
        : []),
      ...namedTargetDiagnostics(record, options),
    ],
    requiredTools: requiredTools.sort((left, right) =>
      left.executable.localeCompare(right.executable),
    ),
  };
}

/** Copies what a command built to where Nx stores it. See lib/publish.ts. */
const RUN = '@megamono/nx-apple:run';

function createPackageTargets(
  record: AppleManifestRecord,
  projectName: string,
  options: ApplePluginOptions,
): ProjectConfiguration['targets'] {
  const scratch = normalizePath(
    `${options.derivedDataPath ?? '.nx/apple'}/${projectName}`,
  );
  const built = record.swiftProducts ?? {
    executables: [],
    staticLibraries: [],
  };
  const targets: NonNullable<ProjectConfiguration['targets']> = {
    [options.buildTargetName ?? 'build']: {
      executor: RUN,
      cache: true,
      inputs: ['default', '^default'],
      outputs: swiftOutputs(scratch, built),
      options: {
        command: command([
          'swift',
          'build',
          '--package-path',
          record.root,
          '--scratch-path',
          toolFolder(scratch),
        ]),
        cwd: '{workspaceRoot}',
        products: {
          from: toolFolder(scratch),
          to: scratch,
          files: swiftProductFiles(built),
        },
      },
      metadata: { description: `Build Swift package ${record.name}.` },
    },
    [options.testTargetName ?? 'test']: {
      executor: 'nx:run-commands',
      cache: true,
      dependsOn: [options.buildTargetName ?? 'build'],
      inputs: ['default', '^default'],
      options: {
        command: command([
          'swift',
          'test',
          '--package-path',
          record.root,
          '--scratch-path',
          toolFolder(scratch),
        ]),
        cwd: '{workspaceRoot}',
      },
      metadata: { description: `Test Swift package ${record.name}.` },
    },
  };
  if (record.swiftLint) {
    targets[options.lintTargetName ?? 'lint'] = {
      executor: 'nx:run-commands',
      cache: true,
      inputs: ['default', '^default'],
      options: {
        command: swiftLintCommand(record.root),
        cwd: '{workspaceRoot}',
      },
      metadata: { description: `Lint Swift package ${record.name}.` },
    };
  }
  return targets;
}

const notCachedNote = (because: string) => ` Not cached: ${because}.`;

/** A target whose products nobody can find isn't cached, and says so. */
function described(
  description: string,
  because: string | undefined,
): Pick<TargetConfiguration, 'cache' | 'metadata'> {
  return because
    ? {
        cache: false,
        metadata: { description: description + notCachedNote(because) },
      }
    : { cache: true, metadata: { description } };
}
/** Why Nx can't store what an Xcode target builds, when the project shows it. */
const notCached = (
  action: string,
  args: readonly string[] | undefined,
  record: AppleManifestRecord,
  scheme: string,
): string | undefined => {
  const setting =
    movesProducts(args ?? []) ??
    (action === 'build' ? record.xcodeProducts?.movedBy : undefined);
  if (setting && action !== 'test')
    return `${setting} decides where its products are`;
  return action === 'build'
    ? record.xcodeProducts?.boundBy?.[scheme]
    : undefined;
};

const xcodePublished = (
  folder: string,
  configuration: string | undefined,
  record: AppleManifestRecord,
  scheme: string,
): PublishedProducts => ({
  from: toolFolder(folder),
  to: folder,
  files: xcodeProductFiles(
    configuration ?? 'Debug',
    xcodeProductNames(record.xcodeProducts, scheme),
  ),
});

function xcodeSourceArguments(record: AppleManifestRecord): string[] {
  const container = dirname(record.manifest);
  return record.kind === 'workspace'
    ? ['-workspace', container]
    : ['-project', container];
}

function platformAwareTarget(
  record: AppleManifestRecord,
  platform: ApplePlatform,
  action: 'build' | 'test' | 'archive',
  scheme: string,
  output: string,
  archive: string,
  options: Pick<ApplePluginOptions, 'configuration' | 'destination'>,
  xcodebuildArgs: readonly string[] | undefined,
  dependsOn?: readonly string[],
): NonNullable<ProjectConfiguration['targets']>[string] {
  return {
    executor: '@megamono/nx-apple:xcode',
    ...described(
      `${action} Xcode scheme ${scheme} for ${platform}.`,
      notCached(action, xcodebuildArgs, record, scheme),
    ),
    inputs: [
      'default',
      '^default',
      { runtime: 'xcodebuild -version' },
      ...(action === 'test' && platform !== 'macos' && !options.destination
        ? [{ runtime: 'xcrun simctl list runtimes --json' }]
        : []),
    ],
    ...(dependsOn ? { dependsOn: [...dependsOn] } : {}),
    ...(action === 'test'
      ? {}
      : {
          outputs:
            action === 'archive'
              ? [`{workspaceRoot}/${literal(archive)}`]
              : xcodeOutputs(
                  output,
                  configurationFolder(options.configuration ?? 'Debug', true),
                  record.xcodeProducts,
                  scheme,
                ),
        }),
    options: {
      action,
      container: dirname(record.manifest),
      containerType: record.kind === 'workspace' ? 'workspace' : 'project',
      scheme,
      platform,
      deviceFamily: record.appleConfiguration?.deviceFamily ?? 'universal',
      minimumVersion:
        record.appleConfiguration?.deploymentTargets[
          appleSdkPlatform(platform)
        ],
      configuration:
        options.configuration ?? (action === 'archive' ? 'Release' : 'Debug'),
      ...(options.destination ? { destination: options.destination } : {}),
      derivedDataPath: toolFolder(output),
      ...(action === 'archive' ? { archivePath: archive } : {}),
      ...(action === 'build'
        ? {
            productsPath: output,
            products: xcodeProductNames(record.xcodeProducts, scheme),
          }
        : {}),
      ...(xcodebuildArgs?.length
        ? { xcodebuildArgs: [...xcodebuildArgs] }
        : {}),
    },
  };
}

function createPlatformAwareXcodeTargets(
  record: AppleManifestRecord,
  projectName: string,
  options: ApplePluginOptions,
): NonNullable<ProjectConfiguration['targets']> {
  const config = record.appleConfiguration as AppleApplicationConfiguration;
  const root = normalizePath(
    options.derivedDataPath ?? `.nx/apple/${projectName}`,
  );
  const targets: NonNullable<ProjectConfiguration['targets']> = {};
  const primary =
    (options.scheme
      ? config.platforms.find(
          (platform) => config.schemes[platform] === options.scheme,
        )
      : undefined) ?? config.platforms[0];
  for (const [platform, suffix] of [
    [primary, ''],
    ...(config.platforms.length > 1
      ? config.platforms.map((platform) => [platform, `-${platform}`])
      : []),
  ] as Array<[ApplePlatform, string]>) {
    const output = suffix
      ? `${root}/platforms/${platform}`
      : config.platforms.length > 1
        ? `${root}/default/${platform}`
        : root;
    const archive = `${output}/${projectName}.xcarchive`;
    const scheme = config.schemes[platform] as string;
    const build = `${options.buildTargetName ?? 'build'}${suffix}`;
    targets[build] = platformAwareTarget(
      record,
      platform,
      'build',
      scheme,
      output,
      archive,
      options,
      options.xcodebuildArgs?.build,
    );
    targets[`${options.testTargetName ?? 'test'}${suffix}`] =
      platformAwareTarget(
        record,
        platform,
        'test',
        scheme,
        output,
        archive,
        options,
        options.xcodebuildArgs?.test,
        [build],
      );
    targets[`${options.archiveTargetName ?? 'archive'}${suffix}`] =
      platformAwareTarget(
        record,
        platform,
        'archive',
        scheme,
        output,
        archive,
        options,
        options.xcodebuildArgs?.archive,
      );
  }
  return targets;
}

function createXcodeTargets(
  record: AppleManifestRecord,
  projectName: string,
  options: ApplePluginOptions,
): ProjectConfiguration['targets'] {
  const lintTarget = record.swiftLint
    ? {
        executor: 'nx:run-commands',
        cache: true,
        inputs: ['default', '^default'],
        options: {
          command: swiftLintCommand(record.root),
          cwd: '{workspaceRoot}',
        },
        metadata: { description: `Lint Apple project ${record.name}.` },
      }
    : undefined;
  const scheme =
    options.scheme ??
    (record.appleConfiguration
      ? record.appleConfiguration.schemes[
          record.appleConfiguration.platforms[0]
        ]
      : undefined) ??
    (record.schemes.length === 1 ? record.schemes[0] : undefined);
  const outputRoot = normalizePath(
    options.derivedDataPath ?? `.nx/apple/${projectName}`,
  );
  const archivePath = normalizePath(`${outputRoot}/${projectName}.xcarchive`);
  const targets: NonNullable<ProjectConfiguration['targets']> = {};
  // Leave the default targets out, as for a bad scheme, so that nothing runs
  // without the arguments someone asked for.
  const validArgs = !xcodebuildArgsProblem(options);
  if (validArgs && record.appleConfiguration) {
    Object.assign(
      targets,
      createPlatformAwareXcodeTargets(record, projectName, options),
    );
  }
  if (validArgs && scheme && !record.appleConfiguration) {
    const common = [
      ...xcodeSourceArguments(record),
      '-scheme',
      scheme,
      '-configuration',
      options.configuration ?? 'Debug',
      '-destination',
      options.destination ?? 'platform=macOS',
      '-derivedDataPath',
      toolFolder(outputRoot),
    ];
    targets[options.buildTargetName ?? 'build'] = {
      executor: RUN,
      ...described(
        `Build Xcode scheme ${scheme}.`,
        notCached('build', options.xcodebuildArgs?.build, record, scheme),
      ),
      inputs: ['default', '^default'],
      outputs: xcodeOutputs(
        outputRoot,
        configurationFolder(options.configuration ?? 'Debug'),
        record.xcodeProducts,
        scheme,
      ),
      options: {
        command: command([
          'xcodebuild',
          ...common,
          ...(options.xcodebuildArgs?.build ?? []),
          'build',
        ]),
        cwd: '{workspaceRoot}',
        products: xcodePublished(
          outputRoot,
          options.configuration,
          record,
          scheme,
        ),
      },
    };
    targets[options.testTargetName ?? 'test'] = {
      executor: 'nx:run-commands',
      cache: true,
      dependsOn: [options.buildTargetName ?? 'build'],
      inputs: ['default', '^default'],
      options: {
        command: command([
          'xcodebuild',
          ...common,
          ...(options.xcodebuildArgs?.test ?? []),
          'test',
        ]),
        cwd: '{workspaceRoot}',
      },
      metadata: { description: `Test Xcode scheme ${scheme}.` },
    };
    targets[options.archiveTargetName ?? 'archive'] = {
      executor: 'nx:run-commands',
      ...described(
        `Archive Xcode scheme ${scheme}.`,
        notCached('archive', options.xcodebuildArgs?.archive, record, scheme),
      ),
      inputs: ['default', '^default'],
      outputs: [`{workspaceRoot}/${literal(archivePath)}`],
      options: {
        command: command([
          'xcodebuild',
          ...common,
          '-archivePath',
          archivePath,
          ...(options.xcodebuildArgs?.archive ?? []),
          'archive',
        ]),
        cwd: '{workspaceRoot}',
      },
    };
  }
  if (lintTarget) targets[options.lintTargetName ?? 'lint'] = lintTarget;
  if (validArgs && scheme && options.fastlaneLane) {
    targets[options.deployTargetName ?? 'deploy'] = {
      executor: 'nx:run-commands',
      cache: false,
      dependsOn: [options.archiveTargetName ?? 'archive'],
      inputs: ['default', '^default'],
      options: {
        command: command([
          'bundle',
          'exec',
          'fastlane',
          ...(options.fastlanePlatform ? [options.fastlanePlatform] : []),
          options.fastlaneLane,
        ]),
        cwd: `{workspaceRoot}/${record.root}`,
      },
      metadata: {
        description: `Deploy with Fastlane ${options.fastlaneLane}.`,
      },
    };
  }
  for (const [targetName, target] of applicableNamedTargets(record, options)) {
    if (
      targets[targetName] ||
      !/^[a-z0-9][a-z0-9:_-]*$/.test(targetName) ||
      (record.schemes.length > 0 && !record.schemes.includes(target.scheme)) ||
      (target.action === 'deploy' && !target.fastlaneLane) ||
      namedXcodebuildArgsProblem(targetName, target)
    )
      continue;
    if (target.action === 'deploy') {
      targets[targetName] = {
        executor: 'nx:run-commands',
        cache: false,
        ...(target.dependsOn ? { dependsOn: [...target.dependsOn] } : {}),
        inputs: ['default', '^default'],
        options: {
          command: command([
            'bundle',
            'exec',
            'fastlane',
            ...(target.fastlanePlatform ? [target.fastlanePlatform] : []),
            target.fastlaneLane as string,
          ]),
          cwd: `{workspaceRoot}/${record.root}`,
        },
        metadata: {
          description: `Deploy Xcode scheme ${target.scheme} with Fastlane ${target.fastlaneLane}.`,
        },
      };
      continue;
    }
    const namedOutput = normalizePath(
      target.derivedDataPath ?? `${outputRoot}/${targetName}`,
    );
    const namedArchive = normalizePath(
      `${namedOutput}/${projectName}-${targetName}.xcarchive`,
    );
    const selectedPlatform = record.appleConfiguration?.platforms.find(
      (platform) =>
        record.appleConfiguration?.schemes[platform] === target.scheme,
    );
    if (selectedPlatform && record.appleConfiguration) {
      targets[targetName] = platformAwareTarget(
        record,
        selectedPlatform,
        target.action,
        target.scheme,
        namedOutput,
        namedArchive,
        { ...options, ...target },
        target.xcodebuildArgs,
        target.dependsOn,
      );
      continue;
    }
    const common = [
      ...xcodeSourceArguments(record),
      '-scheme',
      target.scheme,
      '-configuration',
      target.configuration ?? 'Debug',
      '-destination',
      target.destination ?? 'platform=macOS',
      '-derivedDataPath',
      toolFolder(namedOutput),
    ];
    targets[targetName] = {
      executor: target.action === 'build' ? RUN : 'nx:run-commands',
      ...described(
        `${target.action[0].toUpperCase()}${target.action.slice(1)} Xcode scheme ${target.scheme}.`,
        notCached(target.action, target.xcodebuildArgs, record, target.scheme),
      ),
      ...(target.dependsOn ? { dependsOn: [...target.dependsOn] } : {}),
      inputs: ['default', '^default'],
      // A test's result is all there is to keep.
      ...(target.action === 'test'
        ? {}
        : {
            outputs:
              target.action === 'archive'
                ? [`{workspaceRoot}/${literal(namedArchive)}`]
                : xcodeOutputs(
                    namedOutput,
                    configurationFolder(target.configuration ?? 'Debug'),
                    record.xcodeProducts,
                    target.scheme,
                  ),
          }),
      options: {
        command: command([
          'xcodebuild',
          ...common,
          ...(target.action === 'archive'
            ? ['-archivePath', namedArchive]
            : []),
          ...(target.xcodebuildArgs ?? []),
          target.action,
        ]),
        cwd: '{workspaceRoot}',
        ...(target.action === 'build'
          ? {
              products: xcodePublished(
                namedOutput,
                target.configuration,
                record,
                target.scheme,
              ),
            }
          : {}),
      },
    };
  }
  return targets;
}

/** What the project's AGENTS.md says about Xcode or SwiftPM. */
function projectNotes(
  record: AppleManifestRecord,
  workspaceRoot: string,
): ProjectNotesMetadata {
  const root = resolve(workspaceRoot, record.root);
  const inProject = (path: string) => normalizePath(relative(root, path));
  if (record.kind === 'package')
    return {
      schemaVersion: 1,
      found: [{ what: 'Swift package', from: 'Package.swift' }],
      tools: ['swift'],
      generated: [
        {
          path: 'Package.resolved',
          why: 'SwiftPM writes it. Change the dependencies in Package.swift, then build',
        },
      ],
      graph: [
        {
          path: 'Package.swift',
          why: 'a dependency with a path to another package in this repository makes this project depend on it',
        },
      ],
    };
  const manifest = inProject(resolve(workspaceRoot, record.manifest));
  const container = dirname(manifest);
  const projects =
    record.kind === 'project'
      ? [manifest]
      : record.localPaths
          .map((path) => inProject(join(path, 'project.pbxproj')))
          .filter((path) => !path.startsWith('../') && !isAbsolute(path));
  return {
    schemaVersion: 1,
    found: [{ what: 'Xcode app', from: container }],
    tools: ['xcodebuild'],
    generated: [
      ...(record.kind === 'workspace'
        ? [
            {
              path: manifest,
              why: 'Xcode writes it. Add and remove projects in Xcode',
            },
          ]
        : []),
      ...projects.map((path) => ({
        path,
        why: 'Xcode writes it. Change targets and build settings in Xcode, or in the tool that generates the project if there is one',
      })),
      {
        path: `${record.kind === 'workspace' ? container : `${container}/project.xcworkspace`}/xcshareddata/swiftpm/Package.resolved`,
        why: 'Xcode writes it when it resolves Swift packages',
      },
    ],
    graph: [
      record.kind === 'workspace'
        ? {
            path: manifest,
            why: 'an Xcode project in it from another folder of this repository makes this project depend on that one',
          }
        : {
            path: manifest,
            why: 'a Swift package that it uses from this repository makes this project depend on it',
          },
    ],
  };
}

export function projectsFromAppleManifests(
  records: readonly AppleManifestRecord[],
  workspaceRoot: string,
  options: ApplePluginOptions = {},
  isAlone = true,
  targetDefaults?: NxJsonConfiguration['targetDefaults'],
): Array<
  readonly [string, { projects: Record<string, ProjectConfiguration> }]
> {
  const selected = records.filter((record) => record.selected);
  // Two projects with one folder would store each other's apps.
  const shares =
    !isAlone ||
    selected.filter((record) => record.kind !== 'package').length > 1;
  const nameCounts = new Map<string, number>();
  for (const record of selected)
    nameCounts.set(record.name, (nameCounts.get(record.name) ?? 0) + 1);

  return selected.map((record) => {
    const name =
      nameCounts.get(record.name) === 1
        ? record.name
        : `${record.name}-${record.root.replaceAll('/', '-')}`;
    const targets =
      record.kind === 'package'
        ? createPackageTargets(record, name, options)
        : createXcodeTargets(
            record,
            name,
            shares && options.derivedDataPath
              ? {
                  ...options,
                  derivedDataPath: `${options.derivedDataPath}/${name}`,
                }
              : options,
          );
    const projectRoot = resolve(workspaceRoot, record.root);
    const bound = Object.values(record.xcodeProducts?.boundBy ?? {});
    for (const [targetName, target] of Object.entries(targets ?? {})) {
      // Then the build looks at what Xcode made, and stops if it isn't safe.
      const description = target.metadata?.description ?? '';
      const because = bound.find((because) =>
        description.endsWith(notCachedNote(because)),
      );
      if (because && cachedBy(targetName, projectRoot))
        Object.assign(
          target,
          described(
            description.slice(0, -notCachedNote(because).length),
            undefined,
          ),
        );
      if (!target.cache || !target.outputs) continue;
      const own = ownBuildReason(
        targetName,
        target,
        projectRoot,
        targetDefaults,
      );
      if (!own) continue;
      Object.assign(
        target,
        described(target.metadata?.description ?? '', own.because),
      );
      // Xcode says what it built, whatever the command is. SwiftPM doesn't.
      if (own.unknown && record.kind === 'package')
        target.options.products.unknown = own.because;
    }
    for (const target of Object.values(targets ?? {}))
      if (target.cache === false && target.outputs)
        target.inputs = [...(target.inputs ?? []), NEVER_THE_SAME];
    return [
      record.manifest,
      {
        projects: {
          [record.root]: {
            name,
            root: record.root,
            sourceRoot: normalizePath(`${record.root}/Sources`),
            projectType: record.application ? 'application' : 'library',
            tags: record.application
              ? [
                  ...inferAppTypeTags(
                    workspaceFiles(workspaceRoot),
                    record.root,
                    { name },
                  ),
                  'platform:apple',
                  `scope:${options.scope ?? 'shared'}`,
                  'type:app',
                  'visibility:internal',
                ]
              : [
                  'platform:apple',
                  `scope:${options.scope ?? 'shared'}`,
                  'type:util',
                ],
            targets,
            metadata: {
              technologies: [
                'swift',
                ...(record.kind === 'package' ? ['swiftpm'] : ['xcode']),
              ],
              schemes: record.schemes,
              // Without Swift, even a package's name is a guess. The notes that
              // are there already say more, so @megamono/plugin keeps them.
              ...(record.kind === 'package' && record.diagnostics?.length
                ? {}
                : {
                    [PROJECT_NOTES_METADATA_KEY]: projectNotes(
                      record,
                      workspaceRoot,
                    ),
                  }),
              [PROJECT_PREFLIGHT_METADATA_KEY]: preflightMetadata(
                record,
                workspaceRoot,
                options,
              ),
            },
          },
        },
      },
    ] as const;
  });
}

function projectForRoot(
  root: string,
  projects: Record<string, ProjectConfiguration>,
): string | undefined {
  return Object.entries(projects).find(
    ([, project]) => normalizePath(project.root) === normalizePath(root),
  )?.[0];
}

export function dependenciesFromAppleManifests(
  records: readonly AppleManifestRecord[],
  projects: Record<string, ProjectConfiguration>,
  workspaceRoot: string,
): RawProjectGraphDependency[] {
  const dependencies: Array<
    RawProjectGraphDependency & { sourceFile: string }
  > = [];
  const seen = new Set<string>();
  for (const record of records) {
    const source = projectForRoot(record.root, projects);
    if (!source) continue;
    for (const localPath of record.localPaths) {
      const targetRoot = localPath.endsWith('.xcodeproj')
        ? dirname(localPath)
        : localPath;
      const target = projectForRoot(
        workspacePath(workspaceRoot, targetRoot),
        projects,
      );
      if (!target || target === source) continue;
      const key = `${source}\0${target}\0${record.manifest}`;
      if (seen.has(key)) continue;
      seen.add(key);
      dependencies.push({
        source,
        target,
        sourceFile: record.manifest,
        type: DependencyType.static,
      });
    }
  }
  return dependencies.sort(
    (left, right) =>
      left.source.localeCompare(right.source) ||
      left.target.localeCompare(right.target) ||
      (left.sourceFile ?? '').localeCompare(right.sourceFile ?? ''),
  );
}

export const createNodes: CreateNodes<ApplePluginOptions> = [
  '**/{Package.swift,*.xcodeproj/project.pbxproj,*.xcworkspace/contents.xcworkspacedata,megamono.apple.json}',
  async (
    configFiles: readonly string[] | string,
    options: ApplePluginOptions = {},
    context: {
      readonly workspaceRoot: string;
      readonly nxJsonConfiguration?: NxJsonConfiguration;
    },
  ) => {
    const singleFileContract = typeof configFiles === 'string';
    const normalizedFiles = singleFileContract ? [configFiles] : configFiles;
    const collected = await collectAppleManifests(
      normalizedFiles,
      context.workspaceRoot,
    );
    diagnostics = [...collected.diagnostics];
    for (const record of collected.records) {
      if (!record.selected) continue;
      const diagnostic = schemeDiagnostic(record, options);
      if (diagnostic)
        diagnostics.push({
          ...diagnostic,
          manifest: resolve(context.workspaceRoot, diagnostic.manifest),
        });
    }
    for (const diagnostic of diagnostics) {
      process.stderr.write(`@megamono/nx-apple: ${diagnostic.message}\n`);
    }
    if (collected.records.length > 0)
      lastRecords = {
        workspaceRoot: context.workspaceRoot,
        records: collected.records,
      };
    const results = projectsFromAppleManifests(
      collected.records,
      context.workspaceRoot,
      options,
      // Nx 18 can ask about one file at a time, so there could be others.
      !singleFileContract,
      context.nxJsonConfiguration?.targetDefaults,
    );
    return singleFileContract
      ? {
          projects: Object.assign(
            {},
            ...results.map(([, result]) => result.projects),
          ),
        }
      : results;
  },
] as unknown as CreateNodes<ApplePluginOptions>;

// Nx 19 prefers this transitional export and Nx 21 requires it. Nx 18 and
// Nx 22+ continue to load createNodes, so both names intentionally share one
// implementation until the Nx 18/19 compatibility window closes.
export const createNodesV2 = createNodes;

export const createDependencies: CreateDependencies<
  ApplePluginOptions
> = async (_options, context) => {
  if (!lastRecords || lastRecords.workspaceRoot !== context.workspaceRoot)
    return [];
  const dependencies = dependenciesFromAppleManifests(
    lastRecords.records,
    context.projects,
    context.workspaceRoot,
  );
  for (const dependency of dependencies)
    validateDependency(dependency, context);
  return dependencies;
};
