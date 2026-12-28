import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { isAbsolute, join, posix } from 'node:path';
import { compare, coerce, satisfies } from 'semver';
import { projectPortName } from './agents/map';
import {
  DEFAULT_MEGAMONO_CONFIG,
  readMegamonoConfig,
  type MegamonoConfig,
} from './config';
import { worktreeAndCacheFindings } from './doctor-cache';
import { appleCheck } from './doctor-check-apple.js';
import { goCheck } from './doctor-check-go';
import { laravelChecks, phpCheck } from './doctor-check-php.js';
import { pythonCheck } from './doctor-check-python';
import { ownRustToolchain, rustCheck } from './doctor-check-rust.js';
import {
  loadWorkspaceProjects,
  pluginName,
  readNxPlugins,
  type WorkspaceProjects,
} from './doctor-graph';
import { portFindings } from './doctor-ports';
import {
  doctorReport,
  isDoctorFinding,
  NOT_ADOPTED_NOTE,
  type DoctorReport,
} from './doctor-report.js';
import { serviceFindings } from './doctor-services';
import {
  repositoryPackageManager,
  toolchainFindings,
} from './doctor-toolchain.js';
import type {
  DoctorCheck,
  DoctorContext,
  DoctorFinding,
  DoctorProject,
} from './doctor-types.js';
import {
  ENV_CONTRACT,
  missingEnvNames,
  parseEnvContract,
} from './env-contract';
import { packageManagerExec } from './package-manager';
import { findRenamedNativePhpPackage } from './renamed-packages';
import { findTool, OFFLINE_ENVIRONMENT, runTool } from './run-tool.js';
import { RUNTIME_POLICY } from './workspace-runtime';

/**
 * The check for each toolchain. A registered plugin that exports `doctorChecks`
 * replaces the ones with the same ID and adds its own, so these cover
 * repositories without that plugin. Go and Python have no plugin yet.
 */
const BUILT_IN_CHECKS: readonly DoctorCheck[] = [
  appleCheck,
  rustCheck,
  phpCheck,
  goCheck,
  pythonCheck,
  ...laravelChecks,
];

/** The plugin that asks a toolchain for its projects. The others read files. */
const CARGO_PLUGIN = '@megamono/nx-cargo';

const MAX_FILE = 5 * 1024 * 1024;

export interface DoctorOptions {
  readonly root: string;
  readonly project?: string;
  /** The environment before doctor's own changes to it. */
  readonly env?: NodeJS.ProcessEnv;
  /** For tests. */
  readonly platform?: NodeJS.Platform;
  readonly node?: string;
  readonly nodePath?: string;
  readonly toolTimeout?: number;
  readonly checkTimeout?: number;
  readonly loadProjects?: typeof loadWorkspaceProjects;
}

export function doctorContext({
  root,
  platform = process.platform,
  toolTimeout,
}: DoctorOptions): DoctorContext {
  const inside = (path: string) =>
    !isAbsolute(path) && !path.split(/[\\/]/).includes('..');
  return {
    root,
    platform,
    read(path) {
      if (!inside(path)) return undefined;
      try {
        const file = join(root, path);
        const { size } = statSync(file);
        return size > MAX_FILE ? undefined : readFileSync(file, 'utf8');
      } catch {
        return undefined;
      }
    },
    run: (command, args, { cwd = '.', env } = {}) =>
      runTool(command, args, {
        cwd: inside(cwd) ? join(root, cwd) : root,
        env: { ...OFFLINE_ENVIRONMENT, ...env },
        ...(toolTimeout ? { timeout: toolTimeout } : {}),
      }),
    which: (command) => findTool(command),
    satisfies: (version, range) => satisfies(version, range),
    compareVersions(left, right) {
      return compare(coerce(left) ?? '0.0.0', coerce(right) ?? '0.0.0');
    },
  };
}

/** Files that Git knows about or would add. It reads, and never locks. */
function repositoryFiles(root: string): string[] {
  try {
    return execFileSync(
      'git',
      ['ls-files', '-z', '--cached', '--others', '--exclude-standard'],
      {
        cwd: root,
        encoding: 'utf8',
        env: { ...process.env, ...OFFLINE_ENVIRONMENT },
        maxBuffer: 256 * 1024 * 1024,
        stdio: ['ignore', 'pipe', 'ignore'],
        timeout: 20_000,
      },
    )
      .split('\0')
      .filter(Boolean);
  } catch {
    return [];
  }
}

function readObject(
  context: Pick<DoctorContext, 'read'>,
  path: string,
): Record<string, unknown> {
  try {
    const value: unknown = JSON.parse(context.read(path) ?? '{}');
    return typeof value === 'object' && value !== null
      ? (value as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

/** The projects that say so in a file, for when Nx can't list them. */
function declaredProjects(
  context: DoctorContext,
  files: readonly string[],
): DoctorProject[] {
  const projects = new Map<string, DoctorProject>();
  for (const path of files) {
    const file = posix.basename(path);
    if (file !== 'project.json' && file !== 'package.json') continue;
    const manifest = readObject(context, path);
    const nx = (
      file === 'package.json' ? manifest.nx : manifest
    ) as Partial<DoctorProject> | null;
    if (typeof nx !== 'object' || nx === null) continue;
    const root = posix.dirname(path);
    const current = projects.get(root);
    const name = [nx.name, current?.name, manifest.name].find(
      (value): value is string => typeof value === 'string',
    );
    projects.set(root, {
      name: name ?? root,
      root,
      tags: [
        ...(current?.tags ?? []),
        ...(Array.isArray(nx.tags)
          ? nx.tags.filter((tag) => typeof tag === 'string')
          : []),
      ],
      targets: {
        ...current?.targets,
        ...(typeof nx.targets === 'object' ? nx.targets : {}),
      },
    });
  }
  return [...projects.values()];
}

/** Folders with a toolchain's manifest, for when its plugin found nothing. */
function projectsFromManifests(
  { manifests, platform }: DoctorCheck,
  files: readonly string[],
): DoctorProject[] {
  const roots = files
    .filter((path) => manifests.includes(posix.basename(path)))
    .map((path) => posix.dirname(path))
    .map((root) => (root.endsWith('.xcodeproj') ? posix.dirname(root) : root));
  return [...new Set(roots)].sort().map((root) => ({
    name: root === '.' ? 'the root project' : root,
    root,
    tags: [`platform:${platform}`],
    targets: {},
  }));
}

/** The checks from the repository's installed plugins, over the built-in ones. */
function availableChecks(root: string): readonly DoctorCheck[] {
  const checks = new Map(BUILT_IN_CHECKS.map((check) => [check.id, check]));
  const load = createRequire(join(root, 'package.json'));
  for (const entry of readNxPlugins(root)) {
    const name = pluginName(entry);
    // Nx's own plugins have none, and a path is the repository's own code.
    if (!/^(?:@[\w.-]+\/)?[\w.-]+$/.test(name) || /^(?:@nx\/|\.)/.test(name))
      continue;
    try {
      const file = realpathSync(load.resolve(name));
      if (!name.startsWith('@megamono/') && !file.includes('/node_modules/'))
        continue;
      const { doctorChecks } = load(name) as { doctorChecks?: unknown };
      for (const check of Array.isArray(doctorChecks)
        ? (doctorChecks as DoctorCheck[])
        : [])
        if (typeof check?.id === 'string' && typeof check.run === 'function')
          checks.set(check.id, check);
    } catch {
      // Not installed, or it doesn't load. Nx reports that on its next command.
    }
  }
  return [...checks.values()];
}

class CheckTimeout extends Error {}

/** Another package's check can return anything, or never finish. */
async function runCheck(
  check: DoctorCheck,
  context: DoctorContext,
  projects: readonly DoctorProject[],
  timeout: number,
): Promise<readonly DoctorFinding[]> {
  let timer: NodeJS.Timeout | undefined;
  try {
    const findings: unknown = await Promise.race([
      check.run(context, projects),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new CheckTimeout()), timeout);
      }),
    ]);
    if (!Array.isArray(findings) || !findings.every(isDoctorFinding))
      throw new TypeError('A check has to return a list of findings.');
    return findings;
  } finally {
    clearTimeout(timer);
  }
}

/** A project and everything it depends on. */
function withDependencies(
  { projects, dependencies }: WorkspaceProjects,
  name: string,
): DoctorProject[] {
  const wanted = new Set<string>();
  const queue = [name];
  for (let next = queue.pop(); next !== undefined; next = queue.pop()) {
    if (wanted.has(next)) continue;
    wanted.add(next);
    queue.push(...(dependencies[next] ?? []));
  }
  return projects.filter((project) => wanted.has(project.name));
}

function tagged({ tags }: DoctorProject, platform: string): boolean {
  return tags.includes(`platform:${platform}`);
}

function envFindings(
  context: DoctorContext,
  projects: readonly DoctorProject[],
): DoctorFinding[] {
  return projects.flatMap((project): DoctorFinding[] => {
    const path = posix.join(project.root, ENV_CONTRACT);
    const source = context.read(path);
    if (source === undefined) return [];
    const where = project.root === '.' ? project.name : project.root;
    const base = {
      id: `env:${project.root}`,
      category: 'env' as const,
      neededBy: [project.name],
    };
    const contract = parseEnvContract(
      source,
      project.tags.flatMap((tag) => /^platform:(.+)$/.exec(tag)?.[1] ?? []),
    );
    if (!contract)
      return [
        {
          ...base,
          status: 'warning',
          message: `${path} isn't a valid contract, so its names weren't checked`,
        },
      ];
    const names = missingEnvNames(contract, (file) =>
      context.read(posix.join(project.root, file)),
    );
    if (names.length === 0)
      return [
        {
          ...base,
          status: 'ok',
          message: `${where}: every required name is set`,
        },
      ];
    return [
      {
        ...base,
        status: 'missing',
        message: `${where}: ${names.join(', ')}`,
        names,
        fix: {
          commands: [],
          note: `add ${names.length === 1 ? 'it' : 'them'} to ${posix.join(project.root, contract.files[0])} (see ${ENV_CONTRACT})`,
        },
      },
    ];
  });
}

function appPorts(
  ports: MegamonoConfig['ports'],
  projects: readonly DoctorProject[],
  all: boolean,
): Map<number, string[]> {
  const apps = new Map<number, string[]>();
  const add = (port: number, name: string) =>
    apps.set(port, [...(apps.get(port) ?? []), name]);
  const used = new Set<string>();
  for (const project of projects) {
    const key = projectPortName(ports, {
      ...project,
      targets: Object.keys(project.targets),
    });
    if (key === undefined || used.has(key)) continue;
    used.add(key);
    add(ports[key], project.name);
  }
  if (all)
    for (const [key, port] of Object.entries(ports))
      if (!used.has(key)) add(port, key);
  return new Map([...apps].sort(([left], [right]) => left - right));
}

/** Everything a repository's projects need. It only reads. */
export async function runDoctor(options: DoctorOptions): Promise<DoctorReport> {
  const { root, project } = options;
  const context = doctorContext(options);
  const { platform } = context;
  const exists = (path: string) => existsSync(join(root, path));
  const manager =
    repositoryPackageManager({ context, exists }).selected ?? 'npm';
  const nxCommand = (...args: string[]) =>
    packageManagerExec(manager, 'nx', args).display;

  const registered = readNxPlugins(root).map(pluginName);
  // That plugin runs cargo at the root, and doctor doesn't run the repository's.
  const withoutCargo =
    registered.includes(CARGO_PLUGIN) && ownRustToolchain(context);
  const graph = await (options.loadProjects ?? loadWorkspaceProjects)(root, {
    skip: withoutCargo ? [CARGO_PLUGIN] : [],
  });
  let complete = graph !== undefined && !withoutCargo;
  let files: readonly string[] | undefined;
  const listFiles = () => (files ??= repositoryFiles(root));
  const workspace: WorkspaceProjects = graph ?? {
    projects: declaredProjects(context, listFiles()),
    dependencies: {},
  };
  if (
    project !== undefined &&
    !workspace.projects.some(({ name }) => name === project)
  )
    return doctorReport([], {
      complete: false,
      platform,
      project,
      error: {
        code: 'invalid-options',
        message: `There's no project named ${project}. To list them, run: ${nxCommand('show', 'projects')}`,
      },
    });
  const projects =
    project === undefined
      ? workspace.projects
      : withDependencies(workspace, project);

  /** Crates that Nx left out, because cargo is missing or can't read them. */
  const missedCrates = (check: DoctorCheck): DoctorProject[] => {
    if (
      check.platform !== 'rust' ||
      project !== undefined ||
      !registered.includes(CARGO_PLUGIN)
    )
      return [];
    // A Tauri app's crate is in its src-tauri folder.
    const known = new Set(
      workspace.projects.flatMap(({ root }) => [
        root,
        posix.join(root, 'src-tauri'),
      ]),
    );
    const missed = projectsFromManifests(check, listFiles()).filter(
      (entry) => !known.has(entry.root),
    );
    return withoutCargo ||
      !workspace.projects.some((entry) => tagged(entry, check.platform))
      ? missed
      : missed.filter(({ root }) =>
          check.manifests.some((file) => {
            const source = context.read(posix.join(root, file));
            return source !== undefined && check.broken?.(source);
          }),
        );
  };
  const checkTimeout = options.checkTimeout ?? 60_000;
  const toolchains = availableChecks(root).map(
    async (check): Promise<readonly DoctorFinding[]> => {
      let selected: readonly DoctorProject[] = [];
      try {
        selected = [
          ...projects.filter((entry) => tagged(entry, check.platform)),
          ...missedCrates(check),
        ].filter((entry) => check.applies?.(entry, context) ?? true);
        return selected.length === 0
          ? []
          : await runCheck(check, context, selected, checkTimeout);
      } catch (error) {
        complete = false;
        const seconds = Math.ceil(checkTimeout / 1000);
        return [
          {
            id: check.id,
            category: 'toolchain',
            status: 'warning',
            message:
              error instanceof CheckTimeout
                ? `The ${check.id} check didn't finish within ${seconds} ${seconds === 1 ? 'second' : 'seconds'}`
                : `The ${check.id} check stopped before it finished`,
            neededBy: selected.map(({ name }) => name),
          },
        ];
      }
    },
  );

  let config: MegamonoConfig = DEFAULT_MEGAMONO_CONFIG;
  const settings: DoctorFinding[] = [];
  if (exists('megamono.json')) {
    try {
      config = await readMegamonoConfig(root);
    } catch {
      complete = false;
      settings.push({
        id: 'megamono.json',
        category: 'package',
        status: 'warning',
        message:
          "megamono.json isn't valid, so services and ports weren't checked",
        neededBy: [],
        fix: {
          commands: [nxCommand('run', 'megamono:check')],
          note: 'Run it to see why.',
        },
      });
    }
  } else settings.push(NOT_ADOPTED_NOTE);

  const renamed = findRenamedNativePhpPackage(
    { exists, read: (path) => context.read(path) ?? null },
    { packageManager: manager },
  );
  const renamedNote = renamed?.message
    .replace(`${renamed.from} was renamed to ${renamed.to}.`, '')
    .replace(/Replace it with: .*$/s, '')
    .trim();
  if (renamed)
    settings.push({
      id: `package:${renamed.from}`,
      category: 'package',
      status: 'warning',
      message: `${renamed.from} was renamed to ${renamed.to}`,
      neededBy: [],
      fix: {
        commands: renamed.commands,
        // What the commands can't do, such as an entry to delete by hand.
        ...(renamedNote ? { note: renamedNote } : {}),
      },
    });
  if (!graph)
    settings.push({
      id: 'graph',
      category: 'graph',
      status: 'warning',
      message:
        "Nx couldn't list the projects, so doctor used their files and may have missed some",
      neededBy: [],
      fix: {
        commands: [nxCommand('show', 'projects')],
        note: 'Run it to see why.',
      },
    });

  const databases = Object.values(config.databases).map(
    (database) => database.project,
  );
  const needsServices =
    project === undefined ||
    databases.length === 0 ||
    projects.some(({ name }) => databases.includes(name));
  const findings = await Promise.all([
    toolchainFindings({
      root,
      ...(options.toolTimeout ? { timeout: options.toolTimeout } : {}),
      context,
      exists,
      policy: RUNTIME_POLICY,
      node: options.node ?? process.version,
      nodePath: options.nodePath ?? process.execPath,
      platform,
    }),
    settings,
    ...toolchains,
    needsServices ? serviceFindings(context, config.services) : [],
    envFindings(context, projects),
    portFindings(
      appPorts(config.ports, projects, project === undefined),
      platform,
    ),
    // They're about the whole repository, and one project doesn't need them.
    project === undefined
      ? worktreeAndCacheFindings({
          root,
          context,
          config,
          manager,
          projects,
          policy: RUNTIME_POLICY,
          upgradeNx: (version) => nxCommand('migrate', version),
          ...(options.env ? { env: options.env } : {}),
        })
      : [],
  ]);
  return doctorReport(findings.flat(), {
    complete,
    platform,
    ...(project === undefined ? {} : { project }),
  });
}
