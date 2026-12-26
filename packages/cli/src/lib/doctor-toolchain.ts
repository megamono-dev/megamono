/*
 * Doctor's Node and package-manager results, from the checks that the init
 * preflight and `verify dependencies` also use. The CLI ships a copy. Edit it
 * only in packages/plugin/src/lib/doctor-toolchain.ts, then run
 * `node tools/sync-shared-files.mjs`.
 */
import { intersects, parse, validRange } from 'semver';
import type {
  DoctorContext,
  DoctorFinding,
  DoctorFix,
  DoctorResult,
} from './doctor-types.js';
import {
  minimumNodeRange,
  packageManagerActivation,
  pinAccepts,
  readNodeDeclarations,
  supportedNodeVersions,
  type NodeDeclarations,
  type NodePin,
  type RuntimePolicy,
} from './runtime-policy.js';
import {
  askVersion,
  checkToolchain,
  declaredNodeRange,
  managerVersionIn,
  selectPackageManager,
  type DeclarationIssue,
  type DeclarationIssueCode,
  type PackageManagerProblem,
  type PackageManagerSelection,
  type ToolchainManifest,
} from './toolchain-checks.js';
import { withoutHome } from './run-tool.js';

const LOCKFILES = {
  npm: ['package-lock.json', 'npm-shrinkwrap.json'],
  pnpm: ['pnpm-lock.yaml'],
  yarn: ['yarn.lock'],
  bun: ['bun.lock', 'bun.lockb'],
} as const;
type Manager = keyof typeof LOCKFILES;

export interface ToolchainOptions {
  readonly root: string;
  /** How long a package manager may take to answer. */
  readonly timeout?: number;
  readonly context: Pick<DoctorContext, 'read' | 'which'>;
  readonly exists: (path: string) => boolean;
  readonly policy: RuntimePolicy;
  /** The running Node. */
  readonly node: string;
  /** The program it runs from, which says what manages its versions. */
  readonly nodePath: string;
  readonly platform?: NodeJS.Platform;
}

function readManifest(
  read: DoctorContext['read'],
): (ToolchainManifest & { readonly volta?: unknown }) | undefined {
  try {
    const value: unknown = JSON.parse(read('package.json') ?? '{}');
    return typeof value === 'object' && value !== null ? value : undefined;
  } catch {
    return undefined;
  }
}

/** Which package manager the repository uses, from the same place as init. */
export function repositoryPackageManager({
  context,
  exists,
}: Pick<ToolchainOptions, 'context' | 'exists'>): PackageManagerSelection {
  return selectPackageManager(
    readManifest(context.read) ?? {},
    (Object.keys(LOCKFILES) as Manager[]).filter((name) =>
      LOCKFILES[name].some(exists),
    ),
  );
}

/** Whether `engines.node` allows some version that a pin can mean. */
function pinFits(
  { value }: NodePin,
  range: string | undefined,
  supported: readonly string[],
  policy: RuntimePolicy,
): boolean {
  if (!range) return true;
  const pinned = validRange(value.trim().replace(/^[=v]+/, ''));
  return pinned
    ? intersects(pinned, range)
    : supported.some((version) => pinAccepts(value, version, policy));
}

interface NodeTarget {
  readonly version: string;
  /** The file that pins it. */
  readonly pin?: string;
  /** One exact version, for managers that don't read the pin's kind of value. */
  readonly exact: string;
}

/** The version to switch to: the repository's pin, or else one it allows. */
function nodeTarget(
  { pins }: NodeDeclarations,
  supported: readonly string[],
  fits: (pin: NodePin) => boolean,
): NodeTarget | undefined {
  const pin = pins.find(
    (entry) => /^[\w./*-]+$/.test(entry.value.trim()) && fits(entry),
  );
  const version = pin?.value.trim().replace(/^v/, '') ?? supported[0];
  const exact = parse(version)?.version ?? supported[0] ?? version;
  return version
    ? { version, exact, ...(pin ? { pin: pin.path } : {}) }
    : undefined;
}

/** Each version manager's own command, from its documentation. */
function switchNode(
  { version, pin, exact }: NodeTarget,
  { nodePath, context, platform = process.platform }: ToolchainOptions,
): DoctorFix {
  const nvmrc = pin === '.nvmrc';
  const byManager: Readonly<Record<string, DoctorFix>> = {
    // nvm for Windows is another program, and doesn't read .nvmrc.
    nvm:
      platform === 'win32'
        ? { commands: [`nvm install ${exact}`, `nvm use ${exact}`] }
        : { commands: [nvmrc ? 'nvm install' : `nvm install ${version}`] },
    fnm: {
      commands: [
        nvmrc || pin === '.node-version'
          ? 'fnm use --install-if-missing'
          : `fnm use --install-if-missing ${version}`,
      ],
    },
    volta: { commands: [`volta install node@${version}`] },
    mise: {
      commands: [
        pin === 'mise.toml' || pin === '.tool-versions'
          ? 'mise install'
          : `mise use --global node@${version}`,
      ],
    },
    asdf: {
      commands:
        pin === '.tool-versions'
          ? ['asdf install nodejs']
          : [
              `asdf install nodejs ${version}`,
              `asdf set --home nodejs ${version}`,
            ],
    },
  };
  const path = nodePath.replaceAll('\\', '/');
  const active = [
    ['nvm', /\/\.?nvm(?:4w)?\//],
    ['fnm', /\/\.?fnm(?:_multishells)?\//],
    ['volta', /\/\.?volta\//i],
    ['mise', /\/mise\//],
    ['asdf', /\/\.?asdf\//],
  ] as const;
  const manager =
    active.find(([, pattern]) => pattern.test(path))?.[0] ??
    // Node came from somewhere else, but one of these can still switch it.
    (process.env.NVM_DIR || process.env.NVM_HOME
      ? 'nvm'
      : ['fnm', 'volta', 'mise'].find((name) => context.which(name)));
  return manager
    ? byManager[manager]
    : {
        commands: [],
        note: `Install Node ${version} from https://nodejs.org/en/download`,
      };
}

function nodeResults(options: ToolchainOptions): DoctorFinding[] {
  const { context, policy, node } = options;
  const declarations = readNodeDeclarations(context.read);
  const manifest = readManifest(context.read);
  const { policy: issues, declared } = checkToolchain(
    { node, manifest, declarations },
    policy,
  );
  const version = parse(node)?.version ?? node;
  const engines = (manifest?.engines ?? {}) as { node?: unknown };
  const insecure = new Set(
    issues.flatMap(({ code, path }) =>
      code === 'node-pin-insecure' && path ? [path] : [],
    ),
  );
  const range = declaredNodeRange(engines.node);
  const base = {
    id: 'node',
    category: 'node' as const,
    found: version,
    neededBy: [],
  };
  const running = issues.find(({ code }) =>
    [
      'node-unknown',
      'node-denied',
      'node-end-of-life',
      'node-vulnerable',
    ].includes(code),
  );
  const mismatch = declared.find(({ code }) => code === 'node-range-mismatch');
  // A pin nobody can read, or one that isn't safe, has its own warning below.
  const pin = declarations.pins.find(({ path }) => !insecure.has(path));
  const offPin =
    pin && pinAccepts(pin.value, version, policy) === false ? pin : undefined;
  const supported = supportedNodeVersions(range, policy, running?.safeVersion);
  const fits = (entry: NodePin) => pinFits(entry, range, supported, policy);
  const target = nodeTarget(
    {
      ...declarations,
      pins: declarations.pins.filter(({ path }) => !insecure.has(path)),
    },
    supported,
    fits,
  );
  const fix: DoctorFix =
    offPin && !fits(offPin)
      ? {
          commands: [],
          note: `engines.node in package.json asks for ${range}. Change one of them.`,
        }
      : target
        ? switchNode(target, options)
        : {
            commands: [],
            note: `engines.node in package.json (${range}) has no supported version. Change it, for example to ${minimumNodeRange(policy)}.`,
          };
  // The policy names a version without knowing what package.json allows.
  const runningMessage = running?.message.replace(
    ` Use Node ${running.safeVersion}.`,
    target ? ` Use Node ${target.version}.` : '',
  );
  const needed = target ? { needed: target.version } : {};
  const result: DoctorResult =
    running?.severity === 'error'
      ? {
          ...base,
          ...needed,
          status: 'wrong-version',
          message: runningMessage ?? running.message,
          fix,
        }
      : mismatch
        ? {
            ...base,
            status: 'wrong-version',
            message: `Node ${version}, and package.json asks for ${mismatch.range}`,
            needed: mismatch.range,
            fix,
          }
        : running
          ? {
              ...base,
              ...needed,
              status: 'warning',
              message: runningMessage ?? running.message,
              fix,
            }
          : offPin
            ? {
                ...base,
                status: 'warning',
                message: `Node ${version}, and ${offPin.path} pins ${offPin.value}`,
                needed: offPin.value,
                fix,
              }
            : {
                ...base,
                status: 'ok',
                message: `Node ${version}${pin ? ` (pinned ${pin.value.replace(/^v/, '')})` : ''}`,
                ...(pin ? { needed: pin.value } : {}),
              };
  const unreadable = declared.find(
    ({ code }) => code === 'node-range-unreadable',
  );
  return [
    result,
    ...(unreadable
      ? [
          {
            id: 'node-range',
            category: 'node' as const,
            status: 'wrong-version' as const,
            message: `engines.node in package.json is "${unreadable.declared}", which isn't a version range`,
            neededBy: [],
            fix: {
              commands: [
                `npm pkg set "engines.node=${minimumNodeRange(policy)}"`,
              ],
            },
          },
        ]
      : []),
    ...issues.flatMap((issue): DoctorFinding[] => {
      const id = `${issue.code}${issue.path ? `:${issue.path}` : ''}`;
      if (issue.severity === 'information')
        return [{ id, message: issue.message, neededBy: [] }];
      return issue.path
        ? [
            {
              id,
              category: 'node',
              status: 'warning',
              message: issue.message,
              neededBy: [],
            },
          ]
        : [];
    }),
  ];
}

const LABEL: Readonly<Record<Manager, string>> = {
  npm: 'npm',
  pnpm: 'pnpm',
  yarn: 'Yarn',
  bun: 'Bun',
};

/** Node 25 and later don't come with Corepack. */
function activate(
  name: Manager,
  version: string,
  which: DoctorContext['which'],
): DoctorFix {
  const commands = packageManagerActivation(name, version).split(' && ');
  if (name === 'npm' || name === 'bun' || which('corepack'))
    return { commands };
  // The yarn package on npm stops at version 1. Corepack installs the others.
  if (name === 'yarn' && !version.startsWith('1.'))
    return {
      commands: ['npm install --global corepack', ...commands],
    };
  return { commands: [`npm install --global ${name}@${version}`] };
}

function selectionResult(problem: PackageManagerProblem): DoctorResult {
  const base = {
    id: 'package-manager',
    category: 'package-manager' as const,
    status: 'wrong-version' as const,
    neededBy: [],
  };
  switch (problem.code) {
    case 'unsupported':
      return {
        ...base,
        message: `package.json names ${problem.declaration}, which Megamono doesn't support`,
        fix: { commands: [], note: 'Use npm, pnpm, Yarn or Bun.' },
      };
    case 'conflict':
      return {
        ...base,
        message: `The root has lockfiles from ${problem.locked.join(', ')}`,
        fix: {
          commands: [],
          note: 'Keep the one that CI installs from, and delete the others.',
        },
      };
    case 'disagreement':
      return {
        ...base,
        message: `package.json names ${problem.declaration}, but the lockfile belongs to ${problem.locked}`,
        fix: {
          commands: [],
          note: 'Change packageManager, or replace the lockfile, so that both name the same one.',
        },
      };
    case 'unresolved':
      return {
        ...base,
        status: 'missing',
        message:
          "A package manager. package.json doesn't name one, and there's no lockfile",
        fix: {
          commands: [],
          note: 'Add packageManager to package.json, or commit a lockfile.',
        },
      };
  }
}

/** Corepack and pnpm fetch a pinned version when it's first used. */
const NOT_DOWNLOADED =
  /network access (?:is )?disabled|ECONNREFUSED|127\.0\.0\.1:9\b|ERR_PNPM_(?:META_)?FETCH|NO_OFFLINE|fetch failed/i;

async function managerResults(
  options: ToolchainOptions,
): Promise<DoctorFinding[]> {
  const { context, policy } = options;
  const { selected: name, problems } = repositoryPackageManager(options);
  if (problems.length > 0 || !name) return problems.map(selectionResult);
  const manifest = readManifest(context.read);
  const declaration =
    typeof manifest?.packageManager === 'string' &&
    manifest.packageManager.startsWith(`${name}@`)
      ? manifest.packageManager.slice(name.length + 1).split('+')[0]
      : undefined;
  const wanted =
    declaration && /^[\w.-]+$/.test(declaration) ? declaration : undefined;
  const minimum = policy.packageManagers[name].minimum;
  const base = {
    id: name,
    category: 'package-manager' as const,
    neededBy: [],
    ...(wanted ? { needed: wanted } : {}),
  };
  const label = LABEL[name];
  const install = activate(name, wanted ?? 'latest', context.which);
  const outcome = await askVersion(name, options.root, {
    offline: true,
    ...(options.timeout ? { timeout: options.timeout } : {}),
  });
  if (outcome.status === 'missing')
    return [
      {
        ...base,
        status: 'missing',
        message: wanted ? `${label} ${wanted}` : label,
        fix:
          name === 'npm'
            ? {
                commands: [],
                note: 'npm comes with Node. Reinstall Node from https://nodejs.org/en/download',
              }
            : install,
      },
    ];
  if (outcome.status === 'unread' || outcome.status === 'broken') {
    const unpinned = checkToolchain(
      { packageManager: { name }, manifest },
      policy,
    ).declared.find(({ code }) => code === 'package-manager-unpinned');
    return [
      {
        ...base,
        status: 'warning',
        unchecked: true,
        message: outcome.message,
        fix:
          outcome.status === 'unread'
            ? outcome.fix
            : {
                commands: [],
                note: 'Restore that file, or change yarnPath in .yarnrc.yml.',
              },
      },
      ...(unpinned
        ? [
            {
              id: `${name}-pin`,
              category: 'package-manager' as const,
              status: 'wrong-version' as const,
              message: `package.json doesn't name an exact ${name} version (${unpinned.declared})`,
              neededBy: [],
              fix: {
                commands: [],
                note: `Set packageManager to one version, such as the one ${name} --version says here.`,
              },
            },
          ]
        : []),
    ];
  }
  const active =
    outcome.status === 'ok' ? managerVersionIn(outcome.output) : undefined;
  if (!active) {
    if (
      outcome.status === 'failed' &&
      wanted &&
      NOT_DOWNLOADED.test(outcome.output)
    )
      return [
        {
          ...base,
          status: 'warning',
          message: `${label} ${wanted} isn't downloaded yet. The first ${name} command here downloads it`,
          fix: { commands: [`${name} --version`] },
        },
      ];
    return [
      {
        ...base,
        status: 'warning',
        message:
          outcome.status === 'timeout'
            ? `${name} didn't answer within ${outcome.seconds} seconds, so its version isn't known`
            : `${name} is installed, but its version can't be read`,
        fix: { commands: [`${name} --version`], note: 'Run it to see why.' },
      },
    ];
  }
  const { policy: issues, declared } = checkToolchain(
    { packageManager: { name, version: active }, manifest },
    policy,
  );
  const issue = (code: DeclarationIssueCode): DeclarationIssue | undefined =>
    declared.find((entry) => entry.code === code);
  const found = { ...base, found: active };
  const notes = issues.flatMap(({ code, severity, message }) =>
    severity === 'information' ? [{ id: code, message, neededBy: [] }] : [],
  );
  const mismatch =
    issue('package-manager-major-mismatch') ??
    issue('package-manager-version-mismatch');
  const refused = issues.find(({ severity }) => severity === 'error');
  const discouraged = issues.find(({ severity }) => severity === 'warning');
  const range = issue('package-manager-range-mismatch');
  const unpinned = issue('package-manager-unpinned');
  const path = context.which(name);
  const switchManager: DoctorFix =
    path && !/corepack/i.test(path)
      ? {
          ...install,
          note: `If ${name} --version still says ${active} afterwards, remove this copy: ${withoutHome(path)}`,
        }
      : install;
  if (mismatch)
    return [
      {
        ...found,
        status: 'wrong-version',
        message: `${label} ${active}, and package.json asks for ${wanted ?? mismatch.declared}`,
        fix: switchManager,
      },
      ...notes,
    ];
  if (refused)
    return [
      {
        ...found,
        status: 'wrong-version',
        message: refused.message,
        needed: `>=${minimum}`,
        fix: activate(name, 'latest', context.which),
      },
      ...notes,
    ];
  if (range)
    return [
      {
        ...found,
        status: 'wrong-version',
        message: `${label} ${active}, and engines.pnpm asks for ${range.range}`,
        needed: range.range,
        fix: {
          commands: [],
          note: 'package.json names a version that its own engines.pnpm rules out. Change one of them.',
        },
      },
      ...notes,
    ];
  if (unpinned)
    return [
      {
        ...found,
        status: 'wrong-version',
        message: `${label} ${active}, but package.json doesn't name an exact version (${unpinned.declared})`,
        fix: { commands: [`npm pkg set packageManager=pnpm@${active}`] },
      },
      ...notes,
    ];
  return [
    {
      ...found,
      status: discouraged ? 'warning' : 'ok',
      message:
        discouraged?.message ??
        `${label} ${active}${wanted && wanted !== active ? ` (package.json names ${wanted})` : ''}`,
    },
    ...notes,
  ];
}

export async function toolchainFindings(
  options: ToolchainOptions,
): Promise<readonly DoctorFinding[]> {
  if (!readManifest(options.context.read))
    return [
      {
        id: 'package.json',
        category: 'package-manager',
        status: 'wrong-version',
        message:
          "package.json isn't valid JSON, so nothing in it could be read",
        neededBy: [],
        fix: {
          commands: ['npm pkg get name'],
          note: 'npm says where the problem is.',
        },
      },
    ];
  return [...nodeResults(options), ...(await managerResults(options))];
}
