import {
  accessSync,
  constants,
  existsSync,
  lstatSync,
  readdirSync,
  readFileSync,
  type Dirent,
} from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { diskUsage, isInside, readGit } from './git-worktrees.js';
import type { DiskKind } from './worktree-report.js';
import { MADE_A_COMMIT, uncommittedFiles } from './worktree-state.js';

/**
 * What Git ignores here. A folder that's ignored as a whole ends in a slash.
 * Undefined when Git can't say.
 */
export function ignoredPaths(folder: string): string[] | undefined {
  return readGit(folder, [
    'ls-files',
    '--others',
    '--ignored',
    '--exclude-standard',
    '--directory',
    '--no-empty-directory',
    '-z',
  ])
    ?.split('\0')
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
  for (const entry of ignoredPaths(folder) ?? []) {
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

/** What tools write under these names, and write again when it's gone. */
const REBUILT_NAMES =
  /^(?:node_modules|\.pnpm-store|\.pnp\.(?:cjs|loader\.mjs)|DerivedData|__pycache__|\.next|\.nuxt|\.turbo|\.svelte-kit|\.docusaurus|\.vite|\.parcel-cache|\.gradle|\.eslintcache|\.stylelintcache|\.DS_Store|.+\.tsbuildinfo)$/;

/** Folders that count when a file proves which tool made them. */
const REBUILT_WITH: Readonly<Record<string, readonly string[]>> = {
  '.build': ['../Package.swift'],
  '.venv': ['pyvenv.cfg'],
  venv: ['pyvenv.cfg'],
  Pods: ['../Podfile', 'Manifest.lock'],
  bower_components: ['../bower.json'],
  target: ['.rustc_info.json'],
  vendor: ['../composer.json', 'composer/installed.json'],
};

/** Folders that also hold files of people, so only these parts count. */
const REBUILT_PARTS: Readonly<Record<string, RegExp>> = {
  '.nx': /^(?:cache|workspace-data|installation|nxw\.js|apple|cargo)$/,
  '.yarn': /^(?:cache|unplugged|install-state\.gz|build-state\.yml)$/,
};

/** Tools put this file in a folder to say that all of it is a cache. */
function isMarkedAsCache(folder: string): boolean {
  try {
    return readFileSync(join(folder, 'CACHEDIR.TAG'), 'utf8').startsWith(
      'Signature: 8a477f597d28d172789f06886806bc55',
    );
  } catch {
    return false;
  }
}

/** Whether a tool is known to make this path again. */
export function isRebuilt(root: string, path: string): boolean {
  const parts = path.replace(/\/$/, '').split('/');
  return parts.some((name, index) => {
    const folder = join(root, ...parts.slice(0, index + 1));
    const proof = Object.hasOwn(REBUILT_WITH, name)
      ? REBUILT_WITH[name]
      : undefined;
    const known = Object.hasOwn(REBUILT_PARTS, name)
      ? REBUILT_PARTS[name]
      : undefined;
    return (
      REBUILT_NAMES.test(name) ||
      (proof?.every((file) => existsSync(join(folder, file))) ?? false) ||
      (known !== undefined &&
        parts[index + 1] !== undefined &&
        known.test(parts[index + 1])) ||
      isMarkedAsCache(folder)
    );
  });
}

/**
 * Every ignored file and folder that could be gone for good: all of them,
 * except what a tool is known to make again, and files that the main checkout
 * has too, unchanged. Undefined when Git can't say.
 */
export function onlyHere(
  folder: string,
  main: string | undefined,
): string[] | undefined {
  return ignoredPaths(folder)
    ?.flatMap((path) =>
      // Git names these as a whole, and only some of it is made again.
      /(?:^|\/)\.(?:nx|yarn)\/$/.test(path)
        ? names(join(folder, path)).map((name) => `${path}${name}`)
        : [path],
    )
    .filter((path) => {
      if (isRebuilt(folder, path)) return false;
      if (path.endsWith('/') || main === undefined) return true;
      const other = join(main, path);
      try {
        // Main's can be a link to this one, and then this is the only file.
        return (
          isInside(folder, other) ||
          !readFileSync(join(folder, path)).equals(readFileSync(other))
        );
      } catch {
        return true;
      }
    });
}

/** Whether a tool put this repository here, and nobody has worked in it. */
function isUntouchedDownload(root: string, path: string): boolean {
  const parts = path.split('/');
  const isTools = parts.some((name, index) => {
    const folder = join(root, ...parts.slice(0, index));
    return (
      name === 'node_modules' ||
      (name === 'checkouts' &&
        existsSync(join(folder, 'workspace-state.json'))) ||
      (name === 'vendor' && existsSync(join(folder, 'composer.json')))
    );
  });
  if (!isTools) return false;
  const repository = join(root, path);
  const git = join(repository, '.git');
  if (!lstatSync(git).isDirectory()) return false;
  if (['worktrees', 'modules'].some((name) => existsSync(join(git, name))))
    return false;
  const ask = (args: readonly string[]) => readGit(repository, args)?.trim();
  const reflog = ask(['reflog', 'show', '--all', '--format=%gs']);
  return (
    uncommittedFiles(repository)?.length === 0 &&
    ignoredPaths(repository)?.length === 0 &&
    ask(['for-each-ref', 'refs/stash']) === '' &&
    ask([
      'rev-list',
      '--count',
      '--all',
      'HEAD',
      '--not',
      '--remotes',
      '--tags',
    ]) === '0' &&
    reflog !== undefined &&
    !MADE_A_COMMIT.test(reflog)
  );
}

export interface FolderProblems {
  /** Other Git repositories, which Git would delete with the checkout. */
  readonly repositories: readonly string[];
  /** Folders that can't be read, so nothing says what's in them. */
  readonly unreadable: readonly string[];
  /** Folders that can't be emptied, so a delete would stop halfway. */
  readonly readOnly: readonly string[];
}

/** Look in every folder of a checkout, without following links. */
export function folderProblems(root: string): FolderProblems {
  const repositories: string[] = [];
  const unreadable: string[] = [];
  const readOnly: string[] = [];
  const pending = [''];
  for (let path = pending.pop(); path !== undefined; path = pending.pop()) {
    const folder = join(root, path);
    let inside: Dirent[];
    try {
      inside = readdirSync(folder, { withFileTypes: true });
    } catch {
      unreadable.push(path || '.');
      continue;
    }
    if (inside.length > 0)
      try {
        accessSync(folder, constants.W_OK | constants.X_OK);
      } catch {
        readOnly.push(path || '.');
      }
    const has = (name: string, folderOnly = false) =>
      inside.some(
        (entry) => entry.name === name && (!folderOnly || entry.isDirectory()),
      );
    if (path !== '' && has('.git') && !isUntouchedDownload(root, path))
      repositories.push(path);
    const isBare =
      path !== '' && has('HEAD') && has('objects', true) && has('refs', true);
    // One that's committed here is this repository's own content, and Swift
    // keeps what it downloaded next to this file.
    if (
      isBare &&
      !(
        basename(dirname(path)) === 'repositories' &&
        existsSync(join(root, dirname(dirname(path)), 'workspace-state.json'))
      ) &&
      !readGit(root, ['ls-files', '-z', '--', `:(top,literal)${path}`])
    )
      repositories.push(path);
    for (const entry of inside)
      if (entry.isDirectory() && entry.name !== '.git')
        pending.push(path ? `${path}/${entry.name}` : entry.name);
  }
  return {
    repositories: repositories.sort(),
    unreadable: unreadable.sort(),
    readOnly: readOnly.sort(),
  };
}
