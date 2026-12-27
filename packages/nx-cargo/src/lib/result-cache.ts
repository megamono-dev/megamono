import type { TargetConfiguration } from '@nx/devkit';
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { dirname, extname, join, relative, resolve } from 'node:path';
import type { CargoMetadataPackage, CargoMetadataRecord } from './cargo';
import { cargoConfig, crateFolders, isInside } from './rust-state';

export type InputDefinition = NonNullable<
  TargetConfiguration['inputs']
>[number];

/**
 * Cargo and rustup read these where the command runs, which is the root. The
 * hash of the Rust state covers them too, but `nx affected` only sees files.
 */
const RUST_SETTINGS = [
  '{workspaceRoot}/.cargo/config.toml',
  '{workspaceRoot}/.cargo/config',
  '{workspaceRoot}/rust-toolchain.toml',
  '{workspaceRoot}/rust-toolchain',
];

/**
 * Different every time, so nothing comes from the cache even when
 * `targetDefaults` sets `cache: true`, which a plugin can't override.
 */
export const NEVER_THE_SAME = {
  runtime: changingWithoutNode('node -p performance.timeOrigin'),
};

/**
 * Nx takes a command that fails for an answer that stays the same. So when node
 * isn't there, the shell answers with the time and its own number. sh fills in
 * the first two and cmd the others, and each prints the rest as it is.
 *
 * None of these commands can have quotes: before 23.2, Nx on Windows breaks them.
 */
function changingWithoutNode(command: string): string {
  return `${command} || echo $$ $(date) %TIME% %RANDOM%`;
}

/** Worktrees that share one node_modules folder need the same command. */
export function rustStateCommand(
  workspaceRoot: string,
  folder = __dirname,
): string {
  const file = `print-rust-state${extname(__filename)}`;
  const installed = `node_modules/@megamono/nx-cargo/dist/lib/${file}`;
  const path = existsSync(join(workspaceRoot, installed))
    ? installed
    : relative(workspaceRoot, join(folder, file)).replaceAll('\\', '/');
  if (!/^[\w@.:/+-]+$/.test(path))
    throw new Unsure(
      `the path of @megamono/nx-cargo, ${path}, has a space or a special character`,
    );
  return changingWithoutNode(`node ${path}`);
}

/**
 * Nx 22.7 can store a pass under the wrong key: its daemon keeps a variable that
 * is gone, and answers for a `runtime` input with it. The first previews of 23.0
 * do that too. RUSTFLAGS would then repeat a pass that never had it.
 */
export function whyNotWithNx(version: string | undefined): string | undefined {
  const [major, minor, patch] = (
    /^([1-9]\d*)\.(\d+)\.(\d+)(?=$|[-+])/.exec(version ?? '') ?? []
  )
    .slice(1)
    .map(Number);
  if (major === undefined) return "it isn't clear which version of Nx runs it";
  const preview = version?.includes('-') && minor === 0 && patch === 0;
  return (major === 22 && minor >= 7) || (major === 23 && preview)
    ? `the daemon of Nx ${version} may keep old environment variables, so Nx could repeat a pass from before a change`
    : undefined;
}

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

/** Finds the crates on this machine that a crate in Cargo.lock is built from. */
class Lockfile {
  private readonly byName = new Map<string, LockedPackage[]>();
  /** Those crates, and all that can lead to one. The rest is most of them. */
  private readonly relevant = new Set<LockedPackage>();

  constructor(source: string) {
    const locked = parseCargoLock(source);
    for (const entry of locked)
      this.byName.set(entry.name, [
        ...(this.byName.get(entry.name) ?? []),
        entry,
      ]);
    const users = new Map<LockedPackage, LockedPackage[]>();
    for (const entry of locked) {
      if (!entry.source) this.relevant.add(entry);
      for (const used of this.uses(entry))
        users.set(used, [...(users.get(used) ?? []), entry]);
    }
    for (const entry of this.relevant)
      for (const user of users.get(entry) ?? []) this.relevant.add(user);
  }

  private uses({ dependencies }: LockedPackage): LockedPackage[] {
    return dependencies.flatMap((dependency) => {
      // The version and the source are there when the name isn't enough.
      const [name, version] = dependency.split(' ');
      return (this.byName.get(name) ?? []).filter(
        (candidate) => !version || candidate.version === version,
      );
    });
  }

  /**
   * `cargo metadata --no-deps` doesn't list the crates that `[patch]` brings
   * in, but Cargo.lock does.
   */
  localCrates(pkg: CargoMetadataPackage): LockedPackage[] | undefined {
    const start = this.byName
      .get(pkg.name)
      ?.find(
        ({ version, source }) =>
          !source && (!pkg.version || version === pkg.version),
      );
    if (!start) return undefined;
    const reached = new Set([start]);
    for (const entry of reached)
      for (const used of this.uses(entry))
        if (this.relevant.has(used)) reached.add(used);
    return [...reached].filter(({ source }) => !source);
  }

  /** Whether it takes this crate from a registry or Git, and nowhere else. */
  onlyDownloads(name: string): boolean {
    const entries = this.byName.get(name);
    return !!entries && entries.every(({ source }) => source);
  }
}

export interface CargoWorkspaceFiles {
  workspaceRoot: string;
  records: readonly CargoMetadataRecord[];
  /** The Cargo.toml, Cargo.lock and Rust files that Nx can hash, if it said. */
  visible: ReadonlySet<string> | undefined;
  relative: (path: string) => string;
  nxVersion: string | undefined;
}

export type ResultCache =
  | {
      inputs: InputDefinition[];
      /** Clippy also reads its settings from each folder above a crate. */
      clippyInputs: InputDefinition[];
    }
  | { uncachedBecause: string };

type Resolved = ReadonlyMap<string, CargoMetadataPackage>;

/** Why a result can't be cached. */
class Unsure extends Error {}

/**
 * What the result of `cargo test` or `cargo clippy` depends on. A pass that
 * should have run again is worse than a slow run. So every path that Cargo
 * names has to be one that Nx hashes, or the answer is why it isn't cached.
 */
export function resultCaches(
  files: CargoWorkspaceFiles,
): (pkg: CargoMetadataPackage, record: CargoMetadataRecord) => ResultCache {
  const { workspaceRoot, records, relative: fromRoot } = files;
  const visible = files.visible ?? new Set();
  const once = <T>(find: (path: string) => T) => {
    const found = new Map<string, T>();
    return (path: string) => {
      if (!found.has(path)) found.set(path, find(path));
      return found.get(path) as T;
    };
  };
  const read = once((path) => {
    try {
      return readFileSync(resolve(workspaceRoot, path), 'utf8');
    } catch {
      return '';
    }
  });
  const lockfile = once((path) => new Lockfile(read(path)));

  const byFolder = new Map<string, CargoMetadataPackage>();
  const byName = new Map<string, CargoMetadataPackage[]>();
  const cargoWorkspace = new Map<CargoMetadataPackage, string>();
  for (const { metadata } of records)
    for (const crate of metadata.packages) {
      byFolder.set(resolve(dirname(crate.manifest_path)), crate);
      byName.set(crate.name, [...(byName.get(crate.name) ?? []), crate]);
      cargoWorkspace.set(
        crate,
        fromRoot(resolve(metadata.workspace_root, 'Cargo.toml')),
      );
    }

  const folderInput = (folder: string) =>
    folder === '.' ? '{workspaceRoot}/**/*' : `{workspaceRoot}/${folder}/**/*`;

  /** The files of one crate. Its Cargo.toml can name some in other folders. */
  const crateInputs = once((folder) => {
    const crate = byFolder.get(folder);
    if (!crate || !visible.has(fromRoot(crate.manifest_path)))
      return { unseen: crate?.name ?? fromRoot(folder), inputs: [] };
    const inputs = [folderInput(fromRoot(folder))];
    for (const { src_path: source } of crate.targets) {
      if (!source) continue;
      const path = fromRoot(source);
      if (!visible.has(path) || isLinked(folder, source))
        return { unseen: path, inputs: [] };
      if (!isInside(folder, source))
        inputs.push(folderInput(fromRoot(dirname(source))));
    }
    // Rust often includes it as documentation, with tests in it.
    const readme = crate.readme && resolve(folder, crate.readme);
    if (readme && isInside(workspaceRoot, readme) && !isInside(folder, readme))
      inputs.push(`{workspaceRoot}/${fromRoot(readme)}`);
    return { inputs };
  });

  const named = cargoConfig(workspaceRoot).paths;
  const configured = crateFolders(named).filter(
    (folder) => folder !== resolve(workspaceRoot),
  );
  const configuredInputs = named
    .map(fromRoot)
    .filter(
      (path) =>
        path !== '.' && isInside(workspaceRoot, resolve(workspaceRoot, path)),
    )
    .map((path) =>
      statSync(resolve(workspaceRoot, path)).isDirectory()
        ? folderInput(path)
        : `{workspaceRoot}/${path}`,
    );

  /** The crates it reaches through `path`, and those Cargo's config adds. */
  function linkedCrates(pkg: CargoMetadataPackage): Resolved {
    const reached = new Map<string, CargoMetadataPackage>();
    const queue = [resolve(dirname(pkg.manifest_path)), ...configured];
    for (const folder of queue) {
      if (reached.has(folder)) continue;
      const crate = byFolder.get(folder);
      if (!crate) throw new Unsure(unseen(fromRoot(folder)));
      reached.set(folder, crate);
      for (const { path } of crate.dependencies)
        if (path) queue.push(resolve(path));
    }
    return reached;
  }

  function find(
    pkg: CargoMetadataPackage,
    record: CargoMetadataRecord,
  ): ResultCache {
    const because = whyNotWithNx(files.nxVersion);
    if (because) throw new Unsure(because);
    if (!files.visible)
      throw new Unsure("Nx didn't list the files it can hash");
    const root = record.metadata.workspace_root;
    const lockPath = fromRoot(resolve(root, 'Cargo.lock'));
    if (!visible.has(lockPath))
      throw new Unsure(
        read(lockPath)
          ? `Git or .nxignore ignores ${lockPath}, so Nx can't see it`
          : `there's no ${lockPath} yet`,
      );
    const lock = lockfile(lockPath);
    const locked = lock.localCrates(pkg);
    if (!locked) throw new Unsure(`${lockPath} doesn't list ${pkg.name} yet`);

    const linked = linkedCrates(pkg);
    const reached = new Map(linked);
    const linkedPackages = new Set(linked.values());
    for (const { name, version } of locked) {
      const known = (byName.get(name) ?? []).filter(
        (crate) => !crate.version || crate.version === version,
      );
      if (known.length === 0) throw new Unsure(unseen(name));
      // Two Cargo workspaces can each have a crate with this name and version.
      if (known.some((crate) => linkedPackages.has(crate))) continue;
      for (const crate of known)
        reached.set(resolve(dirname(crate.manifest_path)), crate);
    }

    const manifests = new Set([fromRoot(resolve(root, 'Cargo.toml'))]);
    const folders = new Set<string>();
    for (const [folder, crate] of reached) {
      const { inputs, unseen: hidden } = crateInputs(folder);
      if (hidden) throw new Unsure(unseen(hidden));
      for (const input of inputs) folders.add(input);
      // It holds the profiles, lints, patches and versions that crates inherit.
      manifests.add(cargoWorkspace.get(crate) as string);
    }
    // Cargo updates the lockfile when it runs, and only then uses the patch.
    const patches = /^\s*\[\s*["']?patch\b[^]*/m.exec(
      read(fromRoot(resolve(root, 'Cargo.toml'))),
    )?.[0];
    for (const name of patches ? byName.keys() : [])
      if (patches?.includes(name) && lock.onlyDownloads(name))
        throw new Unsure(
          `${lockPath} may be out of date: it downloads ${name}, which is also a crate here`,
        );

    return {
      inputs: [
        'default',
        '^default',
        ...[lockPath, ...[...manifests].sort()].map(
          (path) => `{workspaceRoot}/${path}`,
        ),
        ...[...folders].sort(),
        ...configuredInputs,
        ...RUST_SETTINGS,
        { runtime: rustStateCommand(workspaceRoot) },
      ],
      clippyInputs: clippyInputs([...reached.keys()].map(fromRoot)),
    };
  }

  return (pkg, record) => {
    try {
      return find(pkg, record);
    } catch (error) {
      if (error instanceof Unsure) return { uncachedBecause: error.message };
      throw error;
    }
  };
}

const unseen = (path: string) => `it uses ${path}, which Nx can't hash`;

/** Nx hashes where a link points, and not what is there. */
function isLinked(folder: string, source: string): boolean {
  try {
    return (
      realpathSync(source) !==
      join(realpathSync(folder), relative(folder, source))
    );
  } catch {
    return false;
  }
}

function clippyInputs(crates: readonly string[]): InputDefinition[] {
  const folders = new Set(['']);
  for (const crate of crates) {
    let folder = '';
    if (crate !== '.')
      for (const part of crate.split('/'))
        folders.add((folder = `${folder}${part}/`));
  }
  return [...folders]
    .sort()
    .flatMap((folder) =>
      ['clippy.toml', '.clippy.toml'].map(
        (file) => `{workspaceRoot}/${folder}${file}`,
      ),
    );
}
