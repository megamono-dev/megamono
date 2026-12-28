import {
  copyFileSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  statSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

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
}

export interface CacheDatabase {
  readonly path: string;
  readonly entries: readonly CacheEntry[];
}

export type CacheDatabaseState =
  | { readonly state: 'read'; readonly database: CacheDatabase }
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

/** The database Nx used last. Each version of its layout has a file. */
function newestDatabase(folder: string): string | undefined {
  let names: string[];
  try {
    names = readdirSync(folder);
  } catch {
    return undefined;
  }
  const changed = (path: string) =>
    Math.max(
      ...[path, `${path}-wal`].map(
        (file) => statSync(file, { throwIfNoEntry: false })?.mtimeMs ?? 0,
      ),
    );
  return names
    .filter((name) => /-v\d+\.db$/.test(name) && !name.startsWith('workspace-'))
    .map((name) => join(folder, name))
    .sort((left, right) => changed(right) - changed(left))[0];
}

/** SQLite's time, which is UTC. */
function milliseconds(value: unknown): number | undefined {
  const time =
    typeof value === 'string'
      ? Date.parse(`${value.replace(' ', 'T')}Z`)
      : Number.NaN;
  return Number.isNaN(time) ? undefined : time;
}

function readEntries(sqlite: Sqlite, path: string): CacheEntry[] | undefined {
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
    if (!['hash', 'size', 'accessed_at'].every((name) => outputs.has(name)))
      return undefined;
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
        `SELECT o.hash AS hash, o.size AS size, o.accessed_at AS used${named ? ', d.project AS project, d.target AS target' : ''}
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
 * What Nx's database lists, without touching it. SQLite makes two files next
 * to a database that it opens, even only to read, unless another program
 * already did. So without them, this reads a copy.
 */
export function readCacheDatabase(folder: string): CacheDatabaseState {
  const path = newestDatabase(folder);
  if (path === undefined) return { state: 'missing' };
  const sqlite = loadSqlite();
  if (!sqlite)
    return {
      state: 'unread',
      path,
      reason: `Node ${process.versions.node} can't read Nx's database. Node 22.13 and later can`,
    };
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
    const entries = readEntries(sqlite, source);
    return entries
      ? { state: 'read', database: { path, entries } }
      : {
          state: 'unread',
          path,
          reason:
            "Nx's database has a layout that this version of Megamono doesn't know",
        };
  } catch {
    return { state: 'unread', path, reason: "Nx's database can't be read" };
  } finally {
    if (copy) rmSync(copy, { recursive: true, force: true });
  }
}
