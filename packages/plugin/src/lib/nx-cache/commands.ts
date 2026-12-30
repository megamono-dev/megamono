import {
  existsSync,
  lstatSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
} from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { lt } from 'semver';
import {
  diskUsage,
  type GitWorktree,
  listWorktrees,
  readGit,
  realPath,
} from '../git-worktrees.js';
import { readCacheDatabases, type CacheDatabaseState } from './database';
import {
  cacheLocation,
  installedNxVersion,
  legacyCachePaths,
  NxNotInstalledError,
  nxHome,
  readNxSettings,
  requireFromNx,
  sharedFolderName,
  usesMainWorktree,
  type CacheLocation,
} from './location';
import { applyRemoval, planRemoval, type Removal } from '../safe-removal.js';
import {
  cacheReport,
  type CacheCheck,
  type CacheReport,
  type CacheSize,
  type KeptFolder,
  type PlannedDeletion,
  type PruneKind,
} from './report';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

/** From this version on, Nx looks for a result's files before it uses it. */
const CHECKS_FILES_SINCE = '23.3.0';

export function nxChecksFiles(nx: string): boolean {
  return !lt(nx, CHECKS_FILES_SINCE);
}

/** How Nx names a result's folder. It used hexadecimal before. */
const RESULT = /^(?:\d{1,20}|[0-9a-f]{16,64})$/i;

/** Everything else that Nx puts in its cache folder. */
const NX_OWN =
  /^(?:terminalOutputs|batchOutputs|run\.json|lastRunHash|\.nx-write-probe-.*|(?:\d{1,20}|[0-9a-fA-F]{16,64})(?:\.commit|\.tar\.zst)|.+-v\d+\.(?:db(?:-wal|-shm|-journal|\.lock)?|lock(?:\.d)?))$/;

function names(folder: string): string[] {
  try {
    return readdirSync(folder);
  } catch {
    return [];
  }
}

function isFolder(path: string): boolean {
  return lstatSync(path, { throwIfNoEntry: false })?.isDirectory() ?? false;
}

function sizeOf(
  { root, cache }: CacheLocation,
  database: CacheDatabaseState,
  env: NodeJS.ProcessEnv,
): CacheSize {
  const fromEnv = env.NX_MAX_CACHE_SIZE;
  const setting = fromEnv ?? readNxSettings(root).merged.maxCacheSize;
  const known =
    database.state === 'read'
      ? {
          entries: database.entries.length,
          bytes: database.entries.reduce((sum, { bytes }) => sum + bytes, 0),
        }
      : database.state === 'missing'
        ? { entries: 0, bytes: 0 }
        : { entries: null, bytes: diskUsage(cache).bytes };
  return {
    ...known,
    maxCacheSize:
      setting === undefined || setting === null ? null : String(setting),
    maxCacheSizeFrom:
      setting === undefined || setting === null
        ? null
        : fromEnv === undefined
          ? 'nx.json'
          : 'NX_MAX_CACHE_SIZE',
  };
}

/** Compare the databases with the folders, in both directions. */
function checkResults(
  { cache }: CacheLocation,
  database: CacheDatabaseState,
): CacheCheck {
  const nothing = { entries: 0, missing: [], unlisted: [] };
  if (database.state === 'unread')
    return {
      checked: false,
      reason: `${database.reason}.`,
      databases: database.path ? [database.path] : [],
      ...nothing,
    };
  const folders = names(cache).filter(
    (name) => RESULT.test(name) && isFolder(join(cache, name)),
  );
  const entries = database.state === 'read' ? database.entries : [];
  const listed = new Set(entries.map(({ hash }) => hash));
  const present = new Set(folders);
  return {
    checked: true,
    databases: database.state === 'read' ? database.paths : [],
    entries: entries.length,
    missing: entries
      .filter(({ hash }) => !present.has(hash))
      .map(({ hash, project, target, trusted }) => ({
        hash,
        runsAgain: !trusted,
        ...(project === undefined ? {} : { project }),
        ...(target === undefined ? {} : { target }),
      })),
    unlisted: folders
      .filter((name) => !listed.has(name))
      .map((name) => ({
        path: join(cache, name),
        bytes: diskUsage(join(cache, name)).bytes,
      })),
  };
}

const withoutFindings = ({ findings: _, ...location }: CacheLocation) =>
  location;

export interface CacheOptions {
  readonly root: string;
  /** The environment before Megamono's own changes to it. */
  readonly env?: NodeJS.ProcessEnv;
  readonly nxFrom?: string;
}

function located<T extends CacheReport>(
  command: CacheReport['command'],
  { root, env, nxFrom }: CacheOptions,
  run: (location: CacheLocation) => T,
): T | CacheReport {
  let location: CacheLocation;
  try {
    location = cacheLocation(root, {
      ...(env ? { env } : {}),
      ...(nxFrom ? { nxFrom } : {}),
    });
  } catch (error) {
    if (!(error instanceof NxNotInstalledError)) throw error;
    return cacheReport(command, 'failed', {
      error: {
        code: 'preflight',
        message:
          "Nx isn't installed in this checkout, so its cache can't be found. Install the dependencies first.",
      },
    });
  }
  return run(location);
}

/** Where the cache is, whether it's shared, how big it is, and if it's whole. */
export function cacheStatus(options: CacheOptions): CacheReport {
  return located('status', options, (location) => {
    const database = readCacheDatabases(location.databases);
    return cacheReport('status', location.shared ? 'ok' : 'problems', {
      location: withoutFindings(location),
      size: sizeOf(location, database, options.env ?? process.env),
      findings: location.findings,
      check: checkResults(location, database),
    });
  });
}

export function cacheVerify(options: CacheOptions): CacheReport {
  return located('verify', options, (location) => {
    const check = checkResults(
      location,
      readCacheDatabases(location.databases),
    );
    return cacheReport(
      'verify',
      check.checked && check.missing.every(({ runsAgain }) => runsAgain)
        ? 'ok'
        : 'problems',
      { location: withoutFindings(location), check },
    );
  });
}

/** Folders that only Xcode or Swift makes while it builds. */
function hasBuildState(folder: string, depth = 5): boolean {
  const inside = names(folder);
  if (
    inside.includes('Intermediates.noindex') ||
    inside.includes('ModuleCache.noindex') ||
    // SwiftPM writes this next to its checkouts and intermediates.
    inside.includes('workspace-state.json')
  )
    return true;
  return (
    depth > 0 &&
    inside.some(
      (name) =>
        // A finished product is a folder too, and can hold anything.
        !/\.(?:app|appex|framework|xcframework|xcarchive|bundle)$/.test(name) &&
        name !== 'node_modules' &&
        isFolder(join(folder, name)) &&
        hasBuildState(join(folder, name), depth - 1),
    )
  );
}

interface PrunePlan {
  readonly plan: (PlannedDeletion & { readonly removal: Removal })[];
  readonly kept: KeptFolder[];
}

/** Add a folder to the plan, or name it with the reason it stays. */
function plan(
  into: PrunePlan,
  kind: PruneKind,
  within: string,
  path: string,
  why: string,
): void {
  const removal = planRemoval(within, path);
  if (typeof removal === 'string') into.kept.push({ kind, path, why: removal });
  else
    into.plan.push({ kind, path, bytes: diskUsage(path).bytes, why, removal });
}

const tooOld = (nx: string) =>
  `Nx ${nx} would still report its tasks as passed. Upgrade to Nx 23.3 or later first`;

function planStaleOutputs(
  into: PrunePlan,
  { cache, databases, nx }: CacheLocation,
  now: number,
): void {
  const kind = 'stale-outputs';
  const state = readCacheDatabases(databases);
  if (state.state === 'unread')
    into.kept.push({ kind, path: cache, why: state.reason });
  if (state.state !== 'read') return;
  for (const {
    hash,
    project,
    target,
    usedAt,
    pinned,
    trusted,
  } of state.entries) {
    const path = join(cache, hash);
    if (!RESULT.test(hash) || !isFolder(path) || !hasBuildState(path)) continue;
    const task = project && target ? `${project}:${target}` : 'an Apple build';
    const keep = (why: string) => into.kept.push({ kind, path, why });
    if (!nxChecksFiles(nx)) keep(tooOld(nx));
    else if (trusted)
      keep(
        `an Nx before 23.3 lists it too, and would still report ${task} as passed`,
      );
    else if (pinned || usedAt === undefined || now - usedAt < HOUR)
      keep(`${task} used it in the past hour. Try again later`);
    else plan(into, kind, cache, path, task);
  }
}

/** The newest change in a folder, or in one right below it. */
function lastChange(folder: string): number {
  return Math.max(
    ...[folder, ...names(folder).map((name) => join(folder, name))].map(
      (path) => lstatSync(path, { throwIfNoEntry: false })?.mtimeMs ?? 0,
    ),
  );
}

function hasPnp(folder: string): boolean {
  return ['.pnp.cjs', '.pnp.js'].some((name) => existsSync(join(folder, name)));
}

/**
 * Missing dependencies are normal in a new worktree. An inaccessible
 * installation is different. Never assume it's absent or use a parent's Nx.
 */
function checkoutVersion(
  folder: string,
  allowParent: boolean,
): string | null | undefined {
  try {
    const local = statSync(join(folder, 'node_modules/nx/package.json'), {
      throwIfNoEntry: false,
    });
    if (local && !local.isFile()) return null;
    if (!local && !allowParent) return undefined;
    const nx = installedNxVersion(folder);
    return local && !nx ? null : nx;
  } catch {
    return null;
  }
}

/**
 * Nx 22.7–23.1 can use the main cache even without a local cache. Its install
 * may be under a different project on this branch. Read manifests only.
 * Asking a Plug'n'Play loader to resolve a peer can run that peer's code.
 */
function mainCacheUse(
  worktree: string,
  prefix: string,
): string | { why: string; folders: Set<string> } | undefined {
  if (process.versions.pnp)
    return "can't check another checkout through Plug'n'Play";
  // A generated project or its manifest may be ignored. Ask for files
  // without pathspecs (Git may interpret them literally), skipping dependency
  // trees except for Nx itself. A linked install can be a symlink.
  const files = readGit(
    worktree,
    [
      'ls-files',
      '-z',
      '--cached',
      '--others',
      '--stage',
      '--exclude=**/.nx/*',
      '--exclude=!**/.nx/installation',
      '--exclude=**/node_modules/*',
      '--exclude=!**/node_modules/nx',
      '--exclude=**/node_modules/nx/*',
      '--exclude=!**/node_modules/nx/package.json',
    ],
    { rejectWarnings: true },
  );
  if (files === undefined)
    return "Git can't read every project in a linked checkout";
  const folders = new Set([worktree]);
  // A dependency can also be hoisted to an intermediate directory.
  function include(folder: string) {
    for (let dir = folder; !folders.has(dir); dir = dirname(dir))
      folders.add(dir);
  }
  include(join(worktree, prefix));
  for (const record of files.split('\0')) {
    if (!record) continue;
    // Git reports a submodule as a gitlink and another untracked repository
    // as a directory. Nx can still find the parent workspace from inside it.
    if (record.startsWith('160000 ') || record.endsWith('/'))
      return "Git can't list projects inside a nested repository";
    const path = record.replace(/^[0-7]{6} [a-f0-9]+ [0-3]\t/, '');
    // Keep the folder containing the installation, including hoisted copies.
    const install = /(?:^|\/)node_modules(?:\/nx(?:\/package\.json)?)?$/.exec(
      path,
    );
    if (install) include(join(worktree, path.slice(0, install.index)));
    else if (
      /(?:^|\/)(?:package\.json|project\.json|nx\.json|\.pnp\.c?js)$/.test(path)
    )
      include(dirname(join(worktree, path)));
  }
  let why: string | undefined;
  for (const folder of folders) {
    if (hasPnp(folder)) return "a linked checkout uses Plug'n'Play";
    // Nx can also install itself here without a root package.json.
    for (const base of [folder, join(folder, '.nx/installation')]) {
      const nx = checkoutVersion(base, base === worktree);
      if (nx === null) return "can't read the Nx version in a linked checkout";
      if (nx && usesMainWorktree(nx))
        why = `a linked checkout on Nx ${nx} can still use the main cache`;
    }
  }
  return why ? { why, folders } : undefined;
}

const UNKNOWN_CHECKOUTS = "Git couldn't identify all the checkouts";

/**
 * realpath resolves links but can leave two spellings of the same name on
 * case-insensitive volumes. Compare each directory by device and file ID.
 */
function directoryIds(path: string): string[] {
  const ids: string[] = [];
  for (let dir = realpathSync.native(path); ; dir = dirname(dir)) {
    const { dev, ino } = statSync(dir, { bigint: true });
    if (!ino) throw new Error("Can't identify a cache directory");
    ids.push(`${dev}:${ino}`);
    if (dir === dirname(dir)) return ids;
  }
}

/**
 * A result reached through a link or cacheDirectory may look like an unused
 * fallback in a third checkout, a shared Apple result, or an orphan. Check
 * every proposed removal against the physical paths, in both directions.
 */
function protectLinkedResults(
  found: PrunePlan,
  { root, env = process.env }: CacheOptions,
): PrunePlan {
  if (!found.plan.length) return found;
  const checkouts = cacheWorktrees(root);
  const prefix = readGit(root, ['rev-parse', '--show-prefix'], {
    rejectWarnings: true,
  })?.trimEnd();
  const caches = new Set<string>();
  const ancestors = new Set<string>();
  function keep(why: string, all = true): PrunePlan {
    const plan = found.plan.filter(({ path, kind }) => {
      if (!all) {
        try {
          const ids = directoryIds(path);
          if (!ancestors.has(ids[0]) && !ids.some((id) => caches.has(id)))
            return true;
        } catch {
          // No proof that this path is independent of an older cache.
        }
      }
      found.kept.push({ kind, path, why });
      return false;
    });
    return { plan, kept: found.kept };
  }
  if (!checkouts || prefix === undefined) return keep(UNKNOWN_CHECKOUTS);
  let why: string | undefined;
  for (const peer of checkouts) {
    if (peer.main || peer.bare || peer.prunable !== undefined) continue;
    const use = mainCacheUse(peer.path, prefix);
    if (!use) continue;
    if (typeof use === 'string') return keep(use);
    why = use.why;
    if (env.NX_CACHE_DIRECTORY) return keep(why);
    try {
      // A nested installation may use the root project or a subdirectory.
      for (const folder of use.folders) {
        const main = join(checkouts[0].path, relative(peer.path, folder));
        for (const base of [main, folder]) {
          const paths = legacyCachePaths(base);
          if (!paths) return keep(why);
          for (const path of paths) {
            if (!statSync(path, { throwIfNoEntry: false })) continue;
            const ids = directoryIds(path);
            caches.add(ids[0]);
            for (const id of ids) ancestors.add(id);
          }
        }
      }
    } catch {
      return keep(why);
    }
  }
  return why ? keep(why, false) : found;
}

/**
 * A successful worktree list can silently omit every peer if Git can enter
 * its worktrees directory but can't list it. Compare the registrations.
 */
function cacheWorktrees(root: string): readonly GitWorktree[] | undefined {
  const strict = { rejectWarnings: true };
  const checkouts = listWorktrees(root, strict);
  const admin = readGit(
    root,
    ['rev-parse', '--git-path', 'worktrees'],
    strict,
  )?.trimEnd();
  if (!checkouts?.length || !admin) return undefined;
  try {
    const path = resolve(root, admin);
    const directory = lstatSync(path, { throwIfNoEntry: false });
    if (!directory) return checkouts.length === 1 ? checkouts : undefined;
    if (!directory.isDirectory()) return undefined;
    const entries = readdirSync(path, { withFileTypes: true });
    const count = entries.filter(
      (entry) => entry.isDirectory() || entry.isSymbolicLink(),
    ).length;
    return count === checkouts.length - 1 ? checkouts : undefined;
  } catch {
    return undefined;
  }
}

function planFallbacks(
  into: PrunePlan,
  { root, env, nxFrom }: CacheOptions,
  now: number,
): void {
  const kind = 'fallbacks';
  const prefix = readGit(root, ['rev-parse', '--show-prefix'], {
    rejectWarnings: true,
  })?.trimEnd();
  const worktrees = cacheWorktrees(root);
  if (prefix === undefined || !worktrees?.length) {
    const path = join(root, '.nx', 'cache');
    if (isFolder(path) && names(path).length)
      into.kept.push({
        kind,
        path,
        why: UNKNOWN_CHECKOUTS,
      });
    return;
  }
  const checkouts = worktrees.filter(
    ({ bare, prunable }) => !bare && prunable === undefined,
  );
  for (const { path: worktree } of checkouts) {
    const checkout = join(worktree, prefix);
    const path = join(checkout, '.nx', 'cache');
    if (!isFolder(path) || names(path).length === 0) continue;
    const keep = (why: string) => into.kept.push({ kind, path, why });
    // The worktree itself or the project within it may have become a link.
    // Keep both inside the path checked at planning and removal time.
    const within = dirname(worktree);
    const safety = planRemoval(within, path);
    if (typeof safety === 'string') {
      keep(safety);
      continue;
    }
    if (
      checkout !== root &&
      (process.versions.pnp || hasPnp(worktree) || hasPnp(checkout))
    ) {
      keep("can't check another checkout through Plug'n'Play");
      continue;
    }
    const nx = checkoutVersion(checkout, true);
    if (nx === null) {
      keep("can't read this checkout's Nx version");
      continue;
    }
    if (nx && usesMainWorktree(nx)) {
      keep(`Nx ${nx} can still use this checkout's cache`);
      continue;
    }
    // Only run the current checkout's Nx, even when a peer has its own cache.
    const from = nxFrom ?? root;
    if (checkout !== root && nx && nx !== installedNxVersion(from)) {
      keep(`this checkout has a different Nx version (${nx}). Run prune there`);
      continue;
    }
    const location = cacheLocation(checkout, {
      nxFrom: from,
      ...(env ? { env } : {}),
    });
    if (!location.shared) {
      const reason = location.findings.find(({ blocks }) => blocks)?.id;
      keep(`this checkout still uses it${reason ? ` (${reason})` : ''}`);
      continue;
    }
    // Its databases stay, and an older Nx on another branch can read them.
    const tracked = readGit(checkout, ['ls-files', '--', '.nx/cache'], {
      rejectWarnings: true,
    });
    const listed = readCacheDatabases(location.workspaceData);
    if (!nxChecksFiles(location.nx)) keep(tooOld(location.nx));
    else if (listed.state === 'unread') keep(listed.reason);
    else if (
      listed.state === 'read' &&
      listed.entries.some(
        ({ hash, trusted }) => trusted && isFolder(join(path, hash)),
      )
    )
      keep(
        'an Nx before 23.3 used it here, and would still report its tasks as passed',
      );
    else if (
      names(path).some((name) => !NX_OWN.test(name) && !RESULT.test(name))
    )
      keep("it has files that Nx didn't put there");
    else if (tracked === undefined)
      keep("Git couldn't check for tracked files");
    else if (tracked.trim()) keep('Git tracks files in it');
    else if (now - lastChange(path) < HOUR)
      keep(
        'something used it in the past hour, such as an agent in a sandbox. Try again later',
      );
    else plan(into, kind, within, path, 'Nx uses the shared cache now');
  }
}

/** The checkouts that Nx noted for a folder in `~/.nx`. Nx 24.2 and later do. */
function recordedCheckouts(folder: string): readonly string[] | undefined {
  const records = join(folder, 'roots');
  if (!isFolder(records)) return undefined;
  const checkouts: string[] = [];
  for (const name of names(records)) {
    const path = join(records, name);
    if (name.endsWith('.tmp')) continue;
    // A record that can't be read could be about a checkout that's in use.
    if (!lstatSync(path, { throwIfNoEntry: false })?.isFile()) return undefined;
    const checkout = readFileSync(path, 'utf8');
    if (!checkout) continue;
    checkouts.push(checkout);
  }
  return checkouts;
}

/** Where systems put other disks. */
const DISKS =
  /^\/(?:Volumes|mnt|media|run\/media|run\/user|net|autofs)(?:\/|$)/;

/**
 * Whether a checkout is still there. A disk that isn't connected looks much
 * like a folder that's gone, so `gone` needs a parent that's there and in use.
 */
function checkoutState(checkout: string): 'there' | 'gone' | 'unclear' {
  if (!isAbsolute(checkout)) return 'unclear';
  if (DISKS.test(checkout) && !existsSync(checkout)) return 'unclear';
  for (let folder = checkout; ; folder = dirname(folder)) {
    try {
      lstatSync(folder);
    } catch (error) {
      if (
        (error as NodeJS.ErrnoException).code !== 'ENOENT' ||
        dirname(folder) === folder
      )
        return 'unclear';
      continue;
    }
    if (folder === checkout) return 'there';
    try {
      const real = realpathSync(folder);
      // An empty folder can be where a disk goes.
      return DISKS.test(real) ||
        dirname(real) === real ||
        readdirSync(real).length === 0
        ? 'unclear'
        : 'gone';
    } catch {
      // A link to something that isn't there.
      return 'unclear';
    }
  }
}

function orphanProblem(folder: string, now: number): string | undefined {
  const checkouts = recordedCheckouts(folder);
  if (!checkouts || checkouts.length === 0)
    return "Nx didn't note which repository it's for. If you know that it's gone, delete the folder yourself";
  const states = checkouts.map(checkoutState);
  if (states.includes('there')) return 'a checkout still uses it';
  if (states.includes('unclear'))
    return 'its repository could be on a disk that is not connected';
  const used = Math.max(
    ...['cache', 'databases'].map(
      (name) =>
        statSync(join(folder, name), { throwIfNoEntry: false })?.mtimeMs ?? 0,
    ),
  );
  if (now - used < 7 * DAY)
    return 'something used it in the past week, and an older Nx leaves no note';
  return undefined;
}

function planOrphans(
  into: PrunePlan,
  location: CacheLocation,
  { root, nxFrom }: CacheOptions,
  now: number,
): void {
  const kind = 'orphans';
  const home = nxHome();
  // This repository's own, also while this checkout uses another cache.
  const own = sharedFolderName(root, nxFrom);
  for (const name of names(home).sort()) {
    const folder = join(home, name);
    if (!/^[0-9a-f]{16}$/.test(name) || !isFolder(folder)) continue;
    if (name === own) continue;
    if (realPath(join(folder, 'cache')) === realPath(location.cache)) continue;
    const problem = orphanProblem(folder, now);
    // Another repository's cache is as it should be, so it isn't news.
    if (problem === 'a checkout still uses it') continue;
    if (problem) into.kept.push({ kind, path: folder, why: problem });
    else
      plan(
        into,
        kind,
        home,
        folder,
        `for ${recordedCheckouts(folder)?.join(', ')}`,
      );
  }
}

/** Nx holds this lock while a checkout notes that it uses a folder. */
function lockShared(nxFrom: string): (() => void) | undefined {
  try {
    const { FileLock } = requireFromNx(nxFrom, 'nx/src/native') as {
      FileLock: new (path: string) => { lock(): void; unlock(): void };
    };
    const path = join(nxHome(), 'shared-data.lock');
    if (!(lstatSync(path, { throwIfNoEntry: false })?.isFile() ?? true))
      return undefined;
    const lock = new FileLock(path);
    lock.lock();
    return () => lock.unlock();
  } catch {
    return undefined;
  }
}

export interface PruneOptions extends CacheOptions {
  /** Leave out for all of them. */
  readonly kinds?: readonly PruneKind[];
  readonly yes?: boolean;
  /** Runs with the plan, before anything is deleted. */
  readonly beforeDeleting?: (plan: CacheReport) => void;
  /** For tests. */
  readonly now?: number;
}

export function cachePrune(options: PruneOptions): CacheReport {
  return located('prune', options, (location) => {
    const now = options.now ?? Date.now();
    const kinds = new Set(
      options.kinds?.length
        ? options.kinds
        : (['stale-outputs', 'fallbacks', 'orphans'] as const),
    );
    const collect = (time: number): PrunePlan => {
      const found: PrunePlan = { plan: [], kept: [] };
      if (kinds.has('stale-outputs')) planStaleOutputs(found, location, time);
      if (kinds.has('fallbacks')) planFallbacks(found, options, time);
      if (kinds.has('orphans')) planOrphans(found, location, options, time);
      return protectLinkedResults(found, options);
    };
    const found = collect(now);
    const shown = {
      location: withoutFindings(location),
      plan: found.plan.map(({ removal: _, ...entry }) => entry),
      kept: found.kept,
    };
    const planned = cacheReport('prune', 'planned', shown);
    if (!options.yes || found.plan.length === 0) return planned;
    options.beforeDeleting?.(planned);

    const deleted: string[] = [];
    const failed: KeptFolder[] = [];
    let unlock: (() => void) | undefined;
    // A run can have used one of them since the plan was made.
    const still = collect(options.now ?? Date.now());
    for (const { kind, path, removal } of found.plan) {
      let why = still.plan.some((entry) => entry.path === path)
        ? undefined
        : (still.kept.find((entry) => entry.path === path)?.why ??
          'it changed after the plan was made');
      if (why === undefined && kind === 'orphans') {
        unlock ??= lockShared(options.nxFrom ?? options.root);
        why = unlock
          ? orphanProblem(path, now)
          : "Nx's lock on ~/.nx couldn't be taken";
      }
      why ??= applyRemoval(removal);
      if (why === undefined) deleted.push(path);
      else failed.push({ kind, path, why });
    }
    unlock?.();
    return cacheReport('prune', failed.length > 0 ? 'failed' : 'applied', {
      ...shown,
      deleted,
      kept: [...found.kept, ...failed],
      ...(failed.length > 0
        ? {
            error: {
              code: 'delete-failed' as const,
              message: `${failed.length} of ${found.plan.length} folders couldn't be deleted. "Left alone" says why.`,
            },
          }
        : {}),
    });
  });
}
