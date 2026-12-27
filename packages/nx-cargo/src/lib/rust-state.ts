import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
} from 'node:path';

/**
 * What decides a Rust result and isn't a file that Nx hashes: the toolchain,
 * the environment, and Cargo's config, which can be ignored by Git, above the
 * repository or in a home folder. Nx runs this through print-rust-state.
 */

type Environment = Readonly<Record<string, string | undefined>>;

/** These say where, how fast or how loudly Cargo works, and hold its tokens. */
const HARMLESS =
  /^(CARGO_HOME|RUSTUP_HOME|CARGO_MAKEFLAGS|CARGO_INCREMENTAL|CARGO_(BUILD_)?(TARGET_DIR|BUILD_DIR)|CARGO_BUILD_(JOBS|INCREMENTAL)|CARGO_(TERM|NET|HTTP|REGISTRY|REGISTRIES|INSTALL)_.*)$/;
const WRAPPERS = /^(RUSTC_WRAPPER|CARGO_BUILD_RUSTC_WRAPPER)$/;
const LARGE = 1_000_000;

export interface CargoConfigFile {
  path: string;
  source: string;
}

const readText = (path: string) => {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return undefined;
  }
};

export const isInside = (folder: string, path: string) => {
  const from = relative(folder, path);
  return !/^\.\.(?:[\\/]|$)/.test(from) && !isAbsolute(from);
};

/**
 * Every path in a Cargo config file that exists. It takes any string that names
 * something, so it doesn't have to know each setting. Aliases and the folders
 * that Cargo writes to are left out.
 */
function namedPaths({ path, source }: CargoConfigFile, cwd: string): string[] {
  const bases = [dirname(path), dirname(dirname(path)), cwd];
  const found = new Set<string>();
  let table = '';
  for (const line of source.split(/\r?\n/)) {
    table = /^\s*\[+\s*([^\]]*)/.exec(line)?.[1] ?? table;
    if (/^["']?alias\b/.test(table)) continue;
    if (/^\s*["']?(build\.)?(target-dir|build-dir|root)["']?\s*=/.test(line))
      continue;
    for (const [, basic, literal] of line.matchAll(
      /"((?:[^"\\]|\\.)*)"|'([^']*)'/g,
    )) {
      const text = literal ?? basic.replace(/\\(["\\])/g, '$1');
      // Flags such as -Clink-arg=-Tmemory.x hold a path too.
      const parts = text
        .split(/[\s=,]+/)
        .flatMap((part) => [part, part.replace(/^-[A-Za-z]/, '')]);
      for (const part of new Set([text, ...parts]))
        if (part)
          for (const base of bases) {
            const candidate = resolve(base, part);
            if (existsSync(candidate)) found.add(candidate);
          }
    }
  }
  return [...found];
}

/** The files Cargo reads its settings from in this folder, and all they name. */
export function cargoConfig(
  cwd: string,
  env: Environment = process.env,
): { files: CargoConfigFile[]; paths: string[] } {
  const folders = [join(cwd, '.cargo')];
  for (let folder = cwd; dirname(folder) !== folder; folder = dirname(folder))
    folders.push(join(dirname(folder), '.cargo'));
  folders.push(
    env.CARGO_HOME ? resolve(cwd, env.CARGO_HOME) : join(homedir(), '.cargo'),
  );
  const files = new Map<string, CargoConfigFile>();
  const paths = new Set<string>();
  const queue = folders.flatMap((folder) => [
    join(folder, 'config.toml'),
    join(folder, 'config'),
  ]);
  for (const path of queue) {
    if (files.has(path)) continue;
    const source = readText(path);
    if (source === undefined) continue;
    const file = { path, source };
    files.set(path, file);
    for (const named of namedPaths(file, cwd)) {
      paths.add(named);
      // `include` reads more settings, and those can name more.
      if (named.endsWith('.toml')) queue.push(named);
    }
  }
  return {
    files: [...files.values()],
    paths: [...paths].filter((path) => !files.has(path)),
  };
}

/** The folders of crates that Cargo's config brings in, such as `paths`. */
export const crateFolders = (paths: readonly string[]) =>
  paths.filter((path) => existsSync(join(path, 'Cargo.toml')));

/** Only a hash, so no setting or token ends up in Nx's files. */
export function rustState(cwd: string, env: Environment = process.env): string {
  const { files, paths } = cargoConfig(cwd, env);
  const outside = crateFolders(paths).find((path) => !isInside(cwd, path));
  if (outside) throw new Error(`Nx can't see the files in ${outside}`);

  const hash = createHash('sha256');
  const add = (...parts: string[]) => hash.update(JSON.stringify(parts));
  for (const tool of [env.RUSTC || env.CARGO_BUILD_RUSTC || 'rustc', 'cargo']) {
    const { status, stdout } = spawnSync(tool, ['-vV'], {
      cwd,
      encoding: 'utf8',
      env: env as NodeJS.ProcessEnv,
    });
    if (status !== 0) throw new Error(`${tool} didn't run`);
    add('tool', stdout);
  }
  for (const name of Object.keys(env).sort()) {
    const value = env[name];
    if (value === undefined || !/^(CARGO|RUST|CLIPPY)/.test(name)) continue;
    if (HARMLESS.test(name)) continue;
    // sccache doesn't change a result, but another wrapper might.
    if (WRAPPERS.test(name) && /^(sccache(\.exe)?)?$/.test(basename(value)))
      continue;
    add('env', name, value);
  }
  for (const { source } of files) add('config', source);
  for (const path of paths) {
    const { size, mtimeMs, isFile } = describe(path);
    if (!isFile) continue;
    add(
      'file',
      size > LARGE
        ? `${size} ${mtimeMs}`
        : createHash('sha256').update(readFileSync(path)).digest('hex'),
    );
  }
  return hash.digest('hex');
}

function describe(path: string) {
  const stats = statSync(path);
  return { size: stats.size, mtimeMs: stats.mtimeMs, isFile: stats.isFile() };
}
