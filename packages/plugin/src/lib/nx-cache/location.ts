import { createHash } from 'node:crypto';
import {
  accessSync,
  constants,
  existsSync,
  lstatSync,
  readFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, posix, resolve } from 'node:path';
import { lt, valid } from 'semver';
import { isInside, readGit, realPath } from '../git-worktrees.js';
import { withoutHome } from '../run-tool.js';

const NOT_INSTALLED = "Nx isn't installed in this checkout.";

export class NxNotInstalledError extends Error {}

/** The first Nx that keeps one cache for each repository, in `~/.nx`. */
const SHARED_SINCE = '23.2.0';

/** These releases share task results with linked worktrees, but not clones. */
export const usesMainWorktree = (nx: string) =>
  !lt(nx, '22.7.0') && lt(nx, SHARED_SINCE);

/** The version is the one in `runtimePolicy.nx`, which this can't import. */
export const NX_UPGRADE = 'To upgrade Nx, run nx migrate 23.3.1.';

/** Each of these gives a checkout its own cache or its own database. */
const LOCATION_VARIABLES = [
  'NX_CACHE_DIRECTORY',
  'NX_WORKSPACE_DATA_DIRECTORY',
  'NX_PROJECT_GRAPH_CACHE_DIRECTORY',
] as const;

/** The files Nx reads before it picks a cache, in the order they win. */
const ENV_FILES = ['.local.env', '.env.local', '.env'];

/** The value of `cacheDirectory` that Nx used to write by itself. */
export const LEGACY_CACHE_DIRECTORY = '.nx/cache';

export interface CacheFinding {
  readonly id:
    | 'nx-cache-directory-set'
    | 'nx-cache-env-set'
    | 'nx-cache-fallback'
    | 'nx-cache-no-identity'
    | 'nx-cache-unknown'
    | 'nx-version-too-old';
  readonly message: string;
  /** The file that sets it, from the workspace root. */
  readonly source?: string;
  /** It comes from a file in Git, so everyone with the repository has it. */
  readonly committed: boolean;
  /** Whether it keeps this checkout from using the shared cache. */
  readonly blocks: boolean;
  readonly fix: {
    readonly commands: readonly string[];
    readonly note?: string;
  };
}

export interface CacheLocation {
  readonly root: string;
  readonly nx: string;
  /** Whether every checkout of this repository uses this cache. */
  readonly shared: boolean;
  /** Where Nx keeps the results of tasks. */
  readonly cache: string;
  /** Where Nx keeps the database that lists them. */
  readonly databases: string;
  /** What belongs to this checkout only, such as its daemon's files. */
  readonly workspaceData: string;
  readonly findings: readonly CacheFinding[];
}

export interface LocationOptions {
  readonly env?: NodeJS.ProcessEnv;
  /** A folder with Nx installed, when the checkout doesn't have it yet. */
  readonly nxFrom?: string;
}

interface NxSettings {
  readonly cacheDirectory?: unknown;
  readonly maxCacheSize?: unknown;
  readonly nxCloudId?: string;
  readonly nxCloudAccessToken?: string;
  readonly extends?: unknown;
  readonly tasksRunnerOptions?: {
    readonly default?: {
      readonly options?: { readonly cacheDirectory?: unknown };
    };
  };
  readonly targetDefaults?: unknown;
}

function readText(path: string): string | undefined {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return undefined;
  }
}

function readSettings(path: string): NxSettings | undefined {
  const source = readText(path);
  if (source === undefined) return undefined;
  // Nx accepts comments in nx.json, so this must too.
  const { parseJson } = require('@nx/devkit') as typeof import('@nx/devkit');
  try {
    const value: unknown = parseJson(source);
    return typeof value === 'object' && value !== null ? value : {};
  } catch {
    return undefined;
  }
}

/** nx.json, and the preset it extends. */
export function readNxSettings(
  root: string,
  { resolvePreset = true } = {},
): {
  readonly own: NxSettings;
  readonly merged: NxSettings;
  readonly preset?: string;
} {
  const path = join(root, 'nx.json');
  const own = readSettings(path) ?? {};
  if (!resolvePreset || typeof own.extends !== 'string' || !own.extends)
    return { own, merged: own };
  try {
    const preset = createRequire(path).resolve(own.extends);
    return {
      own,
      merged: { ...readSettings(preset), ...own },
      preset: own.extends,
    };
  } catch {
    return { own, merged: own };
  }
}

function configuredDirectory(settings: NxSettings): string | undefined {
  const value =
    settings.cacheDirectory ??
    settings.tasksRunnerOptions?.default?.options?.cacheDirectory;
  return typeof value === 'string' && value ? value : undefined;
}

/**
 * The places where Nx 22.7–23.1 can keep a result. Only read data from
 * another worktree. If a local environment can redirect the cache, leave it
 * alone rather than try to evaluate its variables or load a preset there.
 */
export function legacyCachePaths(folder: string): string[] | undefined {
  for (const name of [...ENV_FILES, '.envrc']) {
    const file = join(folder, name);
    const entry = lstatSync(file, { throwIfNoEntry: false });
    if (
      entry &&
      (!entry.isFile() ||
        readFileSync(file, 'utf8').includes('NX_CACHE_DIRECTORY'))
    )
      return undefined;
  }
  const paths = [join(folder, LEGACY_CACHE_DIRECTORY)];
  const file = join(folder, 'nx.json');
  const entry = lstatSync(file, { throwIfNoEntry: false });
  if (entry) {
    if (!entry.isFile()) return undefined;
    const own = readSettings(file);
    if (!own) return undefined;
    const directory = configuredDirectory(own);
    if (directory) paths.push(resolve(folder, directory));
  } else if (existsSync(join(folder, 'lerna.json'))) {
    paths.push(join(folder, 'node_modules/.cache/nx'));
  }
  return paths;
}

/**
 * The folder of the Nx that a checkout has. Node's own search also looks in
 * NODE_PATH, which pnpm sets for everything it starts. An Nx from there isn't
 * this checkout's.
 */
function installedNx(root: string): string | undefined {
  // Yarn's Plug'n'Play has no node_modules, and answers through Node.
  if (process.versions.pnp)
    try {
      return dirname(
        createRequire(join(root, 'package.json')).resolve('nx/package.json'),
      );
    } catch {
      return undefined;
    }
  for (let folder = resolve(root); ; folder = dirname(folder)) {
    const nx = join(folder, 'node_modules', 'nx');
    if (existsSync(join(nx, 'package.json'))) return realPath(nx);
    if (dirname(folder) === folder) return undefined;
  }
}

export function installedNxVersion(root: string): string | undefined {
  const nx = installedNx(root);
  if (nx === undefined) return undefined;
  try {
    const { version } = JSON.parse(
      readFileSync(join(nx, 'package.json'), 'utf8'),
    );
    return valid(version) ?? undefined;
  } catch {
    return undefined;
  }
}

/** Load one of Nx's own files, from the Nx that a checkout has and no other. */
export function requireFromNx(root: string, name: string): unknown {
  const nx = installedNx(root);
  if (nx === undefined) throw new NxNotInstalledError(NOT_INSTALLED);
  const load = createRequire(join(nx, 'package.json'));
  const file = load.resolve(name);
  if (!process.versions.pnp && !isInside(nx, file))
    throw new Error(`This Nx has no ${name}.`);
  return load(file);
}

/** Which of these files Git tracks. */
function trackedFiles(root: string, paths: readonly string[]): Set<string> {
  return new Set(
    (readGit(root, ['ls-files', '-z', '--', ...paths]) ?? '')
      .split('\0')
      .filter(Boolean),
  );
}

/** The value a dotenv or direnv file gives a name, or undefined. */
function assignedValue(source: string, name: string): string | undefined {
  const pattern = new RegExp(
    String.raw`^[ \t]*(?:export[ \t]+)?${name}[ \t]*=[ \t]*(.*)$`,
    'gm',
  );
  const value = [...source.matchAll(pattern)].at(-1)?.[1]?.trim();
  return value === undefined
    ? undefined
    : (/^(["'`])(.*?)\1/.exec(value)?.[2] ??
        value.replace(/(?:^|\s)#.*$/, '').trim());
}

interface EnvironmentSource {
  readonly name: (typeof LOCATION_VARIABLES)[number];
  readonly value: string;
  /** Missing when it's in the shell and no file explains it. */
  readonly file?: string;
}

/** What sets each variable for a command at the root, as Nx would read it. */
function environmentSources(
  root: string,
  env: NodeJS.ProcessEnv,
  emptyDataIsRoot: boolean,
): EnvironmentSource[] {
  const files = ENV_FILES.flatMap((file) => {
    const source = readText(join(root, file));
    return source === undefined ? [] : [{ file, source }];
  });
  const direnv = readText(join(root, '.envrc'));
  return LOCATION_VARIABLES.flatMap((name): EnvironmentSource[] => {
    // Nx 22.7–23.1 uses ?? for data paths but a truthiness check for cache.
    const allowEmpty = emptyDataIsRoot && name !== 'NX_CACHE_DIRECTORY';
    const inShell = env[name];
    if (inShell !== undefined) {
      if (!inShell && !allowEmpty) return [];
      // An Nx command loads these files itself, so they can look like the shell.
      const file =
        files.find(({ source }) => assignedValue(source, name) === inShell)
          ?.file ??
        (direnv !== undefined && assignedValue(direnv, name) !== undefined
          ? '.envrc'
          : undefined);
      return [{ name, value: inShell, ...(file ? { file } : {}) }];
    }
    for (const { file, source } of files) {
      const value = assignedValue(source, name);
      if (value !== undefined)
        return value || allowEmpty ? [{ name, value, file }] : [];
    }
    return [];
  });
}

function setsVariable(env: unknown): string | undefined {
  return typeof env === 'object' && env !== null
    ? LOCATION_VARIABLES.find((name) => Object.hasOwn(env, name))
    : undefined;
}

/** The targets in a project's file, or in targetDefaults, that set one. */
function targetsWithVariable(
  file: string,
  source: string,
): { readonly target: string; readonly name: string }[] {
  const { parseJson } = require('@nx/devkit') as typeof import('@nx/devkit');
  let value: Record<string, unknown>;
  try {
    value = parseJson(source);
  } catch {
    return [];
  }
  const targets =
    basename(file) === 'nx.json'
      ? value.targetDefaults
      : basename(file) === 'package.json'
        ? (value.nx as Record<string, unknown> | undefined)?.targets
        : value.targets;
  return Object.entries((targets ?? {}) as Record<string, unknown>).flatMap(
    ([target, settings]) => {
      const { options, configurations } = (settings ?? {}) as {
        options?: { env?: unknown };
        configurations?: Record<string, { env?: unknown } | undefined>;
      };
      const name = [options, ...Object.values(configurations ?? {})]
        .map((entry) => setsVariable(entry?.env))
        .find(Boolean);
      return name ? [{ target, name }] : [];
    },
  );
}

/**
 * Files in Git that set one of the variables: the ones Nx reads at the root,
 * and the ones it only gives to a task. The second kind matters when that task
 * runs an Nx command of its own.
 */
function committedSources(root: string): CacheFinding[] {
  // It fails when nothing matches.
  const listed = readGit(root, [
    'grep',
    '-l',
    '-z',
    '-E',
    LOCATION_VARIABLES.join('|'),
    '--',
    ':(glob)**/nx.json',
    ':(glob)**/project.json',
    ':(glob)**/package.json',
    ':(glob)**/.env*',
    ':(glob)**/.*.env',
  ]);
  if (listed === undefined) return [];
  return listed
    .split('\0')
    .filter(Boolean)
    .sort()
    .flatMap((file): CacheFinding[] => {
      const source = readText(join(root, file)) ?? '';
      if (file.endsWith('.json')) {
        if (basename(file) === 'nx.json' && file !== 'nx.json') return [];
        return targetsWithVariable(file, source).map(({ target, name }) => ({
          id: 'nx-cache-env-set',
          message: `${file} sets ${name} for the ${target} target. An Nx command that the target runs would use a cache of its own`,
          source: file,
          committed: true,
          blocks: false,
          fix: { commands: [], note: `Take ${name} out of the target's env.` },
        }));
      }
      if (/\.(?:example|sample|template|dist)$/.test(file)) return [];
      const name = LOCATION_VARIABLES.find((variable) =>
        assignedValue(source, variable),
      );
      if (!name) return [];
      const atRoot = posix.dirname(file) === '.';
      if (atRoot && (ENV_FILES.includes(file) || file === '.envrc'))
        return [environmentFinding({ name, value: '', file }, true)];
      return [
        {
          id: 'nx-cache-env-set',
          message: `${file} sets ${name} for the tasks that read it. An Nx command that one of them runs would use a cache of its own`,
          source: file,
          committed: true,
          blocks: false,
          fix: { commands: [], note: `Take ${name} out of ${file}.` },
        },
      ];
    });
}

function environmentFinding(
  { name, file }: EnvironmentSource,
  committed: boolean,
  fromMain = false,
): CacheFinding {
  const what =
    name === 'NX_CACHE_DIRECTORY'
      ? 'a cache of its own'
      : 'a cache and a database of its own';
  return {
    id: 'nx-cache-env-set',
    message: fromMain
      ? `${file ?? 'The shell'} sets ${name}. Nx resolves relative paths for task results from the main checkout`
      : file
        ? `${file} sets ${name}, so ${committed ? 'each checkout' : 'this checkout'} has ${what}`
        : `${name} is set in the shell, so this checkout has ${what}`,
    ...(file ? { source: file } : {}),
    committed,
    blocks: true,
    fix: file
      ? { commands: [], note: `Take ${name} out of ${file}.` }
      : {
          commands: [`unset ${name}`],
          note: 'Also take it out of the file that sets it, such as ~/.zshrc.',
        },
  };
}

function directoryFinding(
  root: string,
  settings: ReturnType<typeof readNxSettings>,
  fromMain = false,
): CacheFinding | undefined {
  const directory = configuredDirectory(settings.merged);
  if (directory === undefined) return undefined;
  const inPreset = configuredDirectory(settings.own) === undefined;
  const source = inPreset ? settings.preset : 'nx.json';
  const legacy =
    !inPreset && settings.own.cacheDirectory === LEGACY_CACHE_DIRECTORY;
  return {
    id: 'nx-cache-directory-set',
    message: fromMain
      ? `The main checkout's nx.json sets cacheDirectory to ${JSON.stringify(directory)}`
      : `cacheDirectory in ${source} is ${JSON.stringify(directory)}, so ${isAbsolute(directory) ? 'Nx keeps its database apart from the cache' : 'each checkout has a cache of its own'}`,
    ...(source ? { source } : {}),
    committed: !inPreset && trackedFiles(root, ['nx.json']).has('nx.json'),
    blocks: true,
    fix: fromMain
      ? { commands: [], note: 'Review this setting in the main checkout.' }
      : legacy
        ? {
            commands: ['megamono tidy'],
            note: "It's the old default, so tidy can remove it.",
          }
        : {
            commands: [],
            note: `Take cacheDirectory out of ${source}, or keep it if you want the cache there.`,
          },
  };
}

/** What only a file in Git can cause. The weekly health report has these. */
export function committedCacheFindings(root: string): readonly CacheFinding[] {
  const directory = directoryFinding(root, readNxSettings(root));
  return [
    ...(directory?.committed ? [directory] : []),
    ...committedSources(root),
  ];
}

/** The agent tool that runs this command, when it says so. */
function agentTool(env: NodeJS.ProcessEnv): string | undefined {
  if (env.CODEX_SANDBOX || env.CODEX_SANDBOX_NETWORK_DISABLED) return 'Codex';
  if (env.CLAUDECODE) return 'Claude Code';
  if (env.GEMINI_SANDBOX || env.GEMINI_CLI) return 'Gemini CLI';
  if (env.CURSOR_SANDBOX || env.CURSOR_AGENT) return 'Cursor';
  return undefined;
}

const TEMPORARY_HOME = 'Your home folder is in /tmp, which Nx refuses';

/** Newer versions of Nx refuse all of `/tmp`, and say so with this function. */
function homeIsTemporary(home: string, nxFrom: string): boolean {
  try {
    const { homeDirIsDistinctFromSharedTmp } = requireFromNx(
      nxFrom,
      'nx/src/utils/nx-tmp-dir',
    ) as {
      homeDirIsDistinctFromSharedTmp?: () => boolean;
    };
    if (homeDirIsDistinctFromSharedTmp)
      return !homeDirIsDistinctFromSharedTmp();
  } catch {
    // Nx moved it, so check for the one folder that every version refuses.
  }
  return realPath(home) === realPath('/tmp/.nx');
}

/**
 * Why Nx can't use its folder in the home folder, or undefined when it can.
 * Nx makes each level itself, owned by the user, and writes to both ends.
 */
function homeProblem(
  home: string,
  id: string,
  nxFrom: string,
): string | undefined {
  const folders = [
    home,
    join(home, id),
    join(home, id, 'cache'),
    join(home, id, 'databases'),
  ];
  const canWrite = (folder: string) => {
    try {
      accessSync(folder, constants.W_OK | constants.X_OK);
      return true;
    } catch {
      return false;
    }
  };
  if (homeIsTemporary(home, nxFrom)) return TEMPORARY_HOME;
  for (const folder of folders) {
    const shown = withoutHome(folder);
    let stats;
    try {
      stats = lstatSync(folder);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT')
        return `${shown} can't be read`;
      const parent = dirname(folder);
      if (canWrite(parent)) continue;
      // Its own parent was missing too, and Nx would make both.
      if (!existsSync(parent)) continue;
      return `${shown} isn't there, and it can't be made`;
    }
    if (stats.isSymbolicLink()) return `${shown} is a link, which Nx refuses`;
    if (!stats.isDirectory()) return `${shown} isn't a folder`;
    if (process.getuid && stats.uid !== process.getuid())
      return `${shown} belongs to another user`;
    if (!canWrite(folder)) return `${shown} can't be written to`;
  }
  return undefined;
}

function fallbackFinding(
  problem: string,
  env: NodeJS.ProcessEnv,
): CacheFinding {
  const base = {
    id: 'nx-cache-fallback' as const,
    committed: false,
    blocks: true,
  };
  const message = `${problem}, so Nx uses this checkout's own .nx folder`;
  if (problem.endsWith('belongs to another user'))
    return {
      ...base,
      message,
      fix: {
        commands: ['sudo chown -R "$(id -un)" ~/.nx'],
        note: 'This happens after sudo nx.',
      },
    };
  if (problem === TEMPORARY_HOME)
    return {
      ...base,
      message,
      fix: { commands: [], note: 'Set HOME to a folder outside /tmp.' },
    };
  const tool = agentTool(env);
  return {
    ...base,
    message: `${message}. ${tool ? `${tool} can run commands in a sandbox, which causes this` : 'An agent sandbox can cause this'}`,
    fix: {
      commands: [],
      note: `Let ${tool ?? 'the tool that runs your commands'} write to ~/.nx.`,
    },
  };
}

type WorkspaceId = (root: string, settings: NxSettings) => string | null;

/** Nx's own rule for which checkouts belong together. */
function nxWorkspaceId(from: string): WorkspaceId | undefined {
  try {
    const { generateWorkspaceId } = requireFromNx(
      from,
      'nx/src/utils/workspace-id',
    ) as { generateWorkspaceId?: WorkspaceId };
    return typeof generateWorkspaceId === 'function'
      ? generateWorkspaceId
      : undefined;
  } catch {
    return undefined;
  }
}

/** `~/.nx` itself, which holds one folder for each repository. */
export function nxHome(): string {
  return join(homedir(), '.nx');
}

const folderFor = (id: string) =>
  createHash('sha256').update(id).digest('hex').slice(0, 16);

/**
 * The name of this repository's folder in `~/.nx`, whether this checkout uses
 * it or not. Undefined when Nx can't tell.
 */
export function sharedFolderName(
  root: string,
  nxFrom = root,
): string | undefined {
  const id = nxWorkspaceId(nxFrom)?.(root, readNxSettings(root).merged);
  return id ? folderFor(id) : undefined;
}

/** Mirror the fallback in Nx's cache-directory and db-connection modules. */
function mainWorktree(root: string, nxFrom: string): string {
  try {
    const { getMainWorktreeRoot } = requireFromNx(nxFrom, 'nx/src/native') as {
      getMainWorktreeRoot: (root: string) => string | null;
    };
    return getMainWorktreeRoot(root) || root;
  } catch {
    return root;
  }
}

/**
 * Where Nx keeps this checkout's task cache, and why it isn't the shared one.
 * It reads what Nx reads, and asks Nx for the repository's ID. Nx's own files
 * make folders in `~/.nx` when they load, so a command that only reads sets
 * NX_CACHE_DIRECTORY for itself first, and passes the environment it had.
 */
export function cacheLocation(
  root: string,
  { env = process.env, nxFrom = root }: LocationOptions = {},
): CacheLocation {
  const nx = installedNxVersion(nxFrom);
  if (nx === undefined) throw new NxNotInstalledError(NOT_INSTALLED);
  const legacy = usesMainWorktree(nx);
  const taskRoot = legacy ? mainWorktree(root, nxFrom) : root;
  const fromMain = taskRoot !== root;
  // Nx 22.7–23.1 reads only the main checkout's nx.json for this path.
  // Resolving its preset can load code in that checkout under Plug'n'Play.
  const settings = readNxSettings(taskRoot, { resolvePreset: !legacy });
  const variables = environmentSources(root, env, legacy);
  const tracked = trackedFiles(root, [...ENV_FILES, '.envrc']);
  const committed = committedSources(root);
  const active = variables.map((entry) =>
    environmentFinding(
      entry,
      entry.file ? tracked.has(entry.file) : false,
      fromMain,
    ),
  );
  const directory = directoryFinding(taskRoot, settings, fromMain);
  const findings: CacheFinding[] = [
    ...(directory ? [directory] : []),
    ...active,
    // A file that isn't in effect here, such as .envrc without direnv.
    ...committed
      .filter(
        ({ source }) => !active.some((finding) => finding.source === source),
      )
      .map((finding) => ({ ...finding, blocks: false })),
  ];

  const value = (name: string) =>
    variables.find((entry) => entry.name === name)?.value;
  const at = (base: string, path: string) =>
    isAbsolute(path) ? path : join(base, path);
  const lerna = (base: string) =>
    legacy &&
    !existsSync(join(base, 'nx.json')) &&
    existsSync(join(base, 'lerna.json'));
  const dataAt = (base: string) =>
    at(
      base,
      value('NX_WORKSPACE_DATA_DIRECTORY') ??
        value('NX_PROJECT_GRAPH_CACHE_DIRECTORY') ??
        (lerna(base)
          ? 'node_modules/.cache/nx-workspace-data'
          : '.nx/workspace-data'),
    );
  const own = {
    root,
    nx,
    shared: false,
    cache: at(
      taskRoot,
      value('NX_CACHE_DIRECTORY') ??
        configuredDirectory(settings.merged) ??
        (lerna(taskRoot) ? 'node_modules/.cache/nx' : LEGACY_CACHE_DIRECTORY),
    ),
    databases: dataAt(taskRoot),
    workspaceData: dataAt(root),
  };
  if (lt(nx, SHARED_SINCE))
    return {
      ...own,
      findings: [
        ...findings,
        {
          id: 'nx-version-too-old',
          message: `Nx ${nx} has no shared cache in ~/.nx. Nx ${SHARED_SINCE} and later do`,
          committed: false,
          blocks: true,
          fix: { commands: [], note: NX_UPGRADE },
        },
      ],
    };
  if (findings.some(({ blocks }) => blocks)) return { ...own, findings };

  const workspaceId = nxWorkspaceId(nxFrom);
  if (!workspaceId)
    return {
      ...own,
      findings: [
        ...findings,
        {
          id: 'nx-cache-unknown',
          message: `Nx ${nx} picks its cache in a way that this version of Megamono doesn't know`,
          committed: false,
          blocks: true,
          fix: { commands: [], note: 'Update @megamono/plugin.' },
        },
      ],
    };
  const id = workspaceId(root, settings.merged);
  if (!id)
    return {
      ...own,
      findings: [
        ...findings,
        {
          id: 'nx-cache-no-identity',
          message:
            readGit(root, ['rev-parse', '--git-dir']) === undefined
              ? "This isn't a Git repository, so Nx can't tell which checkouts belong together"
              : "This repository has no remote, and Nx can't see its first commit, so it can't tell which checkouts belong together",
          committed: false,
          blocks: true,
          fix: {
            commands: ['git remote add origin <url>'],
            note: 'Use the address of your repository.',
          },
        },
      ],
    };
  const folder = folderFor(id);
  const problem = homeProblem(nxHome(), folder, nxFrom);
  if (problem)
    return { ...own, findings: [...findings, fallbackFinding(problem, env)] };
  return {
    ...own,
    shared: true,
    cache: join(nxHome(), folder, 'cache'),
    databases: join(nxHome(), folder, 'databases'),
    findings,
  };
}
