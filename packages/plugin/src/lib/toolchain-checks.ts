/*
 * The one set of checks for the running Node and package manager. The init
 * preflight, `verify dependencies` and `megamono doctor` all call it, and each
 * says what it found in its own words. The CLI ships a copy. Edit it only in
 * packages/plugin/src/lib/toolchain-checks.ts, then run
 * `node tools/sync-shared-files.mjs`.
 */
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { coerce, lt, satisfies, valid, validRange } from 'semver';
import type { DoctorFix, ToolOutput } from './doctor-types.js';
import {
  findTool,
  NO_PROJECT_CODE,
  OFFLINE_ENVIRONMENT,
  runTool,
} from './run-tool.js';
import {
  cappedRangeFix,
  packageManagerMatches,
  runtimePolicyIssue,
  type NodeDeclarations,
  type RuntimeFinding,
  type RuntimePolicy,
} from './runtime-policy.js';

const SUPPORTED_MANAGERS = ['npm', 'pnpm', 'yarn', 'bun'] as const;
type SupportedManager = (typeof SUPPORTED_MANAGERS)[number];

/** The parts of the root package.json that name a toolchain. */
export interface ToolchainManifest {
  readonly packageManager?: unknown;
  readonly engines?: unknown;
}

export type PackageManagerProblem =
  /** package.json names one that Megamono doesn't support. */
  | { readonly code: 'unsupported'; readonly declaration: string }
  /** Several package managers have a root lockfile. */
  | { readonly code: 'conflict'; readonly locked: readonly SupportedManager[] }
  /** package.json names one, and the lockfile belongs to another. */
  | {
      readonly code: 'disagreement';
      readonly declaration: string;
      readonly locked: SupportedManager;
    }
  | { readonly code: 'unresolved' };

export interface PackageManagerSelection {
  /** The lockfile's owner, or else the one package.json names. */
  readonly selected?: SupportedManager;
  /** `name@version` from package.json. */
  readonly declaration?: string;
  readonly problems: readonly PackageManagerProblem[];
}

/** Which package manager a repository uses, and anything unclear about it. */
export function selectPackageManager(
  manifest: ToolchainManifest,
  locked: readonly SupportedManager[],
): PackageManagerSelection {
  const declaration =
    typeof manifest.packageManager === 'string'
      ? manifest.packageManager
      : undefined;
  const name = declaration?.split('@')[0];
  const declared = SUPPORTED_MANAGERS.find((manager) => manager === name);
  const selected = locked[0] ?? declared;
  const problems: PackageManagerProblem[] = [];
  if (declaration && name && !declared)
    problems.push({ code: 'unsupported', declaration });
  if (locked.length > 1) problems.push({ code: 'conflict', locked });
  if (declaration && declared && locked.length === 1 && locked[0] !== declared)
    problems.push({ code: 'disagreement', declaration, locked: locked[0] });
  if (!selected) problems.push({ code: 'unresolved' });
  return {
    ...(selected ? { selected } : {}),
    ...(declaration ? { declaration } : {}),
    problems,
  };
}

export interface ToolchainState {
  /** Leave out to skip what depends on the running Node. */
  readonly node?: string;
  readonly packageManager?: {
    readonly name: string;
    /** Missing when it isn't installed, or wasn't asked. */
    readonly version?: string;
    /** Why an installed one's version can't be read. */
    readonly unread?: string;
  };
  readonly manifest?: ToolchainManifest;
  /** Leave out to skip the repository's Node pins. */
  readonly declarations?: NodeDeclarations;
  readonly ci?: boolean;
}

export type DeclarationIssueCode =
  /** The running Node is outside `engines.node`. */
  | 'node-range-mismatch'
  /** `engines.node` isn't a version range. */
  | 'node-range-unreadable'
  /** Another major than `packageManager` names. It may rewrite the lockfile. */
  | 'package-manager-major-mismatch'
  /** pnpm only: not the exact version that `packageManager` names. */
  | 'package-manager-version-mismatch'
  /** pnpm only: outside `engines.pnpm`. */
  | 'package-manager-range-mismatch'
  /** pnpm only: `packageManager` doesn't name an exact version. */
  | 'package-manager-unpinned';

export interface DeclarationIssue {
  readonly code: DeclarationIssueCode;
  /** The running version, when that's the problem. */
  readonly active?: string;
  /** What the repository's package.json says, as written. */
  readonly declared: string;
  /** The range that was checked, when it isn't `declared`. */
  readonly range?: string;
}

export interface ToolchainCheck {
  /** What spec 0030's policy says about the running versions and the pins. */
  readonly policy: readonly RuntimeFinding[];
  /** Where the running versions differ from what package.json asks for. */
  readonly declared: readonly DeclarationIssue[];
}

/**
 * The repository's own `engines.node`. An upper bound an earlier Megamono wrote
 * isn't the owner's choice, so it doesn't stop a newer Node.
 */
export function declaredNodeRange(value: unknown): string | undefined {
  if (typeof value !== 'string' || !validRange(value)) return undefined;
  const capped = cappedRangeFix(value);
  return capped?.writtenByMegamono ? capped.to : value;
}

/** A prerelease counts as its release, or matches a range that names it. */
function satisfiesNode(active: string, range: string): boolean {
  const release = coerce(active);
  return !release || satisfies(release, range) || satisfies(active, range);
}

function engine(manifest: ToolchainManifest | undefined, name: string) {
  const engines = manifest?.engines;
  const value =
    typeof engines === 'object' && engines !== null
      ? (engines as Record<string, unknown>)[name]
      : undefined;
  return value || undefined;
}

function managerIssues(state: ToolchainState): DeclarationIssue[] {
  const { packageManager, manifest } = state;
  const declaration = manifest?.packageManager;
  if (
    !packageManager ||
    typeof declaration !== 'string' ||
    !declaration.startsWith(`${packageManager.name}@`)
  )
    return [];
  const { name, version: active } = packageManager;
  const wanted = declaration.slice(name.length + 1);
  const issues: DeclarationIssue[] = [];
  if (active && wanted && !packageManagerMatches(active, wanted))
    issues.push({
      code: 'package-manager-major-mismatch',
      active,
      declared: declaration,
    });
  // CI installs this exact pnpm, so `verify dependencies` holds everyone to it.
  if (name !== 'pnpm') return issues;
  // Corepack can add a hash after a plus. It isn't part of the version.
  const exact = valid(wanted);
  if (!exact)
    issues.push({ code: 'package-manager-unpinned', declared: declaration });
  else if (active && active !== exact)
    issues.push({
      code: 'package-manager-version-mismatch',
      active,
      declared: declaration,
    });
  const range = engine(manifest, name);
  if (active && range && !satisfies(active, String(range)))
    issues.push({
      code: 'package-manager-range-mismatch',
      active,
      declared: declaration,
      range: String(range),
    });
  return issues;
}

export function checkToolchain(
  state: ToolchainState,
  policy: RuntimePolicy,
): ToolchainCheck {
  const engines = engine(state.manifest, 'node');
  const range = declaredNodeRange(engines);
  const written = String(engines ?? '');
  return {
    policy: runtimePolicyIssue(
      {
        ...(state.node === undefined ? {} : { node: state.node }),
        ...(state.packageManager
          ? { packageManager: state.packageManager }
          : {}),
        ...(state.declarations ? { declarations: state.declarations } : {}),
        ci: state.ci,
      },
      policy,
    ),
    declared: [
      ...(written && range === undefined
        ? [{ code: 'node-range-unreadable' as const, declared: written }]
        : []),
      ...(range !== undefined &&
      state.node !== undefined &&
      !satisfiesNode(state.node, range)
        ? [
            {
              code: 'node-range-mismatch' as const,
              active: state.node,
              declared: written,
              range,
            },
          ]
        : []),
      ...managerIssues(state),
    ],
  };
}

export interface DeclarationWarning {
  readonly code: DeclarationIssueCode;
  readonly severity: 'warning';
  readonly message: string;
}

/**
 * What init says about the issues that don't stop it. `verify dependencies` and
 * doctor report the same ones as something to fix, because CI installs the
 * exact pnpm that package.json names. Init only needs the same major.
 */
export function declarationWarnings(
  issues: readonly DeclarationIssue[],
  /** `create-megamono` writes packageManager itself, for the pinned Node. */
  options: { readonly bootstrap?: boolean } = {},
): DeclarationWarning[] {
  const fails = 'megamono verify dependencies fails until they match.';
  return issues.flatMap(({ code, active, declared, range }) => {
    if (options.bootstrap && code.startsWith('package-manager-')) return [];
    const message = {
      'node-range-unreadable': `engines.node in package.json is "${declared}", which isn't a version range, so Node wasn't checked against it.`,
      'package-manager-version-mismatch': `Active pnpm ${active} isn't the ${declared} that package.json names. ${fails}`,
      'package-manager-range-mismatch': `Active pnpm ${active} is outside engines.pnpm ${range}. ${fails}`,
      'package-manager-unpinned': `package.json doesn't name an exact pnpm version (${declared}). megamono verify dependencies fails until it does.`,
      // These two stop init, which has its own words for them.
      'node-range-mismatch': undefined,
      'package-manager-major-mismatch': undefined,
    }[code];
    return message ? [{ code, severity: 'warning' as const, message }] : [];
  });
}

/** The version on a line of its own, after any warnings. */
export function managerVersionIn(output: string): string | undefined {
  return output
    .split(/\r?\n/)
    .flatMap(
      (line) => /^\s*v?(\d+\.\d+\.\d+[\w.+-]*)\s*$/.exec(line)?.[1] ?? [],
    )
    .at(-1);
}

function readText(path: string): string | undefined {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return undefined;
  }
}

/** The release that a Yarn settings file names, from the nearest one. */
function yarnRelease(
  root: string,
  file: string,
  setting: RegExp,
): string | undefined {
  const folders = [resolve(root)];
  while (dirname(folders[0]) !== folders[0])
    folders.unshift(dirname(folders[0]));
  for (const folder of [...folders.reverse(), homedir()]) {
    const release = setting.exec(readText(join(folder, file)) ?? '')?.[2];
    if (release) return resolve(folder, release);
  }
  return undefined;
}

export type VersionAnswer =
  | ToolOutput
  /** It works, but only running or downloading something would tell. */
  | {
      readonly status: 'unread';
      readonly message: string;
      readonly fix: DoctorFix;
    }
  /** It can't start here. */
  | { readonly status: 'broken'; readonly message: string };

/** `yarn set version` puts the version in the name of the file. */
function releaseVersion(release: string): VersionAnswer {
  const name = basename(release);
  if (!existsSync(release))
    return {
      status: 'broken',
      message: `yarn is installed, but it can't start. yarnPath runs ${name}, which isn't there`,
    };
  const output = /(\d+\.\d+\.\d+(?:-[\w.]+?)?)\.[cm]?js$/.exec(name)?.[1];
  return output
    ? { status: 'ok', output }
    : {
        status: 'unread',
        message: `yarn is installed, but its version can't be read. yarnPath runs ${name}, and that name has no version`,
        fix: {
          commands: [],
          note: "Megamono doesn't run that file. Name it after its version, such as yarn-4.12.0.cjs.",
        },
      };
}

const PNPM_WORKSPACE = 'pnpm-workspace.yaml';
/** pnpm reads them in this order. */
const PNPM_WORKSPACE_VARIABLES = [
  'PNPM_CONFIG_WORKSPACE_DIR',
  'pnpm_config_workspace_dir',
  'NPM_CONFIG_WORKSPACE_DIR',
  'npm_config_workspace_dir',
];

/** The nearest pnpm workspace going up, which is where pnpm reads settings. */
function pnpmWorkspace(root: string): string {
  const named = PNPM_WORKSPACE_VARIABLES.map((name) => process.env[name]).find(
    Boolean,
  );
  if (named) return resolve(root, named);
  const start = realpathSync(root);
  for (let folder = start; ; folder = dirname(folder)) {
    if (existsSync(join(folder, PNPM_WORKSPACE))) return folder;
    if (dirname(folder) === folder) return start;
  }
}

interface PnpmPin {
  readonly file: string;
  readonly version: string;
}

function readManifest(folder: string): Record<string, unknown> {
  try {
    return Object(JSON.parse(readText(join(folder, 'package.json')) ?? '{}'));
  } catch {
    // Then it names no version.
    return {};
  }
}

/** The pnpm versions that package.json names, and the lockfile for a range. */
function pnpmPins(folder: string): readonly PnpmPin[] {
  const { packageManager, devEngines } = readManifest(folder);
  const pins =
    typeof packageManager === 'string' && packageManager.startsWith('pnpm@')
      ? [packageManager.slice('pnpm@'.length).split('+')[0]]
      : [];
  const engines = (devEngines as { packageManager?: unknown } | undefined)
    ?.packageManager;
  for (const entry of [engines].flat() as {
    readonly name?: unknown;
    readonly version?: unknown;
    readonly onFail?: unknown;
  }[])
    // The other values of onFail complain, and don't switch.
    if (
      entry?.name === 'pnpm' &&
      typeof entry.version === 'string' &&
      [undefined, 'download'].includes(entry.onFail as undefined)
    )
      pins.push(entry.version);
  const locked =
    /^ {4}packageManagerDependencies:\r?\n(?: {6}.*\r?\n)*? {6}pnpm:\r?\n(?: {8}.*\r?\n)*? {8}version: ['"]?([^\s'"(]+)/m.exec(
      readText(join(folder, 'pnpm-lock.yaml')) ?? '',
    )?.[1];
  return [
    ...pins.map((version) => ({ file: 'package.json', version })),
    // A record that no longer fits is one that pnpm replaces.
    ...(locked &&
    pins.length > 0 &&
    pins.every((pin) => satisfies(locked, pin, { includePrerelease: true }))
      ? [{ file: 'pnpm-lock.yaml', version: locked }]
      : []),
  ];
}

/** Whether this pnpm can switch itself to the version package.json names. */
function pnpmSwitches(version: string, folders: readonly string[]): boolean {
  if (lt(version, '9.7.0')) return false;
  const [files, off] = lt(version, '11.0.0-0')
    ? [
        [PNPM_WORKSPACE, '.npmrc'],
        /^(?:managePackageManagerVersions[ \t]*:|manage-package-manager-versions[ \t]*=)[ \t]*false\b/m,
      ]
    : [[PNPM_WORKSPACE], /^pmOnFail[ \t]*:[ \t]*["']?(?:error|warn|ignore)\b/m];
  return !folders.some((folder) =>
    files.some((file) => off.test(readText(join(folder, file)) ?? '')),
  );
}

/**
 * Ask pnpm without its workspace settings, because it installs the
 * `configDependencies` there before it prints its version. `switching` lets it
 * switch to the version package.json names, which it may download.
 */
async function askPnpm(
  root: string,
  { offline, timeout }: AskOptions,
): Promise<VersionAnswer> {
  const start = realpathSync(root);
  const workspace = pnpmWorkspace(start);
  const folders = [...new Set([start, workspace])];
  const installs = folders.some((folder) =>
    [PNPM_WORKSPACE, 'package.json', 'pnpm-lock.yaml'].some((file) =>
      // pnpm 10 lets this setting turn its hooks back on.
      /configDependencies|ignorePnpmfile/.test(
        readText(join(folder, file)) ?? '',
      ),
    ),
  );
  if (!offline && !installs)
    return runTool('pnpm', ['--version'], {
      cwd: root,
      timeout,
      env: NO_PROJECT_CODE,
    });
  const [own, shared] = [readManifest(start), readManifest(workspace)];
  const named = ({ packageManager, devEngines }: typeof own) =>
    JSON.stringify([packageManager, devEngines]);
  // Corepack takes the nearest package.json that names a version, and pnpm the
  // workspace's. When those differ, neither one alone says what runs.
  const switching = !offline && [named(shared), named({})].includes(named(own));
  const settings = mkdtempSync(join(tmpdir(), 'megamono-pnpm-'));
  try {
    if (switching) {
      const { packageManager, devEngines } = shared;
      const volta = own.volta ?? shared.volta;
      writeFileSync(
        join(settings, 'package.json'),
        JSON.stringify({ private: true, packageManager, devEngines, volta }),
      );
      const asdf = folders
        .map((folder) => readText(join(folder, '.tool-versions')))
        .find(Boolean);
      if (asdf) writeFileSync(join(settings, '.tool-versions'), asdf);
    }
    const answer = await runTool('pnpm', ['--version'], {
      cwd: switching ? settings : root,
      timeout,
      env: {
        ...(offline ? OFFLINE_ENVIRONMENT : NO_PROJECT_CODE),
        ...Object.fromEntries(
          PNPM_WORKSPACE_VARIABLES.map((name) => [name, settings]),
        ),
        // Early pnpm 12 prepares its store before it answers.
        npm_config_store_dir: join(settings, 'store'),
        pnpm_config_store_dir: join(settings, 'store'),
        ...(switching
          ? {}
          : {
              npm_config_manage_package_manager_versions: 'false',
              npm_config_package_manager_strict: 'false',
              pnpm_config_pm_on_fail: 'ignore',
            }),
      },
    });
    const installed =
      !switching && answer.status === 'ok' && managerVersionIn(answer.output);
    const other =
      installed &&
      pnpmSwitches(installed, folders) &&
      folders
        .flatMap(pnpmPins)
        .find(
          ({ version }) =>
            !satisfies(installed, version, { includePrerelease: true }),
        );
    return other
      ? {
          status: 'unread',
          message: `pnpm ${installed} is installed, and ${other.file} names ${other.version}. pnpm can switch to that by itself, so Megamono can't tell which one runs here`,
          fix: {
            commands: ['pnpm --version'],
            note: 'That says which one runs here. pnpm may download it first.',
          },
        }
      : answer;
  } finally {
    rmSync(settings, { recursive: true, force: true });
  }
}

export interface AskOptions {
  readonly timeout?: number;
  /** Download nothing, and say so when only a download would tell. */
  readonly offline?: boolean;
}

/**
 * Ask a package manager for its version without running anything from the
 * repository. It answers for the workspace root, because pnpm and Corepack pick
 * theirs from package.json.
 */
export async function askVersion(
  name: string,
  root: string,
  options: AskOptions = {},
): Promise<VersionAnswer> {
  if (name === 'pnpm') return askPnpm(root, options);
  const release =
    name === 'yarn' &&
    yarnRelease(
      root,
      '.yarnrc.yml',
      /^(["']?)yarnPath\1[ \t]*:[ \t]*["']?([^"'\r\n#]+?)["']?[ \t]*(?:#.*)?\r?$/m,
    );
  if (release)
    return findTool(name) ? releaseVersion(release) : { status: 'missing' };
  const outcome = await runTool(name, ['--version'], {
    cwd: root,
    timeout: options.timeout,
    env: options.offline ? OFFLINE_ENVIRONMENT : NO_PROJECT_CODE,
  });
  // Only Yarn 1 reads this file, and it starts the release that it names.
  const classic =
    name === 'yarn' &&
    outcome.status === 'ok' &&
    managerVersionIn(outcome.output)?.startsWith('1.') &&
    yarnRelease(
      root,
      '.yarnrc',
      /^("?)yarn-path\1[ \t]+"?([^"\r\n]+?)"?[ \t]*\r?$/m,
    );
  return classic ? releaseVersion(classic) : outcome;
}

export interface ActiveVersion {
  /** Missing when it isn't installed, doesn't answer in time or can't start. */
  readonly version?: string;
  /** Why it can't be read, though it works. This is no reason to stop. */
  readonly unread?: string;
}

/** The package manager's version. Corepack or pnpm may download it first. */
export async function activePackageManager(
  name: string,
  root: string,
  timeout = 60_000,
): Promise<ActiveVersion> {
  const outcome = await askVersion(name, root, { timeout });
  if (outcome.status === 'unread') return { unread: outcome.message };
  const version =
    outcome.status === 'ok' &&
    (managerVersionIn(outcome.output) ?? outcome.output);
  return version ? { version } : {};
}
