/*
 * Doctor's Rust check. It ships with @megamono/nx-cargo, and @megamono/plugin
 * keeps it for repositories without that plugin. Edit it only in
 * packages/plugin/src/lib/doctor-check-rust.ts, then run
 * `node tools/sync-shared-files.mjs`.
 */
import { posix } from 'node:path';
import {
  brokenTool,
  highestNeed,
  plainVersion,
  tomlString,
  versionIn,
  type DoctorCheck,
  type DoctorContext,
  type DoctorFinding,
  type DoctorFix,
  type DoctorProject,
} from './doctor-types.js';

/** From https://www.rust-lang.org/tools/install. */
const INSTALL_RUSTUP =
  "curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh";

/** A folder and every one above it, up to the workspace root. */
function foldersAbove(folder: string): string[] {
  const folders = [folder];
  while (folder !== '.') {
    folder = posix.dirname(folder);
    folders.push(folder);
  }
  return folders;
}

function rustVersion(
  context: DoctorContext,
  { root }: DoctorProject,
): string | undefined {
  // A Tauri app's crate is in src-tauri.
  const folder = [root, posix.join(root, 'src-tauri')].find(
    (path) => context.read(posix.join(path, 'Cargo.toml')) !== undefined,
  );
  if (folder === undefined) return undefined;
  const source = context.read(posix.join(folder, 'Cargo.toml')) ?? '';
  const own = tomlString(source, 'package', 'rust-version');
  if (own) return plainVersion(own);
  const inherits =
    tomlString(source, 'package', 'rust-version.workspace') === 'true' ||
    /^\s*rust-version\s*=\s*\{\s*workspace\s*=\s*true/m.test(source);
  if (!inherits) return undefined;
  for (const above of foldersAbove(folder)) {
    const shared = tomlString(
      context.read(posix.join(above, 'Cargo.toml')) ?? '',
      'workspace.package',
      'rust-version',
    );
    if (shared) return plainVersion(shared);
  }
  return undefined;
}

interface Pin {
  readonly path: string;
  readonly folder: string;
  readonly channel: string;
}

/** The nearest rust-toolchain file, which only rustup reads. */
function toolchainPin(
  context: DoctorContext,
  { root }: DoctorProject,
): Pin | undefined {
  for (const folder of foldersAbove(root))
    for (const name of ['rust-toolchain', 'rust-toolchain.toml']) {
      const path = posix.join(folder, name);
      const source = context.read(path);
      if (source === undefined) continue;
      const channel = plainVersion(
        tomlString(source, 'toolchain', 'channel') ??
          (name === 'rust-toolchain' ? source.trim() : undefined),
      );
      return channel ? { path, folder, channel } : undefined;
    }
  return undefined;
}

async function updateRust(context: DoctorContext): Promise<DoctorFix> {
  const path = context.which('rustc') ?? '';
  if (/\/Cellar\//.test(path) && !/rustup/.test(path))
    return { commands: ['brew upgrade rust'] };
  if (!context.which('rustup'))
    return { commands: [INSTALL_RUSTUP], note: 'Then open a new terminal.' };
  const list = await context.run('rustup', ['toolchain', 'list']);
  // With one version as the default, `rustup update` has nothing to move to.
  const fixed =
    list.status === 'ok' && /^\d[^\n]*\([^)]*default/m.test(list.output);
  return {
    commands: fixed
      ? ['rustup update stable', 'rustup default stable']
      : ['rustup update'],
  };
}

async function checkToolchain(
  context: DoctorContext,
  projects: readonly DoctorProject[],
  pin: Pin | undefined,
): Promise<readonly DoctorFinding[]> {
  const suffix = pin && pin.folder !== '.' ? `:${pin.folder}` : '';
  const names = projects.map(({ name }) => name);
  const base = { category: 'toolchain' as const, neededBy: names };
  // Every tool answers for the folder it runs in.
  const cwd = pin?.folder ?? '.';
  const [cargo, rustc] = await Promise.all([
    context.run('cargo', ['--version'], { cwd }),
    context.run('rustc', ['--version'], { cwd }),
  ]);
  if (cargo.status === 'missing' || rustc.status === 'missing') {
    const absent = [
      ...(cargo.status === 'missing' ? ['cargo'] : []),
      ...(rustc.status === 'missing' ? ['rustc'] : []),
    ];
    return [
      {
        ...base,
        id: `${absent[0]}${suffix}`,
        status: 'missing',
        message: absent.join(' and '),
        fix: { commands: [INSTALL_RUSTUP], note: 'Then open a new terminal.' },
      },
    ];
  }
  const absent = [cargo, rustc].some(
    (tool) =>
      tool.status === 'failed' &&
      /toolchain '[^']+' (?:is not installed|may not be able)/.test(
        tool.output,
      ),
  );
  if (absent && pin)
    return [
      {
        ...base,
        id: `rustc${suffix}`,
        status: 'missing',
        message: `Rust ${pin.channel}, which ${pin.path} asks for`,
        needed: pin.channel,
        fix: { commands: [`rustup toolchain install ${pin.channel}`] },
      },
    ];
  const cargoVersion =
    cargo.status === 'ok'
      ? versionIn(cargo.output, /^cargo (\d+\.\d+\.\d+)/m)
      : undefined;
  const version =
    rustc.status === 'ok'
      ? versionIn(rustc.output, /^rustc (\d+\.\d+\.\d+)/m)
      : undefined;
  const findings: DoctorFinding[] = [
    cargoVersion
      ? {
          ...base,
          id: `cargo${suffix}`,
          status: 'ok',
          message: `cargo ${cargoVersion}`,
          found: cargoVersion,
        }
      : { ...brokenTool('cargo', cargo, names), id: `cargo${suffix}` },
  ];
  if (!version)
    return [
      ...findings,
      { ...brokenTool('rustc', rustc, names), id: `rustc${suffix}` },
    ];
  const unmet = projects.flatMap((project) => {
    const needed = rustVersion(context, project);
    return needed && context.compareVersions(version, needed) < 0
      ? [{ version: needed, name: project.name }]
      : [];
  });
  const highest = highestNeed(unmet, context.compareVersions);
  if (!highest)
    return [
      ...findings,
      {
        ...base,
        id: `rustc${suffix}`,
        status: 'ok',
        message: `rustc ${version}`,
        found: version,
      },
    ];
  return [
    ...findings,
    {
      ...base,
      id: `rustc${suffix}`,
      status: 'wrong-version',
      message: `rustc ${version} < ${highest.version}`,
      found: version,
      needed: highest.version,
      neededBy: unmet.map(({ name }) => name),
      fix:
        pin && /^\d/.test(pin.channel) && context.which('rustup')
          ? {
              commands: [],
              note: `${pin.path} asks for ${pin.channel}. Change its channel to ${highest.version} or later.`,
            }
          : await updateRust(context),
    },
  ];
}

export const rustCheck: DoctorCheck = {
  id: 'rust',
  platform: 'rust',
  manifests: ['Cargo.toml'],
  async run(context, projects) {
    // Folders can pin their own toolchain, so check each one that's in use.
    const groups = new Map<
      string,
      { pin: Pin | undefined; projects: DoctorProject[] }
    >();
    for (const project of projects) {
      const pin = toolchainPin(context, project);
      const group = groups.get(pin?.path ?? '') ?? { pin, projects: [] };
      group.projects.push(project);
      groups.set(pin?.path ?? '', group);
    }
    const findings = await Promise.all(
      [...groups.values()].map((group) =>
        checkToolchain(context, group.projects, group.pin),
      ),
    );
    return findings.flat();
  },
};
