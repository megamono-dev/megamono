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
  rmSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { coerce, satisfies, valid, validRange } from 'semver';
import type { ToolOutput } from './doctor-types.js';
import {
  findTool,
  NO_PROJECT_CODE,
  runTool,
  type RunToolOptions,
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
  /** Only running the repository's own code would tell. */
  | { readonly status: 'unread'; readonly reason: string };

/** `yarn set version` puts the version in the name of the file. */
function releaseVersion(release: string): VersionAnswer {
  const name = basename(release);
  const output = /(\d+\.\d+\.\d+(?:-[\w.]+?)?)\.[cm]?js$/.exec(name)?.[1];
  if (!existsSync(release))
    return {
      status: 'unread',
      reason: `yarnPath runs ${name}, which isn't there`,
    };
  return output
    ? { status: 'ok', output }
    : {
        status: 'unread',
        reason: `yarnPath runs ${name}, and that name has no version`,
      };
}

/**
 * pnpm installs `configDependencies` before it prints its version. So ask it in
 * an empty folder, with only what chooses the version.
 */
function pnpmFolder(root: string): string | undefined {
  const declared = [
    'pnpm-workspace.yaml',
    'package.json',
    'pnpm-lock.yaml',
  ].some((file) => readText(join(root, file))?.includes('configDependencies'));
  if (!declared) return undefined;
  let manifest: Record<string, unknown> = {};
  try {
    manifest = Object(JSON.parse(readText(join(root, 'package.json')) ?? '{}'));
  } catch {
    // Then nothing in it chooses a version.
  }
  const { packageManager, devEngines, volta } = manifest;
  const folder = mkdtempSync(join(tmpdir(), 'megamono-pnpm-'));
  writeFileSync(
    join(folder, 'package.json'),
    JSON.stringify({ private: true, packageManager, devEngines, volta }),
  );
  const asdf = readText(join(root, '.tool-versions'));
  if (asdf) writeFileSync(join(folder, '.tool-versions'), asdf);
  return folder;
}

/**
 * Ask a package manager for its version without running anything from the
 * repository. It answers for the workspace root, because pnpm and Corepack pick
 * theirs from package.json.
 */
export async function askVersion(
  name: string,
  root: string,
  options: Omit<RunToolOptions, 'cwd'> = {},
): Promise<VersionAnswer> {
  const release =
    name === 'yarn' &&
    yarnRelease(
      root,
      '.yarnrc.yml',
      /^(["']?)yarnPath\1[ \t]*:[ \t]*["']?([^"'\r\n#]+?)["']?[ \t]*(?:#.*)?\r?$/m,
    );
  if (release)
    return findTool(name) ? releaseVersion(release) : { status: 'missing' };
  const folder = name === 'pnpm' ? pnpmFolder(root) : undefined;
  try {
    const outcome = await runTool(name, ['--version'], {
      ...options,
      cwd: folder ?? root,
      env: { ...options.env, ...NO_PROJECT_CODE },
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
  } finally {
    if (folder) rmSync(folder, { recursive: true, force: true });
  }
}

/**
 * The version of a package manager. Corepack may download it first. Undefined
 * when it isn't installed, doesn't answer in time or can't be read.
 */
export async function activePackageManager(
  name: string,
  root: string,
  timeout = 60_000,
): Promise<string | undefined> {
  const outcome = await askVersion(name, root, { timeout });
  return outcome.status === 'ok'
    ? (managerVersionIn(outcome.output) ?? (outcome.output || undefined))
    : undefined;
}
