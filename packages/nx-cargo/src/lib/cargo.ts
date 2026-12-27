import {
  DependencyType,
  normalizePath,
  validateDependency,
  type CreateDependencies,
  NX_VERSION,
  type CreateNodes,
  type NxJsonConfiguration,
  type ProjectConfiguration,
  type RawProjectGraphDependency,
} from '@nx/devkit';
import { execFile } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, isAbsolute, relative, resolve } from 'node:path';
import { promisify } from 'node:util';
import { inferAppTypeTags, workspaceFiles } from './app-type';
import { builtFiles, tauriFiles } from './build-outputs';
import { ownSettings, projectTargets } from './own-settings';
import {
  NEVER_THE_SAME,
  resultCaches,
  type InputDefinition,
  type ResultCache,
} from './result-cache';

const execFileAsync = promisify(execFile);

const EXECUTOR = '@megamono/nx-cargo:run';
/** Before Nx 20, a longer list of files makes inference slow. */
const LISTS_SOURCES = Number.parseInt(NX_VERSION, 10) >= 20;

export interface CargoPluginOptions {
  buildTargetName?: string;
  testTargetName?: string;
  lintTargetName?: string;
  tauriTargetName?: string;
  target?: string;
  features?: string[];
  allFeatures?: boolean;
  noDefaultFeatures?: boolean;
  profile?: string;
  locked?: boolean;
  allTargets?: boolean;
  denyWarnings?: boolean;
  targetDir?: string;
  scope?: string;
  /**
   * Set to false when tests depend on something Nx can't see, such as a
   * database or a file outside the crate. Then they run every time.
   */
  cacheTest?: boolean;
  /** Set to false to run Clippy every time. */
  cacheLint?: boolean;
}

export interface CargoMetadataDependency {
  name: string;
  path: string | null;
  kind?: 'normal' | 'dev' | 'build' | null;
  target?: string | null;
}

export interface CargoMetadataPackage {
  id: string;
  name: string;
  version?: string;
  manifest_path: string;
  dependencies: CargoMetadataDependency[];
  targets: Array<{ name?: string; kind: string[]; src_path?: string }>;
  readme?: string | null;
  metadata?: Record<string, unknown>;
}

export interface CargoMetadata {
  packages: CargoMetadataPackage[];
  workspace_members: string[];
  workspace_root: string;
  target_directory: string;
}

export interface CargoDiagnostic {
  manifest: string;
  message: string;
}

export interface CargoMetadataRecord {
  manifest: string;
  metadata: CargoMetadata;
}

let lastMetadata:
  { workspaceRoot: string; records: CargoMetadataRecord[] } | undefined;
let diagnostics: CargoDiagnostic[] = [];

export function getCargoDiagnostics(): readonly CargoDiagnostic[] {
  return diagnostics;
}

function workspacePath(workspaceRoot: string, path: string): string {
  return normalizePath(relative(workspaceRoot, path)) || '.';
}

function containsPath(parent: string, child: string): boolean {
  const path = relative(parent, child);
  return path === '' || (!path.startsWith('..') && !isAbsolute(path));
}

function cargoFlags(options: CargoPluginOptions): string[] {
  const flags: string[] = [];
  if (options.target) flags.push('--target', options.target);
  if (options.features?.length)
    flags.push('--features', options.features.join(','));
  if (options.allFeatures) flags.push('--all-features');
  if (options.noDefaultFeatures) flags.push('--no-default-features');
  if (options.profile) flags.push('--profile', options.profile);
  if (options.locked) flags.push('--locked');
  if (options.allTargets) flags.push('--all-targets');
  return flags;
}

function projectRootForPackage(
  pkg: CargoMetadataPackage,
  workspaceRoot: string,
): string {
  const manifestDirectory = dirname(pkg.manifest_path);
  const projectDirectory =
    manifestDirectory.endsWith('/src-tauri') ||
    manifestDirectory.endsWith('\\src-tauri')
      ? dirname(manifestDirectory)
      : manifestDirectory;
  return workspacePath(workspaceRoot, projectDirectory);
}

function isApplication(pkg: CargoMetadataPackage): boolean {
  return pkg.targets.some((target) =>
    target.kind.some((kind) => kind === 'bin' || kind === 'cdylib'),
  );
}

function hasTauriConfig(pkg: CargoMetadataPackage): boolean {
  const root = dirname(pkg.manifest_path);
  return (
    existsSync(resolve(root, 'tauri.conf.json')) ||
    existsSync(resolve(root, 'tauri.conf.json5')) ||
    existsSync(resolve(root, 'Tauri.toml'))
  );
}

function hasTauriNpmCli(
  pkg: CargoMetadataPackage,
  workspaceRoot: string,
): boolean {
  const projectRoot = projectRootForPackage(pkg, workspaceRoot);
  try {
    const manifest = JSON.parse(
      readFileSync(resolve(workspaceRoot, projectRoot, 'package.json'), 'utf8'),
    ) as {
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
    };
    return Boolean(
      manifest.dependencies?.['@tauri-apps/cli'] ??
      manifest.devDependencies?.['@tauri-apps/cli'],
    );
  } catch {
    return false;
  }
}

function createTargets(
  pkg: CargoMetadataPackage,
  projectName: string,
  workspaceRoot: string,
  options: CargoPluginOptions,
  result: ResultCache,
  targetDefaults: NxJsonConfiguration['targetDefaults'],
): ProjectConfiguration['targets'] {
  const manifest = workspacePath(workspaceRoot, pkg.manifest_path);
  const targetDirectory = normalizePath(
    `${options.targetDir ?? '.nx/cargo'}/${projectName}`,
  );
  const common = [
    '--manifest-path',
    manifest,
    '--package',
    pkg.name,
    ...cargoFlags(options),
  ];
  const inputs = ['default', '^default'];
  const ownTargets = projectTargets(
    resolve(workspaceRoot, projectRootForPackage(pkg, workspaceRoot)),
  );
  /** Only that they passed, so there are no outputs to store. */
  const cached = (
    name: string,
    description: string,
    wanted: boolean | undefined,
    more: InputDefinition[] = [],
  ) => {
    const own = ownSettings(name, EXECUTOR, targetDefaults, ownTargets);
    const because =
      own ?? ('uncachedBecause' in result ? result.uncachedBecause : undefined);
    if (wanted !== false && !because && 'inputs' in result)
      return {
        cache: true,
        inputs: [...result.inputs, ...more],
        metadata: { description },
      };
    return {
      cache: false,
      inputs: [...inputs, NEVER_THE_SAME],
      metadata: {
        description:
          wanted === false
            ? description
            : `${description} Not cached: ${because}.`,
      },
    };
  };
  const testTarget = options.testTargetName ?? 'test';
  const lintTarget = options.lintTargetName ?? 'lint';
  const targets: NonNullable<ProjectConfiguration['targets']> = {
    [options.buildTargetName ?? 'build']: {
      executor: EXECUTOR,
      cache: false,
      inputs,
      outputs: builtFiles(pkg, targetDirectory, options),
      options: {
        tool: 'cargo',
        args: ['build', ...common, '--target-dir', targetDirectory],
        cwd: '.',
      },
      metadata: { description: `Build Cargo package ${pkg.name}.` },
    },
    [testTarget]: {
      executor: EXECUTOR,
      ...cached(
        testTarget,
        `Test Cargo package ${pkg.name}.`,
        options.cacheTest,
      ),
      options: {
        tool: 'cargo',
        args: ['test', ...common, '--target-dir', targetDirectory],
        cwd: '.',
      },
    },
    [lintTarget]: {
      executor: EXECUTOR,
      ...cached(
        lintTarget,
        `Lint Cargo package ${pkg.name} with Clippy.`,
        options.cacheLint,
        'clippyInputs' in result ? result.clippyInputs : [],
      ),
      options: {
        tool: 'cargo',
        args: [
          'clippy',
          ...common,
          '--target-dir',
          targetDirectory,
          ...(options.denyWarnings ? ['--', '-D', 'warnings'] : []),
        ],
        cwd: '.',
      },
    },
  };
  if (hasTauriConfig(pkg)) {
    const projectRoot = projectRootForPackage(pkg, workspaceRoot);
    const npmCli = hasTauriNpmCli(pkg, workspaceRoot);
    const tauriCommand = npmCli
      ? [
          'build',
          '--ci',
          '--',
          '--package',
          pkg.name,
          '--target-dir',
          normalizePath(
            relative(
              resolve(workspaceRoot, projectRoot),
              resolve(workspaceRoot, targetDirectory),
            ),
          ),
        ]
      : [
          'tauri',
          'build',
          '--',
          '--package',
          pkg.name,
          '--target-dir',
          targetDirectory,
        ];
    targets[options.tauriTargetName ?? 'tauri'] = {
      executor: EXECUTOR,
      cache: false,
      inputs,
      outputs: tauriFiles(pkg, targetDirectory),
      options: {
        tool: npmCli ? 'tauri' : 'cargo',
        args: tauriCommand,
        cwd: npmCli ? projectRoot : '.',
      },
      metadata: { description: `Build Tauri package ${pkg.name}.` },
    };
  }
  return targets;
}

export function projectsFromCargoMetadata(
  records: readonly CargoMetadataRecord[],
  workspaceRoot: string,
  options: CargoPluginOptions = {},
  /** The files matching the glob of createNodes, from the root. */
  configFiles: readonly string[] = [],
  targetDefaults: NxJsonConfiguration['targetDefaults'] = undefined,
): Array<
  readonly [string, { projects: Record<string, ProjectConfiguration> }]
> {
  const counts = new Map<string, number>();
  for (const { metadata } of records) {
    for (const pkg of metadata.packages)
      counts.set(pkg.name, (counts.get(pkg.name) ?? 0) + 1);
  }

  const resultCache = resultCaches({
    workspaceRoot,
    records,
    visible: new Set(configFiles.map((file) => normalizePath(file))),
    seesSources: LISTS_SOURCES,
    relative: (path: string) => workspacePath(workspaceRoot, path),
  });
  return records.map((record) => {
    const { manifest, metadata } = record;
    const projects: Record<string, ProjectConfiguration> = {};
    for (const pkg of metadata.packages) {
      if (!metadata.workspace_members.includes(pkg.id)) continue;
      const root = projectRootForPackage(pkg, workspaceRoot);
      const name =
        counts.get(pkg.name) === 1
          ? pkg.name
          : `${pkg.name}-${root.replaceAll('/', '-').replace(/[^a-zA-Z0-9-_]/g, '-')}`;
      const application = isApplication(pkg);
      const scope = options.scope ?? 'shared';
      projects[root] = {
        name,
        root,
        sourceRoot: normalizePath(`${root}/src`),
        projectType: application ? 'application' : 'library',
        tags: application
          ? [
              ...inferAppTypeTags(workspaceFiles(workspaceRoot), root, {
                name,
              }),
              'platform:rust',
              `scope:${scope}`,
              'type:app',
              'visibility:internal',
            ]
          : ['platform:rust', `scope:${scope}`, 'type:util'],
        targets: createTargets(
          pkg,
          name,
          workspaceRoot,
          options,
          resultCache(pkg, record),
          targetDefaults,
        ),
        metadata: {
          technologies: ['rust', ...(hasTauriConfig(pkg) ? ['tauri'] : [])],
        },
      };
    }
    return [manifest, { projects }] as const;
  });
}

async function runMetadata(
  manifest: string,
  workspaceRoot: string,
): Promise<CargoMetadata> {
  const { stdout } = await execFileAsync(
    'cargo',
    [
      'metadata',
      '--format-version',
      '1',
      '--no-deps',
      '--manifest-path',
      manifest,
    ],
    { cwd: workspaceRoot, encoding: 'utf8', maxBuffer: 10 * 1024 * 1024 },
  );
  return JSON.parse(stdout) as CargoMetadata;
}

export type CargoMetadataRunner = (
  manifest: string,
  workspaceRoot: string,
) => Promise<CargoMetadata>;

function metadataRoots(
  configFiles: readonly string[],
  workspaceRoot: string,
): string[] {
  const absolute = configFiles.map((file) => resolve(workspaceRoot, file));
  const workspaceManifests = absolute.filter((manifest) => {
    try {
      return /^\s*\[workspace\](?:\s|$)/m.test(readFileSync(manifest, 'utf8'));
    } catch {
      return false;
    }
  });
  return absolute.filter((manifest) => {
    if (workspaceManifests.includes(manifest)) return true;
    return !workspaceManifests.some((root) =>
      containsPath(dirname(root), dirname(manifest)),
    );
  });
}

export async function collectCargoMetadata(
  configFiles: readonly string[],
  workspaceRoot: string,
  runner: CargoMetadataRunner = runMetadata,
): Promise<{ records: CargoMetadataRecord[]; diagnostics: CargoDiagnostic[] }> {
  const records: CargoMetadataRecord[] = [];
  const collectedDiagnostics: CargoDiagnostic[] = [];
  const attempted = new Set<string>();
  const collect = async (manifest: string) => {
    attempted.add(manifest);
    try {
      records.push({
        manifest: workspacePath(workspaceRoot, manifest),
        metadata: await runner(manifest, workspaceRoot),
      });
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      collectedDiagnostics.push({
        manifest,
        message: `cargo metadata failed for ${manifest}: ${detail}`,
      });
    }
  };
  for (const manifest of metadataRoots(configFiles, workspaceRoot).sort()) {
    await collect(manifest);
  }
  const represented = new Set(
    records.flatMap(({ metadata }) =>
      metadata.packages.map((pkg) => resolve(pkg.manifest_path)),
    ),
  );
  for (const manifest of configFiles
    .map((file) => resolve(workspaceRoot, file))
    .filter((file) => !attempted.has(file) && !represented.has(file))
    .sort()) {
    await collect(manifest);
  }
  return { records, diagnostics: collectedDiagnostics };
}

export const createNodes: CreateNodes<CargoPluginOptions> = [
  // Only Cargo.toml makes projects. The others are here to know whether Nx sees
  // them, because Git or .nxignore can ignore one.
  LISTS_SOURCES
    ? '**/{Cargo.toml,Cargo.lock,*.rs}'
    : '**/{Cargo.toml,Cargo.lock}',
  async (
    configFiles: readonly string[] | string,
    options: CargoPluginOptions = {},
    context: {
      readonly workspaceRoot: string;
      /** Nx 18 and 19 pass one file at a time, and all of them here. */
      readonly configFiles?: readonly string[];
      readonly nxJsonConfiguration?: NxJsonConfiguration;
    },
  ) => {
    const singleFileContract = typeof configFiles === 'string';
    const visible = singleFileContract
      ? (context.configFiles ?? [configFiles])
      : configFiles;
    const normalizedFiles = (
      singleFileContract ? [configFiles] : configFiles
    ).filter((file) => file.endsWith('Cargo.toml'));
    // Going on would forget the crates of the file before this one.
    if (singleFileContract && normalizedFiles.length === 0)
      return { projects: {} };
    const collected = await collectCargoMetadata(
      normalizedFiles,
      context.workspaceRoot,
    );
    diagnostics = collected.diagnostics;
    for (const diagnostic of diagnostics) {
      process.stderr.write(`@megamono/nx-cargo: ${diagnostic.message}\n`);
    }
    lastMetadata = {
      workspaceRoot: context.workspaceRoot,
      records: collected.records,
    };
    const results = projectsFromCargoMetadata(
      collected.records,
      context.workspaceRoot,
      options,
      visible,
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
] as unknown as CreateNodes<CargoPluginOptions>;

// Nx 19 prefers this transitional export and Nx 21 requires it. Nx 18 and
// Nx 22+ continue to load createNodes, so both names intentionally share one
// implementation until the Nx 18/19 compatibility window closes.
export const createNodesV2 = createNodes;

function projectForPackage(
  pkg: CargoMetadataPackage,
  projects: Record<string, ProjectConfiguration>,
  workspaceRoot: string,
): string | undefined {
  const root = projectRootForPackage(pkg, workspaceRoot);
  return Object.entries(projects).find(
    ([, project]) => normalizePath(project.root) === root,
  )?.[0];
}

export const createDependencies: CreateDependencies<
  CargoPluginOptions
> = async (_options, context) => {
  if (!lastMetadata || lastMetadata.workspaceRoot !== context.workspaceRoot)
    return [];
  const dependencies = dependenciesFromCargoMetadata(
    lastMetadata.records,
    context.projects,
    context.workspaceRoot,
  );
  for (const dependency of dependencies)
    validateDependency(dependency, context);
  return dependencies;
};

export function dependenciesFromCargoMetadata(
  records: readonly CargoMetadataRecord[],
  projects: Record<string, ProjectConfiguration>,
  workspaceRoot: string,
): RawProjectGraphDependency[] {
  const packagesByRoot = new Map<string, CargoMetadataPackage>();
  for (const { metadata } of records) {
    for (const pkg of metadata.packages)
      packagesByRoot.set(resolve(dirname(pkg.manifest_path)), pkg);
  }
  const dependencies: RawProjectGraphDependency[] = [];
  const seen = new Set<string>();
  for (const { metadata } of records) {
    for (const pkg of metadata.packages) {
      const source = projectForPackage(pkg, projects, workspaceRoot);
      if (!source) continue;
      for (const cargoDependency of pkg.dependencies) {
        if (!cargoDependency.path) continue;
        const targetPackage = packagesByRoot.get(resolve(cargoDependency.path));
        if (!targetPackage) continue;
        const target = projectForPackage(
          targetPackage,
          projects,
          workspaceRoot,
        );
        if (!target || target === source) continue;
        const sourceFile = workspacePath(workspaceRoot, pkg.manifest_path);
        const key = `${source}\0${target}\0${sourceFile}`;
        if (seen.has(key)) continue;
        seen.add(key);
        const dependency: RawProjectGraphDependency = {
          source,
          target,
          sourceFile,
          type: DependencyType.static,
        };
        dependencies.push(dependency);
      }
    }
  }
  return dependencies.sort((a, b) =>
    `${a.source}:${a.target}:${'sourceFile' in a ? a.sourceFile : ''}`.localeCompare(
      `${b.source}:${b.target}:${'sourceFile' in b ? b.sourceFile : ''}`,
    ),
  );
}
