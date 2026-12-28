import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { MegamonoConfig } from './config';
import type {
  DoctorContext,
  DoctorFinding,
  DoctorProject,
  DoctorResult,
} from './doctor-types.js';
import { versionIn } from './doctor-types.js';
import { formatBytes, listWorktrees, readGit } from './git-worktrees.js';
import { cacheStatus } from './nx-cache/commands';
import {
  installedNxVersion,
  readNxSettings,
  type CacheFinding,
} from './nx-cache/location';
import type { CacheReport } from './nx-cache/report';
import { withoutHome } from './run-tool.js';
import {
  outdatedNxReason,
  runtimePolicyIssue,
  type RuntimePolicy,
} from './runtime-policy.js';
import { baseBranch, DAY } from './worktree-state.js';

/** pnpm got `virtualStoreType` in this version. */
export const GLOBAL_STORE_SINCE = '11.23.0';

export interface CacheCheckOptions {
  readonly root: string;
  readonly context: DoctorContext;
  readonly config: MegamonoConfig;
  readonly manager: string;
  readonly projects: readonly DoctorProject[];
  readonly policy: RuntimePolicy;
  /** The command that upgrades Nx with this package manager. */
  upgradeNx(version: string): string;
  /** The environment before doctor's own changes to it. */
  readonly env?: NodeJS.ProcessEnv;
  readonly now?: number;
}

const base = { category: 'cache', neededBy: [] } as const;

function sizeText({ size }: CacheReport): string {
  if (!size) return '';
  const limit = size.maxCacheSize;
  return ` (${formatBytes(size.bytes)}${limit && limit !== '0' ? ` of ${limit}` : ''})`;
}

/** Where the cache is, and each reason that other checkouts don't use it. */
function locationFindings({
  root,
  env,
}: Pick<CacheCheckOptions, 'root' | 'env'>): DoctorResult[] {
  let report: CacheReport;
  try {
    report = cacheStatus({ root, ...(env ? { env } : {}) });
  } catch {
    // The cause can quote a file, so it isn't printed.
    return [
      {
        ...base,
        id: 'nx-cache',
        status: 'warning',
        unchecked: true,
        message: "Nx's cache couldn't be checked",
        fix: {
          commands: ['megamono cache status'],
          note: 'Run it to see why.',
        },
      },
    ];
  }
  const { location, findings, check } = report;
  // Without Nx there's no cache. Another result says what to install.
  if (!location) return [];
  const place = `${withoutHome(location.cache)}${sizeText(report)}`;
  const blocking = findings.find(({ blocks }) => blocks);
  const seen = new Map<string, number>();
  const result = (finding: CacheFinding): DoctorResult => {
    const id = finding.source ? `${finding.id}:${finding.source}` : finding.id;
    const count = (seen.get(id) ?? 0) + 1;
    seen.set(id, count);
    return {
      ...base,
      id: count > 1 ? `${id}:${count}` : id,
      status: 'warning',
      message: `${finding.message}${finding === blocking ? `. That one is in ${place}` : ''}`,
      fix: finding.fix,
    };
  };
  const missing =
    check?.missing.filter(({ runsAgain }) => !runsAgain).length ?? 0;
  return [
    ...(location.shared
      ? [
          {
            ...base,
            id: 'nx-cache',
            status: 'ok' as const,
            message: `Every checkout shares Nx's cache in ${place}`,
          },
        ]
      : []),
    ...findings.map(result),
    // From 23.3 on, Nx sees this by itself, and runs the task again.
    ...(missing > 0
      ? [
          {
            ...base,
            id: 'nx-cache-files',
            status: 'warning' as const,
            message: `${missing} ${missing === 1 ? 'result' : 'results'} in Nx's cache ${missing === 1 ? 'has' : 'have'} no files any more, and an Nx before 23.3 can report ${missing === 1 ? 'that task' : 'those tasks'} as passed without running ${missing === 1 ? 'it' : 'them'}`,
            fix: {
              commands: ['megamono cache verify'],
              note: 'It lists them. Use --skip-nx-cache to run one again.',
            },
          },
        ]
      : []),
  ];
}

function nxVersionFindings({
  root,
  policy,
  upgradeNx,
}: Pick<CacheCheckOptions, 'root' | 'policy' | 'upgradeNx'>): DoctorResult[] {
  const nx = installedNxVersion(root);
  const needed = policy.nx;
  return nx === undefined || needed === undefined
    ? []
    : runtimePolicyIssue({ nx }, policy).map(() => ({
        ...base,
        id: 'nx',
        status: 'warning',
        message: `Nx ${nx} < ${needed.minimum}. ${outdatedNxReason(nx, needed)}`,
        found: nx,
        needed: needed.minimum,
        fix: { commands: [upgradeNx(needed.upgradeTo)] },
      }));
}

/** An old local base makes `nx affected` run what others already merged. */
function baseBranchFindings({
  root,
  now = Date.now(),
}: Pick<CacheCheckOptions, 'root' | 'now'>): DoctorResult[] {
  const branch = baseBranch(root);
  const { defaultBase } = readNxSettings(root).merged as {
    defaultBase?: unknown;
  };
  if (
    !branch?.remote ||
    // Then Nx compares with the remote's copy, and not with the local one.
    (typeof defaultBase === 'string' &&
      defaultBase.startsWith(`${branch.remote}/`))
  )
    return [];
  const { name, remote } = branch;
  const behind = (
    readGit(root, [
      'log',
      '--format=%ct',
      '--max-count=1000',
      `refs/heads/${name}..refs/remotes/${remote}/${name}`,
    ]) ?? ''
  )
    .split('\n')
    .filter(Boolean)
    .map(Number);
  if (behind.length === 0 || now - Math.min(...behind) * 1000 <= DAY) return [];
  const checkout = listWorktrees(root)?.find((other) => other.branch === name);
  return [
    {
      ...base,
      id: 'base-branch',
      status: 'warning',
      message: `The local ${name} is ${behind.length}${behind.length === 1000 ? ' or more' : ''} ${behind.length === 1 ? 'commit' : 'commits'} behind ${remote}/${name}, so nx affected can run more than your changes need`,
      fix: {
        commands: [
          checkout
            ? /^[\w@./+-]+$/.test(checkout.path)
              ? `git -C ${checkout.path} pull --ff-only`
              : 'git pull --ff-only'
            : `git fetch ${remote} ${name}:${name}`,
        ],
        ...(checkout
          ? { note: `${name} is checked out in ${withoutHome(checkout.path)}.` }
          : {}),
      },
    },
  ];
}

/** Whether pnpm can do what `worktrees.packages` asks for, and does. */
async function globalStoreFindings({
  context,
  config,
  manager,
}: CacheCheckOptions): Promise<DoctorResult[]> {
  if (config.worktrees?.packages !== 'global-store') return [];
  const result = { ...base, id: 'global-store' };
  if (manager !== 'pnpm')
    return [
      {
        ...result,
        status: 'warning',
        message: `worktrees.packages is global-store in megamono.json, which only pnpm has, and this repository uses ${manager}`,
        fix: {
          commands: [],
          note: 'Take it out of megamono.json, or set it to per-worktree.',
        },
      },
    ];
  const outcome = await context.run('pnpm', ['--version']);
  const version =
    outcome.status === 'ok'
      ? versionIn(outcome.output, /^(\d+\.\d+\.\d+)/m)
      : undefined;
  // Doctor's own check of the package manager says what's wrong with it.
  if (!version) return [];
  if (context.compareVersions(version, GLOBAL_STORE_SINCE) < 0)
    return [
      {
        ...result,
        status: 'warning',
        message: `pnpm ${version} < ${GLOBAL_STORE_SINCE}, so each worktree has its own packages`,
        found: version,
        needed: GLOBAL_STORE_SINCE,
        fix: { commands: ['pnpm self-update'] },
      },
    ];
  return /^virtualStoreType:[ \t]*["']?global["']?[ \t]*(?:#.*)?$/m.test(
    context.read('pnpm-workspace.yaml') ?? '',
  )
    ? [
        {
          ...result,
          status: 'ok',
          message: `pnpm ${version} shares one tree of packages between worktrees`,
          found: version,
        },
      ]
    : [
        {
          ...result,
          status: 'warning',
          message:
            "worktrees.packages is global-store, but pnpm-workspace.yaml doesn't have virtualStoreType: global",
          fix: { commands: ['megamono tidy'] },
        },
      ];
}

function sccacheSuggestion({
  root,
  config,
  projects,
}: CacheCheckOptions): DoctorFinding[] {
  if (config.worktrees?.rust !== undefined) return [];
  const crates = projects.filter(({ tags }) => tags.includes('platform:rust'));
  if (crates.length === 0) return [];
  const added = (listWorktrees(root) ?? []).filter(
    ({ main, prunable }) => !main && prunable === undefined,
  );
  return added.length < 2
    ? []
    : [
        {
          id: 'sccache-suggested',
          message: `Each of your ${added.length + 1} checkouts compiles every crate itself. To share them, install sccache and set worktrees.rust to sccache in megamono.json`,
          neededBy: [],
        },
      ];
}

/** Doctor's "Worktrees and cache" section. Nothing in it makes doctor fail. */
export async function worktreeAndCacheFindings(
  options: CacheCheckOptions,
): Promise<readonly DoctorFinding[]> {
  if (!existsSync(join(options.root, 'nx.json'))) return [];
  return [
    ...locationFindings(options),
    ...nxVersionFindings(options),
    ...baseBranchFindings(options),
    ...(await globalStoreFindings(options)),
    ...sccacheSuggestion(options),
  ];
}
