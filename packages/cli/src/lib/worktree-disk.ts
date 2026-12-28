import { existsSync, lstatSync, readdirSync, readFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { diskUsage, readGit } from './git-worktrees.js';
import type { DiskKind } from './worktree-report.js';

/** What Git ignores here. A folder that's ignored as a whole ends in a slash. */
export function ignoredPaths(folder: string): string[] {
  return (
    readGit(folder, [
      'ls-files',
      '--others',
      '--ignored',
      '--exclude-standard',
      '--directory',
      '--no-empty-directory',
      '-z',
    ]) ?? ''
  )
    .split('\0')
    .filter(Boolean);
}

const INSTALLS =
  /^(?:node_modules|bower_components|\.venv|venv|Pods|\.pnpm-store|\.pnp\..*|\.yarn)$/;

function kindOf(folder: string, path: string): DiskKind {
  const name = basename(path);
  if (INSTALLS.test(name)) return 'installs';
  if (
    name === 'vendor' &&
    existsSync(join(folder, dirname(path), 'composer.json'))
  )
    return 'installs';
  if (
    name === 'target' &&
    ['Cargo.toml', '../Cargo.toml'].some((file) =>
      existsSync(join(folder, dirname(path), file)),
    )
  )
    return 'cargo';
  if (name === 'DerivedData' || name === '.build' || name === '.swiftpm')
    return 'apple';
  return 'other';
}

/** The disk space of a checkout, by what the files are for. */
export function diskByKind(folder: string): {
  readonly total: number;
  readonly byKind: Readonly<Record<DiskKind, number>>;
} {
  const byKind: Record<DiskKind, number> = {
    source: 0,
    installs: 0,
    nx: 0,
    cargo: 0,
    apple: 0,
    other: 0,
  };
  const counted = new Set<string>();
  const total = diskUsage(folder).bytes;
  for (const entry of ignoredPaths(folder)) {
    const path = entry.replace(/\/$/, '');
    if (basename(path) === '.nx') {
      for (const name of names(join(folder, path))) {
        const kind = name === 'cargo' || name === 'apple' ? name : 'nx';
        byKind[kind] += diskUsage(join(folder, path, name), counted).bytes;
      }
    } else
      byKind[kindOf(folder, path)] += diskUsage(
        join(folder, path),
        counted,
      ).bytes;
  }
  const listed = Object.values(byKind).reduce((sum, bytes) => sum + bytes, 0);
  byKind.source = Math.max(0, total - listed);
  return { total, byKind };
}

function names(folder: string): string[] {
  try {
    return readdirSync(folder);
  } catch {
    return [];
  }
}

/** Folders that a command makes again. Anything else could be someone's work. */
const MADE_BY_TOOLS =
  /(?:^|\/)(?:node_modules|bower_components|vendor|Pods|\.pnpm-store|\.yarn|\.venv|venv|__pycache__|\.[a-z]+_cache|\.nx|target|\.build|\.swiftpm|DerivedData|dist|build|out|out-tsc|tmp|coverage|test-results|playwright-report|storybook-static|\.next|\.nuxt|\.output|\.turbo|\.cache|\.vite|\.expo|\.wrangler|\.vercel|\.gradle|\.parcel-cache|\.svelte-kit|\.astro|\.docusaurus|\.eslintcache|\.DS_Store|[^/]+\.tsbuildinfo|[^/]+\.log)\/?$/;

/**
 * Ignored files that would be gone for good, such as an .env.local that someone
 * changed here. One that the main checkout has too, unchanged, isn't one.
 */
export function onlyHere(folder: string, main: string | undefined): string[] {
  return ignoredPaths(folder).filter((path) => {
    if (MADE_BY_TOOLS.test(path)) return false;
    if (path.endsWith('/') || main === undefined) return true;
    try {
      return !readFileSync(join(folder, path)).equals(
        readFileSync(join(main, path)),
      );
    } catch {
      return true;
    }
  });
}

/** Other Git repositories in a checkout, which Git would delete with it. */
export function nestedRepositories(folder: string): string[] {
  const found: string[] = [];
  const pending = ignoredPaths(folder)
    .filter((path) => path.endsWith('/'))
    .map((path) => path.slice(0, -1));
  for (let path = pending.pop(); path !== undefined; path = pending.pop()) {
    // Package managers unpack whole repositories here, and can do it again.
    if (/(?:^|\/)(?:node_modules|checkouts|repositories)$/.test(path)) continue;
    if (
      !lstatSync(join(folder, path), { throwIfNoEntry: false })?.isDirectory()
    )
      continue;
    const inside = names(join(folder, path));
    if (inside.includes('.git')) found.push(path);
    else pending.push(...inside.map((name) => `${path}/${name}`));
  }
  return found.sort();
}
