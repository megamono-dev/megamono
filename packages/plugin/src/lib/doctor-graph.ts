import type { ProjectGraph } from '@nx/devkit';
import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DoctorProject } from './doctor-types.js';
import { isWorkspaceProjectRoot } from './resolved-projects';
import { OFFLINE_ENVIRONMENT } from './run-tool.js';

/** The part of Nx's graph that doctor uses. */
export interface WorkspaceProjects {
  readonly projects: readonly DoctorProject[];
  /** Project names, each with the projects it depends on. */
  readonly dependencies: Readonly<Record<string, readonly string[]>>;
}

type PluginEntry =
  string | { readonly plugin?: unknown; readonly [setting: string]: unknown };
interface NxJson {
  readonly extends?: string;
  readonly plugins?: readonly PluginEntry[];
}

export function pluginName(entry: PluginEntry): string {
  const name = typeof entry === 'string' ? entry : entry?.plugin;
  return typeof name === 'string' ? name : '';
}

function parseNxJson(source: string): NxJson {
  // Nx accepts comments in nx.json, so this must too.
  const { parseJson } = require('@nx/devkit') as typeof import('@nx/devkit');
  const value: unknown = parseJson(source);
  return typeof value === 'object' && value !== null ? value : {};
}

/** nx.json with what it extends, or an empty object when it can't be read. */
export function readNxPlugins(root: string): readonly PluginEntry[] {
  try {
    const path = join(root, 'nx.json');
    const own = parseNxJson(fs.readFileSync(path, 'utf8'));
    if (own.plugins || !own.extends) return own.plugins ?? [];
    const base = createRequire(path).resolve(own.extends);
    return parseNxJson(fs.readFileSync(base, 'utf8')).plugins ?? [];
  } catch {
    return [];
  }
}

/** Lists the Apple projects without running their Package.swift. */
export const appleProjects = join(__dirname, 'doctor-apple-projects.js');

/**
 * Only Megamono's own plugins, next to what Nx always loads. The others run a
 * project's config files, such as vite.config.ts, to add targets. Doctor needs
 * no targets from them, and must not run the project's code.
 */
export function doctorPlugins(
  plugins: readonly PluginEntry[],
  skip: readonly string[] = [],
): readonly PluginEntry[] {
  return plugins.flatMap((entry) => {
    const name = pluginName(entry);
    if (!/^@megamono\/nx-[\w-]+$/.test(name) || skip.includes(name)) return [];
    if (name !== '@megamono/nx-apple') return [entry];
    return [
      typeof entry === 'string'
        ? appleProjects
        : { ...entry, plugin: appleProjects },
    ];
  });
}

/** A graph, and what Megamono's plugins said they couldn't read for it. */
export type LoadedGraph = ProjectGraph & {
  readonly warnings?: readonly string[];
};

/** Which plugins to load: all of them, or Megamono's own without some. */
type GraphRequest = 'every-plugin' | { readonly skip: readonly string[] };

/**
 * Nx reads nx.json from disk with no way to pass another, so replace what it
 * reads in this process.
 */
function keepOnlyOwnPlugins(root: string, skip: readonly string[]): void {
  const path = join(root, 'nx.json');
  const filtered = JSON.stringify({
    ...parseNxJson(fs.readFileSync(path, 'utf8')),
    plugins: doctorPlugins(readNxPlugins(root), skip),
  });
  const paths: unknown[] = [path, join(fs.realpathSync(root), 'nx.json')];
  const shared = require('node:fs') as { readFileSync: unknown };
  const read = shared.readFileSync as (...args: unknown[]) => unknown;
  shared.readFileSync = (file: unknown, ...rest: unknown[]) =>
    paths.includes(file)
      ? rest[0]
        ? filtered
        : Buffer.from(filtered)
      : read(file, ...rest);
}

/**
 * A Megamono plugin that can't read a project, for example because cargo isn't
 * installed, leaves it out and says so on stderr. Nx still succeeds, so without
 * these lines the graph looks whole.
 */
function pluginWarnings(root: string): Set<string> {
  const warnings = new Set<string>();
  process.stderr.write = ((chunk: string | Uint8Array) => {
    for (const line of String(chunk).split(/\r?\n/))
      if (/^@megamono\/[\w-]+: ./.test(line))
        warnings.add(line.replaceAll(`${root}/`, '').trim());
    return true;
  }) as typeof process.stderr.write;
  return warnings;
}

/** Runs in its own process, so nothing it changes reaches the command. */
async function sendGraph(root: string, request: GraphRequest): Promise<void> {
  process.chdir(root);
  const warnings = pluginWarnings(root);
  if (request !== 'every-plugin') keepOnlyOwnPlugins(root, request.skip);
  // The repository's own Nx, which this plugin's peer dependency can miss.
  const { createProjectGraphAsync } = createRequire(join(root, 'package.json'))(
    '@nx/devkit',
  ) as typeof import('@nx/devkit');
  const graph: ProjectGraph = await createProjectGraphAsync({
    exitOnError: false,
  });
  const { nodes, dependencies } = graph;
  process.send?.({ nodes, dependencies, warnings: [...warnings].sort() }, () =>
    process.exit(0),
  );
}

function workspaceProjects(graph: ProjectGraph): WorkspaceProjects {
  const nodes = Object.entries(graph.nodes).filter(([, { data }]) =>
    isWorkspaceProjectRoot(data.root),
  );
  return {
    projects: nodes.map(([name, { data }]) => ({
      name,
      root: data.root,
      ...(data.projectType ? { projectType: data.projectType } : {}),
      tags: data.tags ?? [],
      targets: Object.fromEntries(
        Object.entries(data.targets ?? {}).map(([target, { options }]) => [
          target,
          options ? { options } : {},
        ]),
      ),
    })),
    dependencies: Object.fromEntries(
      nodes.map(([name]) => [
        name,
        (graph.dependencies[name] ?? []).map(({ target }) => target),
      ]),
    ),
  };
}

/** The projects that doctor needs, or undefined when Nx can't list them. */
export async function loadWorkspaceProjects(
  root: string,
  {
    skip = [],
    timeout = 60_000,
  }: {
    readonly skip?: readonly string[];
    readonly timeout?: number;
  } = {},
): Promise<WorkspaceProjects | undefined> {
  const graph = await graphFromNx(root, { skip }, timeout);
  return graph && workspaceProjects(graph);
}

/**
 * The same graph as `nx graph`, with what every plugin adds, or undefined when
 * Nx can't make it. Nx's own plugins read the projects' config files for this.
 */
export function loadProjectGraph(
  root: string,
  timeout = 300_000,
): Promise<LoadedGraph | undefined> {
  return graphFromNx(root, 'every-plugin', timeout);
}

/**
 * Everything Nx writes goes in a temporary folder, and the daemon and Nx Cloud
 * stay off.
 */
async function graphFromNx(
  root: string,
  request: GraphRequest,
  timeout: number,
): Promise<LoadedGraph | undefined> {
  const data = await mkdtemp(join(tmpdir(), 'megamono-graph-'));
  try {
    return await new Promise((done) => {
      const child = spawn(
        process.execPath,
        [__filename, root, JSON.stringify(request)],
        {
          cwd: data,
          detached: process.platform !== 'win32',
          stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
          env: {
            ...process.env,
            ...OFFLINE_ENVIRONMENT,
            NX_DAEMON: 'false',
            NX_NO_CLOUD: 'true',
            NX_ISOLATE_PLUGINS: 'false',
            NX_WORKSPACE_ROOT_PATH: root,
            NX_WORKSPACE_DATA_DIRECTORY: join(data, 'workspace-data'),
            NX_PROJECT_GRAPH_CACHE_DIRECTORY: join(data, 'workspace-data'),
            NX_CACHE_DIRECTORY: join(data, 'cache'),
            NX_NATIVE_FILE_CACHE_DIRECTORY: join(data, 'native'),
            NX_SOCKET_DIR: join(data, 'socket'),
            NX_PERF_LOGGING: 'false',
            NX_VERBOSE_LOGGING: 'false',
            TMPDIR: data,
          },
        },
      );
      let result: LoadedGraph | undefined;
      const timer = setTimeout(() => {
        try {
          if (child.pid && process.platform !== 'win32')
            process.kill(-child.pid, 'SIGKILL');
          else child.kill('SIGKILL');
        } catch {
          // It has already ended.
        }
        done(undefined);
      }, timeout);
      child.once('message', (message) => {
        result = message as LoadedGraph;
      });
      child.once('error', () => {
        clearTimeout(timer);
        done(undefined);
      });
      child.once('exit', () => {
        clearTimeout(timer);
        done(result);
      });
    });
  } finally {
    await rm(data, { recursive: true, force: true, maxRetries: 3 }).catch(
      () => undefined,
    );
  }
}

if (require.main === module)
  sendGraph(process.argv[2], JSON.parse(process.argv[3]) as GraphRequest).catch(
    // The command says that it failed, and names the command that shows why.
    () => process.exit(1),
  );
