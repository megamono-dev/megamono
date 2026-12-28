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
  shellPath,
  tomlString,
  versionIn,
  type DoctorCheck,
  type DoctorContext,
  type DoctorFinding,
  type DoctorFix,
  type DoctorProject,
} from './doctor-types.js';

/** From https://rust-lang.org/tools/install/. Windows gets an installer. */
function installRustup({ platform }: DoctorContext): DoctorFix {
  return platform === 'win32'
    ? {
        commands: [],
        note: 'Install it from https://rust-lang.org/tools/install/',
      }
    : {
        commands: [
          "curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh",
        ],
        note: 'Then open a new terminal.',
      };
}

const KEY_PART = String.raw`(?:[\w-]+|"(?:\\.|[^"\\\n])*"|'[^'\n]*')`;
const KEY = String.raw`[ \t]*${KEY_PART}(?:[ \t]*\.[ \t]*${KEY_PART})*[ \t]*`;
const TOML = {
  gap: /(?:\s|#[^\n]*)*/y,
  lineEnd: /[ \t]*(?:#[^\n]*)?(?:\r?\n|$)/y,
  header: new RegExp(String.raw`\[\[${KEY}\]\]|\[${KEY}\]`, 'y'),
  key: new RegExp(`${KEY}=[ \\t]*`, 'y'),
  string:
    /"""(?:\\[\s\S]|[^\\])*?"{3,5}|'''[\s\S]*?'{3,5}|"(?:\\.|[^"\\\n])*"|'[^'\n]*'/y,
  scalar:
    /(?:true|false|[+-]?(?:inf|nan)|0x[\da-fA-F_]+|0o[0-7_]+|0b[01_]+|\d{4}-\d\d-\d\d(?:[Tt ]\d\d:\d\d(?::\d\d(?:\.\d+)?)?(?:[Zz]|[+-]\d\d:\d\d)?)?|\d\d:\d\d(?::\d\d(?:\.\d+)?)?|[+-]?\d[\d_]*(?:\.\d[\d_]*)?(?:[eE][+-]?\d[\d_]*)?)(?![\w.+-])/y,
  comma: /,/y,
  openList: /\[/y,
  closeList: /\]/y,
  openTable: /\{/y,
  closeTable: /\}/y,
} as const;

/** Whether text has TOML's shape. Cargo can't read a manifest that doesn't. */
export function isToml(source: string): boolean {
  const text = source.replace(/^\uFEFF/, '');
  let at = 0;
  const take = (name: keyof typeof TOML): boolean => {
    const pattern = new RegExp(TOML[name]);
    pattern.lastIndex = at;
    if (!pattern.test(text)) return false;
    at = pattern.lastIndex;
    return true;
  };
  const items = (
    close: 'closeList' | 'closeTable',
    item: () => boolean,
  ): boolean => {
    for (;;) {
      take('gap');
      if (take(close)) return true;
      if (!item()) return false;
      take('gap');
      if (!take('comma')) return take(close);
    }
  };
  const value = (): boolean => {
    if (take('string')) return true;
    if (take('openList')) return items('closeList', value);
    if (take('openTable'))
      return items('closeTable', () => take('key') && value());
    return take('scalar');
  };
  for (take('gap'); at < text.length; take('gap'))
    if (!(take('header') || (take('key') && value())) || !take('lineEnd'))
      return false;
  return true;
}

/** A folder and every one above it, up to the workspace root. */
function foldersAbove(folder: string): string[] {
  const folders = [folder];
  while (folder !== '.') {
    folder = posix.dirname(folder);
    folders.push(folder);
  }
  return folders;
}

type RustNeed =
  | { readonly version: string }
  /** A manifest that says something, and nobody can tell what. */
  | { readonly unreadable: string; readonly toml: boolean }
  | undefined;

function readRustVersion(path: string, value: string): RustNeed {
  return /^\d+(?:\.\d+){0,2}$/.test(value)
    ? { version: value }
    : { unreadable: path, toml: true };
}

function rustVersion(
  context: DoctorContext,
  { root }: DoctorProject,
): RustNeed {
  // A Tauri app's crate is in src-tauri.
  const folder = [root, posix.join(root, 'src-tauri')].find(
    (path) => context.read(posix.join(path, 'Cargo.toml')) !== undefined,
  );
  if (folder === undefined) return undefined;
  const manifest = posix.join(folder, 'Cargo.toml');
  const source = context.read(manifest) ?? '';
  if (!isToml(source)) return { unreadable: manifest, toml: false };
  const own = tomlString(source, 'package', 'rust-version');
  if (own !== undefined) return readRustVersion(manifest, own);
  const inherits =
    tomlString(source, 'package', 'rust-version.workspace') === 'true' ||
    /^\s*rust-version\s*=\s*\{\s*workspace\s*=\s*true/m.test(source);
  if (!inherits) {
    const table = source
      .split(/^[ \t]*\[/m)
      .find((part) => /^\s*package\s*\]/.test(part));
    // A number, for example. Cargo only takes a string.
    return /^\s*rust-version\s*=/m.test(table ?? '')
      ? { unreadable: manifest, toml: true }
      : undefined;
  }
  for (const above of foldersAbove(folder)) {
    const path = posix.join(above, 'Cargo.toml');
    const shared = context.read(path) ?? '';
    if (!isToml(shared)) return { unreadable: path, toml: false };
    const version = tomlString(shared, 'workspace.package', 'rust-version');
    if (version !== undefined) return readRustVersion(path, version);
  }
  return undefined;
}

interface Pin {
  readonly path: string;
  readonly folder: string;
  /** Missing when it names a folder with a toolchain instead. */
  readonly channel?: string;
}

/** The nearest rust-toolchain file, which only rustup reads. */
function toolchainPin(
  context: Pick<DoctorContext, 'read'>,
  { root }: Pick<DoctorProject, 'root'>,
): Pin | undefined {
  for (const folder of foldersAbove(root))
    for (const name of ['rust-toolchain', 'rust-toolchain.toml']) {
      const path = posix.join(folder, name);
      const source = context.read(path);
      if (source === undefined) continue;
      if (tomlString(source, 'toolchain', 'path') !== undefined)
        return { path, folder };
      const channel = plainVersion(
        tomlString(source, 'toolchain', 'channel') ??
          (name === 'rust-toolchain' ? source.trim() : undefined),
      );
      return channel ? { path, folder, channel } : undefined;
    }
  return undefined;
}

/**
 * Whether cargo at the root would be a program from a folder that
 * rust-toolchain.toml names, which can be the repository's own.
 */
export function ownRustToolchain(
  context: Pick<DoctorContext, 'read'>,
): boolean {
  const pin = toolchainPin(context, { root: '.' });
  return pin !== undefined && pin.channel === undefined;
}

/** From https://docs.brew.sh/Manpage and https://rust-lang.github.io/rustup/. */
async function updateRust(context: DoctorContext): Promise<DoctorFix> {
  const path = context.which('rustc') ?? '';
  if (/\/Cellar\//.test(path) && !/rustup/.test(path))
    return { commands: ['brew upgrade rust'] };
  if (!context.which('rustup')) return installRustup(context);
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
  if (pin && !pin.channel)
    return [
      {
        ...base,
        id: `rustc${suffix}`,
        status: 'warning',
        unchecked: true,
        message: `${pin.path} uses a toolchain in a folder, which doctor doesn't run, so its version wasn't checked`,
      },
    ];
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
        fix: installRustup(context),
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
  if (absent && pin?.channel)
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
    return needed &&
      'version' in needed &&
      context.compareVersions(version, needed.version) < 0
      ? [{ version: needed.version, name: project.name }]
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
        pin?.channel && /^\d/.test(pin.channel) && context.which('rustup')
          ? {
              commands: [],
              note: `${pin.path} asks for ${pin.channel}. Change its channel to ${highest.version} or later.`,
            }
          : await updateRust(context),
    },
  ];
}

/** The manifests whose Rust version nobody can read, each named once. */
function unreadableVersions(
  context: DoctorContext,
  projects: readonly DoctorProject[],
): DoctorFinding[] {
  const found = new Map<string, { toml: boolean; names: string[] }>();
  for (const project of projects) {
    const need = rustVersion(context, project);
    if (!need || !('unreadable' in need)) continue;
    const entry = found.get(need.unreadable) ?? { toml: need.toml, names: [] };
    entry.names.push(project.name);
    found.set(need.unreadable, entry);
  }
  return [...found].map(([path, { toml, names }]) => {
    const file = shellPath(path, context.platform);
    return {
      id: `rust-version:${path}`,
      category: 'toolchain',
      status: 'warning',
      unchecked: true,
      message: toml
        ? `rust-version in ${path} isn't a version, so it wasn't checked`
        : `${path} isn't valid TOML, so the Rust version it needs wasn't checked`,
      neededBy: names,
      fix: toml
        ? { commands: [], note: 'Use a version in quotes, such as "1.90".' }
        : {
            commands: file
              ? [
                  `cargo metadata --no-deps --format-version 1 --manifest-path ${file}`,
                ]
              : [],
            note: 'Cargo says where the problem is.',
          },
    };
  });
}

/** Whether megamono.json asks to share compiled crates between worktrees. */
function wantsSccache(context: DoctorContext): boolean {
  try {
    const { worktrees } = JSON.parse(context.read('megamono.json') ?? '{}') as {
      worktrees?: { rust?: unknown };
    };
    return worktrees?.rust === 'sccache';
  } catch {
    return false;
  }
}

/** The targets build without it, so it's never a reason to exit 1. */
async function checkSccache(
  context: DoctorContext,
  neededBy: readonly string[],
): Promise<readonly DoctorFinding[]> {
  if (!wantsSccache(context)) return [];
  const outcome = await context.run('sccache', ['--version']);
  const version =
    outcome.status === 'ok'
      ? versionIn(outcome.output, /sccache (\d+\.\d+\.\d+)/)
      : undefined;
  const base = { id: 'sccache', category: 'cache' as const, neededBy };
  if (version)
    return [
      {
        ...base,
        status: 'ok',
        message: `sccache ${version} shares compiled crates between worktrees`,
        found: version,
      },
    ];
  if (outcome.status !== 'missing')
    return [{ ...brokenTool('sccache', outcome, neededBy), category: 'cache' }];
  return [
    {
      ...base,
      status: 'warning',
      message:
        "sccache isn't installed, so each worktree compiles every crate itself",
      fix: {
        commands:
          context.platform === 'darwin' && context.which('brew')
            ? ['brew install sccache']
            : ['cargo install sccache --locked'],
        note: 'worktrees.rust in megamono.json asks for it.',
      },
    },
  ];
}

export const rustCheck: DoctorCheck = {
  id: 'rust',
  platform: 'rust',
  manifests: ['Cargo.toml'],
  broken: (source) => !isToml(source),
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
    return [
      ...findings.flat(),
      ...unreadableVersions(context, projects),
      ...(await checkSccache(
        context,
        projects.map(({ name }) => name),
      )),
    ];
  },
};
