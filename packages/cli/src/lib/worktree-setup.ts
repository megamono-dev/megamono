import {
  constants,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
} from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { pluginEntry } from './doctor.js';
import { isInside, readGit, type GitWorktree } from './git-worktrees.js';
import {
  packageManagerAdapter,
  type PackageManager,
} from './package-manager.js';
import type { SetupReport } from './worktree-report.js';
import { changeGit } from './worktree-git.js';
import { rememberCopies } from './worktree-local-files.js';
import { SettingsError, worktreeSettings } from './worktree-settings.js';
import { baseBranch, type BaseBranch } from './worktree-state.js';

export interface SetupIo {
  /** Print a line about what's happening, unless only JSON is wanted. */
  say(message: string): void;
  /** Run a program in a folder. Its output never goes to the JSON. */
  run(
    command: string,
    args: readonly string[],
    cwd: string,
  ): Promise<{ readonly exitCode: number }>;
  /** Run a program and read what it prints. */
  read(
    command: string,
    args: readonly string[],
    cwd: string,
  ): Promise<{ readonly exitCode: number; readonly stdout?: string }>;
  /** Throws an error with a message for people when there's no answer. */
  packageManager(root: string): Promise<PackageManager>;
}

/** Bring the base branch up to date, or say why that didn't work. */
export function fetchBase(
  folder: string,
  base: BaseBranch | undefined,
): string[] {
  if (!base?.remote) return [];
  // A remote that never answers must not stop a worktree from being made.
  const { ok, message } = changeGit(folder, ['fetch', base.remote], 120_000);
  return ok
    ? []
    : [
        `Fetching ${base.remote} failed, so ${base.name} can be out of date here. ${message}`.trim(),
      ];
}

interface Copied {
  readonly copied: string[];
  readonly notCopied: { path: string; why: string }[];
  readonly warnings: string[];
}

/** Copy local files into a checkout. One that's there already always stays. */
export function copyFiles(
  paths: readonly string[],
  from: string,
  to: string,
): Copied {
  const result: Copied = { copied: [], notCopied: [], warnings: [] };
  const why = (path: string): string | undefined => {
    if (path.split(/[\\/]/).some((name) => /^\.git$/i.test(name)))
      return "it's one of Git's own files";
    const source = lstatSync(join(from, path), { throwIfNoEntry: false });
    if (!source) return "it isn't in the main checkout";
    if (source.isSymbolicLink()) return "it's a link";
    if (!source.isFile()) return "it isn't a file";
    if (!isInside(from, join(from, path))) return "it's behind a link";
    if (lstatSync(join(to, path), { throwIfNoEntry: false }))
      return "it's there already";
    // The closest folder that's there says where a new one would end up.
    let parent = dirname(join(to, path));
    while (!lstatSync(parent, { throwIfNoEntry: false }))
      parent = dirname(parent);
    if (!isInside(to, parent)) return 'its folder here is behind a link';
    return undefined;
  };
  for (const path of paths) {
    let reason: string | undefined;
    try {
      reason = why(path);
      if (reason === undefined) {
        mkdirSync(dirname(join(to, path)), { recursive: true });
        copyFileSync(join(from, path), join(to, path), constants.COPYFILE_EXCL);
      }
    } catch (error) {
      reason = `copying it failed (${(error as NodeJS.ErrnoException).code ?? 'unknown'})`;
    }
    if (reason !== undefined) {
      result.notCopied.push({ path, why: reason });
      continue;
    }
    result.copied.push(path);
    if (readGit(to, ['check-ignore', '-q', '--', path]) === undefined)
      result.warnings.push(
        `Git doesn't ignore ${path}, so it shows up as a new file. Add it to .gitignore.`,
      );
  }
  return result;
}

interface LockedPackage {
  readonly version?: string;
  readonly resolved?: string;
  readonly integrity?: string;
  readonly link?: boolean;
  readonly optional?: boolean;
  readonly devOptional?: boolean;
  readonly peer?: boolean;
}

/** `npm ci` deletes node_modules first, so only run it when it's needed. */
function npmIsUpToDate(root: string): boolean {
  const packages = (file: string) =>
    (
      JSON.parse(readFileSync(join(root, file), 'utf8')) as {
        packages?: Record<string, LockedPackage>;
      }
    ).packages;
  try {
    const locked = packages(
      existsSync(join(root, 'npm-shrinkwrap.json'))
        ? 'npm-shrinkwrap.json'
        : 'package-lock.json',
    );
    const installed = packages('node_modules/.package-lock.json');
    if (!locked || !installed) return false;
    const inModules = (path: string) =>
      path.startsWith('node_modules/') || path.includes('/node_modules/');
    return (
      Object.entries(installed).every(([path, { version, integrity }]) => {
        const wanted = locked[path];
        return (
          wanted !== undefined &&
          wanted.version === version &&
          wanted.integrity === integrity &&
          existsSync(join(root, path))
        );
      }) &&
      // npm leaves out optional packages that are for other systems.
      Object.entries(locked).every(
        ([path, { optional, devOptional, peer }]) =>
          !inModules(path) ||
          installed[path] !== undefined ||
          optional === true ||
          devOptional === true ||
          peer === true,
      )
    );
  } catch {
    return false;
  }
}

/**
 * Links through which an install would change files outside this checkout.
 * `npm ci` empties node_modules first, also when it's a link to another one's.
 */
function installLinks(checkout: string, root: string): string[] {
  const listed = (readGit(root, ['ls-files', '-s', '-z']) ?? '')
    .split('\0')
    .filter(Boolean)
    .map((line) => ({
      isLink: line.startsWith('120000 '),
      path: line.slice(line.indexOf('\t') + 1),
    }));
  const added = (
    readGit(root, ['ls-files', '--others', '--exclude-standard', '-z']) ?? ''
  )
    .split('\0')
    .filter(Boolean);
  const packages = new Set([
    '',
    ...[...listed.map(({ path }) => path), ...added]
      .filter((path) => basename(path) === 'package.json')
      .map((path) => (dirname(path) === '.' ? '' : dirname(path))),
    // A package can be a link itself.
    ...listed
      .filter(
        ({ path, isLink }) =>
          isLink && existsSync(join(root, path, 'package.json')),
      )
      .map(({ path }) => path),
  ]);
  const scopes = (folder: string) => {
    try {
      return readdirSync(join(root, folder)).filter((name) =>
        name.startsWith('@'),
      );
    } catch {
      return [];
    }
  };
  const places = [
    ...['.yarn', '.yarn/cache', '.yarn/unplugged', '.pnpm-store'],
    ...[...packages].flatMap((folder) => {
      const modules = join(folder, 'node_modules');
      return [
        ...(folder ? [folder] : []),
        modules,
        ...['.pnpm', ...scopes(modules)].map((name) => join(modules, name)),
      ];
    }),
  ];
  const leadsOut = (path: string) => {
    if (!lstatSync(join(root, path), { throwIfNoEntry: false })) return false;
    try {
      return !isInside(checkout, realpathSync(join(root, path)));
    } catch {
      // A link to nothing, so nothing says where an install would write.
      return true;
    }
  };
  const found = places.filter(leadsOut);
  // What's behind a link leads out too, and the link itself is enough.
  return found.filter(
    (path) => !found.some((other) => path.startsWith(`${other}/`)),
  );
}

/** The part of the plugin's cache report that decides about a worktree. */
interface CacheAnswer {
  readonly location: { readonly shared: boolean } | null;
  readonly findings: readonly {
    readonly message: string;
    readonly blocks?: boolean;
  }[];
  readonly error?: { readonly message: string };
}

interface PluginAnswer {
  readonly cache: CacheAnswer;
  readonly cacheText: string;
  readonly env: SetupReport['missingEnv'];
}

export interface SetupResult {
  readonly setup: SetupReport;
  readonly cacheText?: string;
  /** Why the worktree isn't ready. */
  readonly failed?: string;
}

/** The commands to start with, from what the repository has. */
function nextCommands(root: string, manager: PackageManager | undefined) {
  let scripts: Record<string, unknown> = {};
  try {
    scripts =
      (
        JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as {
          scripts?: Record<string, unknown>;
        }
      ).scripts ?? {};
  } catch {
    // A repository without a package.json has no scripts.
  }
  const quoted = /^[\w@%+=:,./-]+$/.test(root)
    ? root
    : `'${root.replaceAll("'", "'\\''")}'`;
  const script = ['dev', 'start'].find((name) => name in scripts);
  if (!manager) return [`cd ${quoted}`];
  const [command, args] = script
    ? [manager, ['run', script]]
    : packageManagerAdapter(manager).exec('nx', ['show', 'projects']);
  return [
    `cd ${quoted}`,
    ...(script || existsSync(join(root, 'nx.json'))
      ? [[command, ...args].join(' ')]
      : []),
  ];
}

/** The `worktrees.copy` list here, and the main checkout's, which can be newer. */
function filesToCopy(
  root: string,
  main: GitWorktree,
  prefix: string,
  warnings: string[],
): readonly string[] {
  const { copy } = worktreeSettings(root);
  if (main.bare) return copy;
  try {
    const { copy: newer } = worktreeSettings(join(main.path, prefix));
    return [...new Set([...copy, ...newer])];
  } catch (error) {
    if (!(error instanceof SettingsError)) throw error;
    warnings.push(
      `The main checkout's list of files to copy wasn't used. ${error.message}`,
    );
    return copy;
  }
}

/** Prepare a worktree: local files, packages, and a look at Nx's cache. */
export async function setUp(
  worktree: GitWorktree,
  {
    main,
    prefix,
    created,
    base = baseBranch(join(worktree.path, prefix)),
    warnings: earlier = [],
  }: {
    readonly main: GitWorktree;
    /** Where the workspace is in a checkout, or empty for its root. */
    readonly prefix: string;
    readonly created: SetupReport['created'];
    readonly base?: BaseBranch;
    readonly warnings?: readonly string[];
  },
  io: SetupIo,
): Promise<SetupResult> {
  const root = join(worktree.path, prefix);
  const warnings = [...earlier];
  const copy = worktree.main
    ? worktreeSettings(root).copy
    : filesToCopy(root, main, prefix, warnings);
  const files =
    worktree.main || copy.length === 0
      ? { copied: [], notCopied: [], warnings: [] }
      : main.bare
        ? {
            copied: [],
            notCopied: [],
            warnings: [
              'The repository is a bare one, so there is no main checkout to copy local files from.',
            ],
          }
        : copyFiles(copy, join(main.path, prefix), root);
  warnings.push(...files.warnings);
  rememberCopies(worktree.path, prefix, files.copied);

  let manager: PackageManager | undefined;
  let install: SetupReport['install'] = null;
  let failed: string | undefined;
  if (existsSync(join(root, 'package.json')))
    try {
      manager = await io.packageManager(root);
    } catch (error) {
      failed = `Nothing was installed. ${(error as Error).message}`;
    }
  if (manager) {
    const args = packageManagerAdapter(manager).frozenInstallArgs(root);
    const command = [manager, ...args].join(' ');
    const links = installLinks(worktree.path, root);
    if (manager === 'npm' && npmIsUpToDate(root))
      install = { command, status: 'up-to-date' };
    else if (links.length > 0)
      failed = `Nothing was installed, because ${command} would change files outside this checkout. ${links.length === 1 ? 'This is a link that leads' : 'These are links that lead'} there: ${links.join(', ')}. Delete ${links.length === 1 ? 'the link' : 'the links'}, then run megamono worktree setup again.`;
    else {
      io.say(`Running ${command} in ${root}`);
      const exitCode = await io.run(manager, args, root).then(
        (result) => result.exitCode,
        () => 1,
      );
      install = { command, status: exitCode === 0 ? 'ran' : 'failed' };
      if (exitCode !== 0)
        failed = `${command} failed, so the worktree isn't ready. Fix what it says above, then run megamono worktree setup again.`;
    }
  }

  let answer: PluginAnswer | undefined;
  if (failed === undefined && existsSync(join(root, 'nx.json'))) {
    const entry = pluginEntry(root, 'setup');
    if ('path' in entry) {
      const { exitCode, stdout = '' } = await io.read(
        process.execPath,
        [entry.path, `--root=${root}`],
        root,
      );
      try {
        if (exitCode === 0) answer = JSON.parse(stdout) as PluginAnswer;
      } catch {
        // Handled like a check that failed.
      }
    }
    if (!answer)
      warnings.push(
        'missing' in entry
          ? entry.missing === 'plugin'
            ? "@megamono/plugin isn't installed here, so nothing checked whether this worktree shares Nx's cache."
            : "The installed @megamono/plugin is too old to check whether this worktree shares Nx's cache."
          : "Nx's cache couldn't be checked. To see why, run megamono cache status.",
      );
    else if (answer.cache.location === null)
      warnings.push(
        answer.cache.error?.message ?? "Nx's cache couldn't be checked.",
      );
    else if (!answer.cache.location.shared)
      failed =
        "This worktree doesn't share Nx's cache in ~/.nx. What to change is above.";
  }
  const cacheText = answer?.cache.location ? answer.cacheText : undefined;
  return {
    setup: {
      path: worktree.path,
      branch: worktree.branch ?? null,
      base: base ? base.ref.replace(/^refs\/(?:heads|remotes)\//, '') : null,
      created,
      copied: files.copied,
      notCopied: files.notCopied,
      install,
      cache: answer?.cache ?? null,
      missingEnv: answer?.env ?? [],
      warnings,
      next: nextCommands(root, manager),
    },
    ...(cacheText ? { cacheText } : {}),
    ...(failed === undefined ? {} : { failed }),
  };
}
