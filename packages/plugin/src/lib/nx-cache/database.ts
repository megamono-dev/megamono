import {
  copyFileSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  rmSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';

/** One result that Nx's database says it has. */
export interface CacheEntry {
  readonly hash: string;
  readonly bytes: number;
  /** When a run last used it, in milliseconds. */
  readonly usedAt?: number;
  readonly project?: string;
  readonly target?: string;
  /** A run needs it until it ends, so nothing may delete it. */
  readonly pinned: boolean;
  /**
   * An Nx that reads one of these databases doesn't look for the files. Without
   * them, it would report the task as passed and restore nothing.
   */
  readonly trusted: boolean;
}

export type CacheDatabaseState =
  | {
      readonly state: 'read';
      readonly paths: readonly string[];
      readonly entries: readonly CacheEntry[];
    }
  /** Nx hasn't run here yet. */
  | { readonly state: 'missing' }
  | {
      readonly state: 'unread';
      readonly path?: string;
      readonly reason: string;
    };

interface Statement {
  all(): Record<string, unknown>[];
}
interface Sqlite {
  readonly DatabaseSync: new (
    path: string,
    options: { readonly readOnly: boolean },
  ) => { prepare(sql: string): Statement; close(): void };
}

/** Node's own SQLite, without the warning that it's experimental. */
function loadSqlite(): Sqlite | undefined {
  const warn = process.emitWarning;
  process.emitWarning = () => undefined;
  try {
    return process.getBuiltinModule('node:sqlite') as unknown as
      Sqlite | undefined;
  } catch {
    return undefined;
  } finally {
    process.emitWarning = warn;
  }
}

/**
 * Every database in a folder. Each layout has a file of its own, so two versions
 * of Nx can share the results and list them apart. Nx's other databases, which
 * start with `workspace-`, aren't about results.
 */
function databaseFiles(folder: string): string[] {
  let names: string[];
  try {
    names = readdirSync(folder);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  return names
    .filter((name) => name.endsWith('.db') && !name.startsWith('workspace-'))
    .sort()
    .map((name) => join(folder, name));
}

/** The first layout of an Nx that looks for the files: 23.3.0 made it. */
const LOOKS_FOR_FILES_SINCE = 4;

/** The last layout that Megamono knows, from Nx 24.2. */
const LAST_KNOWN = 8;

/** The number in a file's name. Nx before 22 has none. */
const layoutOf = (path: string) =>
  Number(/-v(\d+)\.db$/.exec(path)?.[1] ?? '0');

/** SQLite's time, which is UTC. */
function milliseconds(value: unknown): number | undefined {
  const time =
    typeof value === 'string'
      ? Date.parse(`${value.replace(' ', 'T')}Z`)
      : Number.NaN;
  return Number.isNaN(time) ? undefined : time;
}

type Row = Omit<CacheEntry, 'trusted'>;

function readEntries(
  sqlite: Sqlite,
  path: string,
  layout: number,
): Row[] | undefined {
  const database = new sqlite.DatabaseSync(path, { readOnly: true });
  try {
    const columns = (table: string) =>
      new Set(
        database
          .prepare(`PRAGMA table_info(${table})`)
          .all()
          .map(({ name }) => String(name)),
      );
    const outputs = columns('cache_outputs');
    // Nx makes the table with the first result, so a known layout has none yet.
    if (outputs.size === 0 && layout <= LAST_KNOWN) return [];
    if (!outputs.has('hash')) return undefined;
    const value = (name: string) => (outputs.has(name) ? `o.${name}` : 'NULL');
    const tasks = columns('task_details');
    const named = ['hash', 'project', 'target'].every((name) =>
      tasks.has(name),
    );
    const pins = columns('cache_pins');
    const pinned = new Set(
      pins.has('hash') && pins.has('pinned_at')
        ? database
            .prepare(
              "SELECT hash FROM cache_pins WHERE pinned_at > datetime('now', '-1 day')",
            )
            .all()
            .map(({ hash }) => String(hash))
        : [],
    );
    return database
      .prepare(
        `SELECT o.hash AS hash, ${value('size')} AS size, ${value('accessed_at')} AS used${named ? ', d.project AS project, d.target AS target' : ''}
         FROM cache_outputs o${named ? ' LEFT JOIN task_details d ON d.hash = o.hash' : ''}
         ${outputs.has('is_cache_entry') ? 'WHERE o.is_cache_entry' : ''}
         ORDER BY o.hash`,
      )
      .all()
      .map(({ hash, size, used, project, target }) => {
        const usedAt = milliseconds(used);
        return {
          hash: String(hash),
          bytes: Number(size) || 0,
          ...(usedAt === undefined ? {} : { usedAt }),
          ...(typeof project === 'string' ? { project } : {}),
          ...(typeof target === 'string' ? { target } : {}),
          pinned: pinned.has(String(hash)),
        };
      });
  } finally {
    database.close();
  }
}

/**
 * What one database lists, without touching it. SQLite makes two files next to
 * a database that it opens, even only to read, unless another program already
 * did. So without them, this reads a copy.
 */
function readOne(sqlite: Sqlite, path: string): Row[] | undefined {
  let copy: string | undefined;
  try {
    let source = path;
    if (!existsSync(`${path}-wal`) || !existsSync(`${path}-shm`)) {
      copy = mkdtempSync(join(tmpdir(), 'megamono-cache-'));
      source = join(copy, 'nx.db');
      copyFileSync(path, source);
      if (existsSync(`${path}-wal`))
        copyFileSync(`${path}-wal`, `${source}-wal`);
    }
    return readEntries(sqlite, source, layoutOf(path));
  } finally {
    if (copy) rmSync(copy, { recursive: true, force: true });
  }
}

/**
 * The results in every database of a folder together. When one can't be read,
 * there's no answer, because it could list anything.
 */
export function readCacheDatabases(folder: string): CacheDatabaseState {
  let paths: string[];
  try {
    paths = databaseFiles(folder);
  } catch {
    return { state: 'unread', reason: "Nx's databases can't be read" };
  }
  if (paths.length === 0) return { state: 'missing' };
  const sqlite = loadSqlite();
  if (!sqlite)
    return {
      state: 'unread',
      path: paths[0],
      reason: `Node ${process.versions.node} can't read Nx's database. Node 22.13 and later can`,
    };
  const entries = new Map<string, CacheEntry>();
  for (const path of paths) {
    const unread = (reason: string): CacheDatabaseState => ({
      state: 'unread',
      path,
      reason: `${reason}: ${basename(path)}`,
    });
    let rows: Row[] | undefined;
    try {
      rows = readOne(sqlite, path);
    } catch {
      return unread("One of Nx's databases can't be read");
    }
    if (!rows)
      return unread(
        "One of Nx's databases has a layout that this version of Megamono doesn't know",
      );
    const trusted = layoutOf(path) < LOOKS_FOR_FILES_SINCE;
    for (const row of rows) {
      const other = entries.get(row.hash);
      // Without a time in one of them, nothing says when it was last used.
      const used =
        row.usedAt === undefined || (other && other.usedAt === undefined)
          ? undefined
          : Math.max(row.usedAt, other?.usedAt ?? 0);
      entries.set(row.hash, {
        ...other,
        ...row,
        bytes: Math.max(row.bytes, other?.bytes ?? 0),
        usedAt: used,
        pinned: row.pinned || (other?.pinned ?? false),
        trusted: trusted || (other?.trusted ?? false),
      });
    }
  }
  return {
    state: 'read',
    paths,
    entries: [...entries.values()].sort((left, right) =>
      left.hash < right.hash ? -1 : 1,
    ),
  };
}
