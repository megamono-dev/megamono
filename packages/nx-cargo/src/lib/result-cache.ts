import type { TargetConfiguration } from '@nx/devkit';
import { readFileSync } from 'node:fs';
import { dirname, posix, resolve } from 'node:path';
import type { CargoMetadataPackage, CargoMetadataRecord } from './cargo';

export type InputDefinition = NonNullable<
  TargetConfiguration['inputs']
>[number];

/**
 * What `cargo test` and `cargo clippy` read from the environment. A compiler
 * wrapper such as sccache isn't here, because it doesn't change the result.
 */
const RUST_ENVIRONMENT = [
  'RUSTC',
  'CARGO_BUILD_RUSTC',
  'RUSTC_WORKSPACE_WRAPPER',
  'CARGO_BUILD_RUSTC_WORKSPACE_WRAPPER',
  'RUSTC_BOOTSTRAP',
  'RUSTUP_TOOLCHAIN',
  'RUSTFLAGS',
  'CARGO_ENCODED_RUSTFLAGS',
  'CARGO_BUILD_RUSTFLAGS',
  'RUSTDOCFLAGS',
  'CARGO_ENCODED_RUSTDOCFLAGS',
  'CARGO_BUILD_RUSTDOCFLAGS',
  'CARGO_BUILD_TARGET',
];

/** Cargo and rustup read these where the command runs, which is the root. */
const RUST_SETTINGS = [
  '{workspaceRoot}/.cargo/config.toml',
  '{workspaceRoot}/.cargo/config',
  '{workspaceRoot}/rust-toolchain.toml',
  '{workspaceRoot}/rust-toolchain',
];

interface LockedPackage {
  name: string;
  version: string;
  /** A registry or a Git repository. Crates on this machine have none. */
  source?: string;
  dependencies: string[];
}

export function parseCargoLock(source: string): LockedPackage[] {
  return source
    .split(/^\[\[package\]\][ \t]*\r?$/m)
    .slice(1)
    .map((entry) => {
      // The next table, such as [metadata], isn't part of the package.
      const text = entry.split(/^\[/m)[0];
      const value = (key: string) =>
        new RegExp(`^${key} = "([^"]*)"`, 'm').exec(text)?.[1];
      const list = /^dependencies = \[([^\]]*)\]/m.exec(text)?.[1] ?? '';
      return {
        name: value('name') ?? '',
        version: value('version') ?? '',
        source: value('source'),
        dependencies: [...list.matchAll(/"([^"]+)"/g)].map(([, name]) => name),
      };
    });
}

/**
 * The crates on this machine that a crate is built from, itself included.
 * `cargo metadata --no-deps` doesn't list the ones that `[patch]` brings in,
 * but Cargo.lock does.
 */
function localCrates(
  locked: readonly LockedPackage[],
  pkg: CargoMetadataPackage,
): LockedPackage[] | undefined {
  const start = locked.find(
    ({ name, version, source }) =>
      !source && name === pkg.name && (!pkg.version || version === pkg.version),
  );
  if (!start) return undefined;
  const reached = new Set([start]);
  for (const { dependencies } of reached)
    for (const dependency of dependencies) {
      // The version and the source are there when the name isn't enough.
      const [name, version] = dependency.split(' ');
      for (const candidate of locked)
        if (
          candidate.name === name &&
          (!version || candidate.version === version)
        )
          reached.add(candidate);
    }
  return [...reached].filter(({ source }) => !source);
}

export interface CargoWorkspaceFiles {
  workspaceRoot: string;
  records: readonly CargoMetadataRecord[];
  /** The Cargo.toml and Cargo.lock files that Nx can see and hash. */
  visible: ReadonlySet<string>;
  relative: (path: string) => string;
  projectRoot: (pkg: CargoMetadataPackage) => string;
}

export type ResultCache =
  { inputs: InputDefinition[] } | { uncachedBecause: string };

/**
 * What the result of `cargo test` or `cargo clippy` depends on. A pass that
 * should have run again is worse than a slow run, so when Nx can't see all of
 * it, the answer is why the result can't be cached.
 */
export function resultCache(
  pkg: CargoMetadataPackage,
  record: CargoMetadataRecord,
  files: CargoWorkspaceFiles,
): ResultCache {
  const { workspaceRoot, records, visible, relative, projectRoot } = files;
  const read = (path: string) => {
    try {
      return readFileSync(resolve(workspaceRoot, path), 'utf8');
    } catch {
      return '';
    }
  };
  const lockFile = relative(
    resolve(record.metadata.workspace_root, 'Cargo.lock'),
  );
  if (!visible.has(lockFile))
    return {
      uncachedBecause: `Nx can't see ${lockFile}. Commit it to cache this result`,
    };
  for (const config of ['.cargo/config.toml', '.cargo/config'])
    if (/^[ \t]*paths[ \t]*=/m.test(read(config)))
      return {
        uncachedBecause: `${config} overrides crates with \`paths\``,
      };

  const crates = localCrates(parseCargoLock(read(lockFile)), pkg);
  if (!crates)
    return { uncachedBecause: `${lockFile} doesn't list ${pkg.name} yet` };

  const known = records.flatMap((from) =>
    from.metadata.packages.map((crate) => ({ crate, from })),
  );
  const manifests = new Set<string>();
  const patched = new Set<string>();
  const linked = linkedCrates(pkg, known);
  if (typeof linked === 'string')
    return { uncachedBecause: unseen(relative(linked)) };
  for (const { name, version } of crates) {
    const named = known.filter(
      ({ crate }) =>
        crate.name === name && (!crate.version || crate.version === version),
    );
    // Two Cargo workspaces can each have a crate with this name and version.
    const ours = named.filter(({ crate }) => linked.has(crate));
    const matches = ours.length > 0 ? ours : named;
    if (
      matches.length === 0 ||
      matches.some(({ crate }) => !visible.has(relative(crate.manifest_path)))
    )
      return { uncachedBecause: unseen(name) };
    for (const { crate, from } of matches) {
      // It holds the profiles, lints, patches and versions that crates inherit.
      manifests.add(
        relative(resolve(from.metadata.workspace_root, 'Cargo.toml')),
      );
      // The others are dependencies in the project graph.
      if (!linked.has(crate))
        patched.add(posix.join('{workspaceRoot}', projectRoot(crate), '**/*'));
    }
  }
  return {
    inputs: [
      'default',
      '^default',
      ...[lockFile, ...[...manifests].sort()].map(
        (path) => `{workspaceRoot}/${path}`,
      ),
      ...[...patched].sort(),
      ...RUST_SETTINGS,
      { runtime: 'rustc -vV' },
      ...RUST_ENVIRONMENT.map((env) => ({ env })),
    ],
  };
}

const unseen = (crate: string) =>
  `it uses ${crate}, and Nx can't see the files of that crate`;

/**
 * The crate, and what it reaches through `path` dependencies. Or the first of
 * those paths that isn't a crate in this repository.
 */
function linkedCrates(
  pkg: CargoMetadataPackage,
  known: ReadonlyArray<{ crate: CargoMetadataPackage }>,
): ReadonlySet<CargoMetadataPackage> | string {
  const reached = new Set([pkg]);
  for (const { dependencies } of reached)
    for (const { path } of dependencies) {
      if (!path) continue;
      const found = known.find(
        ({ crate }) => resolve(dirname(crate.manifest_path)) === resolve(path),
      );
      if (!found) return path;
      reached.add(found.crate);
    }
  return reached;
}

/** Clippy looks for its settings in each folder from the crate's upwards. */
export function clippyInputs(crateRoot: string): InputDefinition[] {
  const folders = [''];
  if (crateRoot !== '.')
    for (const part of crateRoot.split('/'))
      folders.push(`${folders.at(-1)}${part}/`);
  return [
    ...folders.flatMap((folder) =>
      ['clippy.toml', '.clippy.toml'].map(
        (file) => `{workspaceRoot}/${folder}${file}`,
      ),
    ),
    { env: 'CLIPPY_CONF_DIR' },
  ];
}
