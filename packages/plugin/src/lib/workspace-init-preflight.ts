import type { Tree } from '@nx/devkit';
import { execFile } from 'node:child_process';
import { posix } from 'node:path';
import { promisify } from 'node:util';
import semver = require('semver');
import {
  WorkspaceInitError,
  type WorkspaceInitHostReadiness,
} from './workspace-init-plan';
import {
  parseVersionNumber,
  workspaceDependencyVersion,
  type VersionNumber,
} from './workspace-compatibility';
import {
  isPackageManager,
  lockfileManagers,
  PACKAGE_MANAGERS,
  packageManagerAdapter,
  type PackageManager,
} from './package-manager';
import {
  cappedRangeFix,
  packageManagerActivation,
  packageManagerMatches,
  runtimePolicyIssue,
  type RuntimeFinding,
} from './runtime-policy';
import { RUNTIME_POLICY, treeNodeDeclarations } from './workspace-runtime';

const executeFile = promisify(execFile);

export interface WorkspaceInitHostState {
  readonly platform: NodeJS.Platform;
  readonly node: string;
  readonly npm?: string;
  readonly pnpm?: string;
  readonly yarn?: string;
  readonly bun?: string;
  readonly git: {
    readonly available: boolean;
    readonly clean: boolean;
    /** Workspace-relative paths with uncommitted or untracked changes. */
    readonly dirtyPaths?: readonly string[];
    readonly branch?: string;
    readonly defaultBranch?: string;
  };
}

/** Whether a generator tree is backed by a real repository (not Nx's in-memory test tree). */
export function isHostedWorkspaceTree(tree: {
  readonly root: string;
}): boolean {
  return tree.root !== '/virtual';
}

/** Paths named by `git status --porcelain=v1` (both sides of a rename). */
export function parsePorcelainPaths(status: string): string[] {
  const unquote = (path: string) =>
    path.startsWith('"') && path.endsWith('"')
      ? (JSON.parse(path) as string)
      : path;
  // The surveyed output is trimmed, so the first entry may have lost the
  // leading space of an unstaged-only status such as " M path".
  return status.split(/\r?\n/).flatMap((line) => {
    const path = /^(?:[ MTADRCU?!]{2}|[MTADRCU?!]) (.+)$/.exec(line)?.[1];
    return path ? path.split(' -> ').map(unquote) : [];
  });
}

/** What a package manager's own install changes at the workspace root. */
const INSTALL_FILES: ReadonlySet<string> = new Set([
  'package.json',
  'pnpm-workspace.yaml',
  ...PACKAGE_MANAGERS.flatMap(
    (manager) => packageManagerAdapter(manager).lockfiles,
  ),
]);

/**
 * The files that the CLI's own plugin install changed. It checks that the tree
 * is clean before it installs, then passes them here. Any file that isn't a
 * manifest or a lockfile still counts as uncommitted work.
 */
export function cliInstallChanges(
  value = process.env['MEGAMONO_INSTALL_CHANGES'],
): readonly string[] {
  if (!value) return [];
  try {
    const paths: unknown = JSON.parse(value);
    return Array.isArray(paths)
      ? paths.filter(
          (path): path is string =>
            typeof path === 'string' && INSTALL_FILES.has(path),
        )
      : [];
  } catch {
    return [];
  }
}

/** What to do about uncommitted changes. */
function commitFirst(changed: readonly string[]): string {
  if (changed.includes('megamono.json'))
    return ' Your Megamono setup isn\'t committed yet. Run `git add -A`, then `git commit -m "Adopt Megamono"`, then run this again.';
  return ` Commit or stash your changes${
    changed.length > 0
      ? ` (${changed.slice(0, 3).join(', ')}${changed.length > 3 ? ` and ${changed.length - 3} more` : ''})`
      : ''
  }, then run this again.`;
}

export function assertWorkspaceMutationGitPreflight(
  state: WorkspaceInitHostState,
  operation: string,
  options: {
    readonly allowDirty?: boolean;
    /** Files that may have changed, such as those from `cliInstallChanges`. */
    readonly allowedChanges?: readonly string[];
  } = {},
): void {
  const allowed = new Set(options.allowedChanges);
  const changed = (state.git.dirtyPaths ?? []).filter(
    (path) => !allowed.has(path),
  );
  const onlyAllowed =
    changed.length === 0 && (state.git.dirtyPaths?.length ?? 0) > 0;
  if (!state.git.available) {
    throw new WorkspaceInitError(
      'preflight',
      `${operation} requires a Git worktree.${
        operation === 'Initialization'
          ? ' Use create-megamono for a new repository.'
          : ''
      }`,
    );
  }
  if (!state.git.clean && !options.allowDirty && !onlyAllowed) {
    throw new WorkspaceInitError(
      'preflight',
      `${operation} requires a clean working tree.${commitFirst(changed)}`,
    );
  }
  if (!state.git.branch) {
    throw new WorkspaceInitError(
      'preflight',
      `${operation} requires a named branch, not detached HEAD.`,
    );
  }
  if (!state.git.defaultBranch) {
    throw new WorkspaceInitError(
      'preflight',
      'The default branch could not be resolved from origin/HEAD, the origin remote, or init.defaultBranch. Fetch the remote HEAD, or explicitly configure `git config --local init.defaultBranch <integration-branch>` before retrying.',
    );
  }
  if (state.git.branch === state.git.defaultBranch) {
    throw new WorkspaceInitError(
      'preflight',
      `${operation} must not run on the default branch ${state.git.defaultBranch}. Create a branch with \`git switch -c megamono-changes\`, then run this again.`,
    );
  }
}

async function commandOutput(
  workspaceRoot: string,
  command: string,
  args: readonly string[],
): Promise<string | undefined> {
  try {
    const result = await executeFile(command, [...args], {
      cwd: workspaceRoot,
      encoding: 'utf8',
      // Corepack shims can attempt network access even for --version. A
      // read-only survey must remain bounded when an optional tool is absent.
      timeout: 5_000,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    });
    return result.stdout.trim();
  } catch {
    return undefined;
  }
}

type GitOutput = (args: readonly string[]) => Promise<string | undefined>;

/** Resolve repository intent without assuming a branch name or writing Git refs. */
export async function resolveWorkspaceDefaultBranch(
  workspaceRoot: string,
  output: GitOutput = (args) => commandOutput(workspaceRoot, 'git', args),
): Promise<string | undefined> {
  const validBranch = async (name: string | undefined) =>
    name &&
    (await output(['check-ref-format', `refs/heads/${name}`])) !== undefined
      ? name
      : undefined;
  const tracked = await output([
    'symbolic-ref',
    '--quiet',
    '--short',
    'refs/remotes/origin/HEAD',
  ]);
  const localDefault = tracked?.startsWith('origin/')
    ? await validBranch(tracked.slice('origin/'.length))
    : undefined;
  if (localDefault) return localDefault;
  // An advertised remote HEAD is authoritative over a machine's init default.
  if (await output(['remote', 'get-url', 'origin'])) {
    const advertised = await output([
      'ls-remote',
      '--symref',
      'origin',
      'HEAD',
    ]);
    const remoteDefault = await validBranch(
      /^ref: refs\/heads\/([^\t\r\n]+)\tHEAD$/m.exec(advertised ?? '')?.[1],
    );
    if (remoteDefault) return remoteDefault;
  }
  // Empty remotes cannot advertise HEAD; respect an explicit Git init policy.
  return validBranch(await output(['config', '--get', 'init.defaultBranch']));
}

export async function collectWorkspaceInitHostState(
  workspaceRoot: string,
): Promise<WorkspaceInitHostState> {
  const inside = await commandOutput(workspaceRoot, 'git', [
    'rev-parse',
    '--is-inside-work-tree',
  ]);
  const npm = await commandOutput(workspaceRoot, 'npm', ['--version']);
  const pnpm = await commandOutput(workspaceRoot, 'pnpm', ['--version']);
  const yarn = await commandOutput(workspaceRoot, 'yarn', ['--version']);
  const bun = await commandOutput(workspaceRoot, 'bun', ['--version']);
  if (inside !== 'true') {
    return {
      platform: process.platform,
      node: process.version,
      ...(npm ? { npm } : {}),
      ...(pnpm ? { pnpm } : {}),
      ...(yarn ? { yarn } : {}),
      ...(bun ? { bun } : {}),
      git: { available: false, clean: false },
    };
  }
  const status = await commandOutput(workspaceRoot, 'git', [
    'status',
    '--porcelain=v1',
    '--untracked-files=all',
  ]);
  // Git names files from its own root, which may be above the workspace.
  const prefix =
    (await commandOutput(workspaceRoot, 'git', [
      'rev-parse',
      '--show-prefix',
    ])) ?? '';
  const branch = await commandOutput(workspaceRoot, 'git', [
    'symbolic-ref',
    '--quiet',
    '--short',
    'HEAD',
  ]);
  const defaultBranch = await resolveWorkspaceDefaultBranch(workspaceRoot);
  return {
    platform: process.platform,
    node: process.version,
    ...(npm ? { npm } : {}),
    ...(pnpm ? { pnpm } : {}),
    ...(yarn ? { yarn } : {}),
    ...(bun ? { bun } : {}),
    git: {
      available: true,
      clean: status === '',
      dirtyPaths: status
        ? parsePorcelainPaths(status).map((path) =>
            posix.relative(prefix, path),
          )
        : [],
      ...(branch ? { branch } : {}),
      ...(defaultBranch ? { defaultBranch } : {}),
    },
  };
}

function assertValidPackageLock(tree: Tree): void {
  const lockSource = tree.read('package-lock.json', 'utf8');
  if (!lockSource) return;
  try {
    JSON.parse(lockSource);
  } catch {
    throw new WorkspaceInitError(
      'preflight',
      'package-lock.json is not valid JSON.',
    );
  }
}

function compareVersion(left: VersionNumber, right: VersionNumber): number {
  return (
    left.major - right.major ||
    left.minor - right.minor ||
    left.patch - right.patch
  );
}

function requireVersionRange(
  label: string,
  version: string | undefined,
  minimum: VersionNumber,
  maximumExclusive: VersionNumber,
): void {
  const parsed = parseVersionNumber(version);
  if (
    !parsed ||
    compareVersion(parsed, minimum) < 0 ||
    compareVersion(parsed, maximumExclusive) >= 0
  ) {
    throw new WorkspaceInitError(
      'preflight',
      `${label} ${version ?? 'unknown'} is unsupported for adoption; expected >=${minimum.major}.${minimum.minor}.${minimum.patch} <${maximumExclusive.major}.${maximumExclusive.minor}.${maximumExclusive.patch}.`,
    );
  }
}

/** A prerelease counts as its release, or matches a range that names it. */
function satisfiesNode(active: string, range: string): boolean {
  const release = semver.coerce(active);
  return (
    !release ||
    semver.satisfies(release, range) ||
    semver.satisfies(active, range)
  );
}

/** The running Node and package manager. `megamono:check` covers the pins. */
function hostRuntimeFindings(
  state: WorkspaceInitHostState,
  packageManager: PackageManager | null,
  ci: boolean | undefined,
): RuntimeFinding[] {
  return runtimePolicyIssue(
    {
      node: state.node,
      ...(packageManager
        ? {
            packageManager: {
              name: packageManager,
              version: state[packageManager],
            },
          }
        : {}),
      ci,
    },
    RUNTIME_POLICY,
  );
}

/**
 * The repository's own `engines.node`. An upper bound an earlier Megamono wrote
 * isn't the owner's choice, so it doesn't stop a newer Node.
 */
function declaredNodeRange(value: unknown): string | undefined {
  if (typeof value !== 'string' || !semver.validRange(value)) return undefined;
  const capped = cappedRangeFix(value);
  return capped?.writtenByMegamono ? capped.to : value;
}

function nodeActivationGuidance(tree: Tree, declaredNode: string): string {
  if (tree.exists('.nvmrc')) return 'Run `nvm use` from the workspace root.';
  if (tree.exists('.node-version'))
    return 'Activate the Node version recorded in `.node-version`.';
  const minimum = semver.minVersion(declaredNode);
  const release = minimum
    ? `${minimum.major}${minimum.minor === 0 && minimum.patch === 0 ? '' : `.${minimum.minor}.${minimum.patch}`}`
    : declaredNode;
  return `Activate a Node version satisfying \`${declaredNode}\` (for example, run \`nvm install ${release} && nvm use ${release}\`).`;
}

export function assessWorkspaceInitHostReadiness(
  tree: Tree,
  state: WorkspaceInitHostState,
  options: {
    readonly packageManager?: PackageManager;
    readonly ci?: boolean;
    readonly bootstrap?: boolean;
  } = {},
): WorkspaceInitHostReadiness {
  const manifest = (() => {
    try {
      return JSON.parse(tree.read('package.json', 'utf8') ?? '{}') as {
        packageManager?: unknown;
        engines?: Record<string, unknown>;
      };
    } catch {
      return {};
    }
  })();
  const declaration =
    typeof manifest.packageManager === 'string'
      ? manifest.packageManager
      : undefined;
  const declaredName = declaration?.split('@')[0];
  const detected = lockfileManagers((path) => tree.exists(path));
  const selectedPackageManager =
    options.packageManager ??
    detected[0] ??
    (declaredName && isPackageManager(declaredName) ? declaredName : null);
  const runtime = hostRuntimeFindings(
    state,
    selectedPackageManager,
    options.ci,
  );
  const nodeIssue = runtime.find(
    ({ code, severity }) => code.startsWith('node-') && severity === 'error',
  );
  const managerIssue = runtime.find(
    ({ code, severity }) =>
      code.startsWith('package-manager-') && severity === 'error',
  );
  const issues: string[] = [];
  const activation: string[] = [];
  if (detected.length > 1) {
    issues.push(
      `Conflicting root package-manager lockfiles are present: ${detected.join(', ')}.`,
    );
  }
  if (declaredName && !isPackageManager(declaredName)) {
    issues.push(
      `The repository declares unsupported package manager ${declaration}.`,
    );
  }
  if (
    declaredName &&
    isPackageManager(declaredName) &&
    detected.length === 1 &&
    detected[0] !== declaredName
  ) {
    issues.push(
      `The repository declares ${declaration}, but its root lockfile belongs to ${detected[0]}.`,
    );
  }
  if (nodeIssue) {
    issues.push(nodeIssue.message);
    const pinned = runtimePolicyIssue(
      { declarations: treeNodeDeclarations(tree), ci: options.ci },
      RUNTIME_POLICY,
    ).some(({ code }) => code === 'node-pin-insecure');
    if (!pinned && tree.exists('.nvmrc'))
      activation.push('Run `nvm use` from the workspace root.');
    else if (!pinned && tree.exists('.node-version'))
      activation.push('Activate the Node version recorded in `.node-version`.');
    else
      activation.push(
        `Switch to Node ${nodeIssue.safeVersion ?? RUNTIME_POLICY.node.recommended}. To record it in the repository, rerun init with \`--toolchainPin\` and \`--toolchainNode\`.`,
      );
  }
  const declaredNode = declaredNodeRange(manifest.engines?.node);
  if (declaredNode && !satisfiesNode(state.node, declaredNode)) {
    issues.push(
      `Active Node ${state.node} does not satisfy the repository declaration ${declaredNode}.`,
    );
    const guidance = nodeActivationGuidance(tree, declaredNode);
    if (!activation.includes(guidance)) activation.push(guidance);
  }
  if (!selectedPackageManager) {
    issues.push(
      'The root package manager is unresolved; add one supported root lockfile or a packageManager declaration.',
    );
  } else {
    const activeVersion = state[selectedPackageManager];
    if (managerIssue) issues.push(managerIssue.message);
    const declaredVersion =
      declaredName === selectedPackageManager
        ? declaration?.slice(declaredName.length + 1)
        : undefined;
    // create-megamono writes the declaration itself, for the pinned Node.
    const managerDeclarationIssue =
      !options.bootstrap &&
      activeVersion &&
      declaredVersion &&
      !packageManagerMatches(activeVersion, declaredVersion);
    if (managerDeclarationIssue) {
      issues.push(
        `Active ${selectedPackageManager} ${activeVersion} does not satisfy the repository declaration ${declaration}.`,
      );
    }
    if (managerIssue || managerDeclarationIssue) {
      if (declaration && ['pnpm', 'yarn'].includes(selectedPackageManager)) {
        activation.push(
          `If Corepack is unavailable (including stock Node 26), install it with \`npm install --global corepack\`. Run \`corepack enable\`, then \`corepack prepare ${declaration} --activate\`.`,
        );
      } else if (declaredVersion) {
        activation.push(
          `Run \`${packageManagerActivation(selectedPackageManager, declaredVersion)}\`.`,
        );
      } else {
        activation.push(
          `Activate a ${selectedPackageManager} version compatible with the repository before rerunning init.`,
        );
      }
    }
  }
  return {
    platform: state.platform,
    active: {
      node: state.node,
      ...(state.npm ? { npm: state.npm } : {}),
      ...(state.pnpm ? { pnpm: state.pnpm } : {}),
      ...(state.yarn ? { yarn: state.yarn } : {}),
      ...(state.bun ? { bun: state.bun } : {}),
    },
    selectedPackageManager,
    ready: issues.length === 0,
    issues,
    notes: runtime
      .filter(({ severity }) => severity !== 'error')
      .map(({ message }) => message),
    activation,
  };
}

export function assertWorkspaceInitPreflight(
  tree: Tree,
  state: WorkspaceInitHostState,
  options: {
    readonly bootstrap?: boolean;
    readonly packageManager?: PackageManager;
    readonly ci?: boolean;
  } = {},
): readonly RuntimeFinding[] {
  const manifestSource = tree.read('package.json', 'utf8');
  if (!manifestSource) {
    throw new WorkspaceInitError('preflight', 'package.json is missing.');
  }
  let declaredPackageManager: string | undefined;
  try {
    const manifest = JSON.parse(manifestSource) as {
      packageManager?: unknown;
      engines?: Record<string, unknown>;
    };
    declaredPackageManager =
      typeof manifest.packageManager === 'string'
        ? manifest.packageManager
        : undefined;
    const declaredNode = declaredNodeRange(manifest.engines?.node);
    if (declaredNode && !satisfiesNode(state.node, declaredNode)) {
      throw new WorkspaceInitError(
        'preflight',
        `Active Node ${state.node} does not satisfy the repository declaration ${declaredNode}.`,
      );
    }
  } catch (error) {
    if (error instanceof WorkspaceInitError) throw error;
    throw new WorkspaceInitError(
      'preflight',
      'package.json is not valid JSON.',
    );
  }
  if (!tree.exists('nx.json')) {
    throw new WorkspaceInitError(
      'preflight',
      'nx.json is missing; run nx init before workspace-init.',
    );
  }
  assertValidPackageLock(tree);
  const detectedManagers = lockfileManagers((path) => tree.exists(path));
  const declaredName = declaredPackageManager?.split('@')[0];
  if (declaredName && !isPackageManager(declaredName)) {
    throw new WorkspaceInitError(
      'preflight',
      `package.json declares unsupported package manager ${declaredPackageManager}. Survey remains available, but mutation requires an npm, pnpm, Yarn, or Bun workspace.`,
    );
  }
  if (detectedManagers.length > 1) {
    throw new WorkspaceInitError(
      'preflight',
      `Conflicting root package-manager lockfiles are not supported: ${detectedManagers.join(', ')}. Nested project lockfiles do not participate in root detection.`,
    );
  }
  const lockedManager = detectedManagers[0];
  const packageManager =
    lockedManager ??
    (declaredName && isPackageManager(declaredName) ? declaredName : undefined);
  if (!packageManager) {
    throw new WorkspaceInitError(
      'preflight',
      'Mutation requires a declared packageManager or one root lockfile: package-lock.json, pnpm-lock.yaml, yarn.lock, bun.lock, or bun.lockb. Survey remains available without either.',
    );
  }
  if (declaredName && lockedManager && declaredName !== lockedManager) {
    throw new WorkspaceInitError(
      'preflight',
      `package.json declares ${declaredPackageManager}, but the root lockfile belongs to ${lockedManager}.`,
    );
  }
  if (options.packageManager && options.packageManager !== packageManager) {
    throw new WorkspaceInitError(
      'preflight',
      `Requested ${options.packageManager}, but the workspace owns ${packageManager}. Package-manager migration is a separate explicit operation.`,
    );
  }
  const runtime = hostRuntimeFindings(state, packageManager, options.ci);
  const runtimeError = runtime.find(({ severity }) => severity === 'error');
  if (runtimeError)
    throw new WorkspaceInitError('preflight', runtimeError.message);
  const declaredVersion =
    declaredName === packageManager
      ? declaredPackageManager?.slice(declaredName.length + 1)
      : undefined;
  const activePackageManagerVersion = state[packageManager];
  if (
    // create-megamono writes the declaration itself, for the pinned Node.
    !options.bootstrap &&
    declaredVersion &&
    activePackageManagerVersion &&
    !packageManagerMatches(activePackageManagerVersion, declaredVersion)
  ) {
    throw new WorkspaceInitError(
      'preflight',
      `Active ${packageManager} ${activePackageManagerVersion} does not satisfy the repository declaration ${declaredPackageManager}.`,
    );
  }
  requireVersionRange(
    'Nx',
    workspaceDependencyVersion(tree, 'nx'),
    { major: 17, minor: 0, patch: 0 },
    { major: 25, minor: 0, patch: 0 },
  );
  requireVersionRange(
    'TypeScript',
    workspaceDependencyVersion(tree, 'typescript'),
    { major: 5, minor: 2, patch: 0 },
    { major: 7, minor: 0, patch: 0 },
  );

  if (!options.bootstrap)
    assertWorkspaceMutationGitPreflight(state, 'Initialization');
  return runtime;
}
