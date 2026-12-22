// The CLI ships an identical copy of this file, because an ES module package and
// a CommonJS plugin can't share a build. Edit this one, then run
// `node tools/sync-release-pins.mjs`. `pnpm run release:check` fails if they differ.
import {
  coerce,
  lt,
  minVersion,
  parse,
  Range,
  satisfies,
  validRange,
} from 'semver';

export type RuntimeSeverity = 'error' | 'warning' | 'information';

export interface RuntimeDenyRule {
  readonly range: string;
  readonly reason: string;
  readonly severity?: 'error' | 'warning';
}

export interface NodeRuntimePolicy {
  /** The day the values were read. Every finding states it. */
  readonly dataAsOf: string;
  /** The first version of the oldest line that still gets security fixes. */
  readonly minimum: string;
  /** The newest major Megamono has tested. Anything above it is information. */
  readonly testedThrough: number;
  /** The version new workspaces pin. */
  readonly recommended: string;
  readonly lines: Readonly<
    Record<string, { readonly eol: string; readonly minimumSecure: string }>
  >;
  readonly deny: readonly RuntimeDenyRule[];
}

export interface PackageManagerRuntimePolicy {
  readonly minimum: string;
  readonly testedThrough: number;
  readonly deny: readonly RuntimeDenyRule[];
}

export interface RuntimePolicy {
  readonly node: NodeRuntimePolicy;
  readonly packageManagers: Readonly<
    Record<string, PackageManagerRuntimePolicy>
  >;
}

export interface NodePin {
  readonly path: string;
  readonly value: string;
}

export interface NodeDeclarations {
  /** Every place the repository names one Node version. */
  readonly pins: readonly NodePin[];
  /** `engines.node` in the root package.json, when it's a range. */
  readonly range?: string;
}

export interface RuntimeState {
  /** The running Node version. */
  readonly node?: string;
  /** The package manager in use. `version` is missing when it isn't installed. */
  readonly packageManager?: {
    readonly name: string;
    readonly version?: string;
  };
  /** Leave out to check only what's running. */
  readonly declarations?: NodeDeclarations;
  /** A new workspace: Node below the minimum is always an error. */
  readonly creating?: boolean;
  /** `--ci`, or the `ci` or `release` profile. */
  readonly ci?: boolean;
  /** YYYY-MM-DD. Defaults to today. */
  readonly today?: string;
}

export type RuntimeFindingCode =
  | 'node-unknown'
  | 'node-denied'
  | 'node-end-of-life'
  | 'node-vulnerable'
  | 'node-newer-than-tested'
  | 'node-pin-insecure'
  | 'node-pin-missing'
  | 'node-range-outdated'
  | 'package-manager-unknown'
  | 'package-manager-denied'
  | 'package-manager-unsupported'
  | 'package-manager-newer-than-tested';

export interface RuntimeFinding {
  readonly code: RuntimeFindingCode;
  readonly severity: RuntimeSeverity;
  readonly message: string;
  /** The file that declares the version, when it isn't the running one. */
  readonly path?: string;
  /** The version to use instead. */
  readonly safeVersion?: string;
}

const ISSUES_URL = 'https://github.com/megamono-dev/megamono/issues';

interface NodeProblem {
  readonly kind: 'denied' | 'end-of-life' | 'vulnerable';
  readonly belowMinimum: boolean;
  /** Follows "Node 20.20.2 " or ".nvmrc pins Node 20.20.2, which ". */
  readonly reason: string;
  readonly safeVersion: string;
  readonly severity: 'error' | 'warning';
}

function currentDay(): string {
  return new Date().toISOString().slice(0, 10);
}

function denied(
  version: string,
  rules: readonly RuntimeDenyRule[],
): RuntimeDenyRule | undefined {
  return rules.find((rule) =>
    satisfies(version, rule.range, { includePrerelease: true }),
  );
}

/**
 * A pin such as `24` or `24.22` follows the newest matching release, so the
 * missing parts count as the newest possible. Aliases such as `lts/*` can't be
 * resolved offline and return undefined.
 */
function pinnedVersion(value: string): string | undefined {
  const match = /^[=v]*(\d+)(?:\.(\d+|x))?(?:\.(\d+|x))?$/i.exec(value.trim());
  if (!match) return parse(value.trim())?.version;
  const part = (text: string | undefined) =>
    text === undefined || /x/i.test(text) ? '999999' : text;
  return `${Number(match[1])}.${part(match[2])}.${part(match[3])}`;
}

function nodeProblem(
  version: string,
  policy: NodeRuntimePolicy,
  today: string,
): NodeProblem | undefined {
  const parsed = parse(version);
  if (!parsed) return undefined;
  const line = policy.lines[String(parsed.major)];
  const belowMinimum = lt(parsed, policy.minimum);
  const outOfSupport = line ? today > line.eol : belowMinimum;
  const inLine =
    line && !outOfSupport && !belowMinimum ? line.minimumSecure : undefined;
  const safeVersion =
    inLine && !denied(inLine, policy.deny) ? inLine : policy.recommended;
  const rule = denied(parsed.version, policy.deny);
  if (rule)
    return {
      kind: 'denied',
      belowMinimum,
      reason: `can't be used: ${rule.reason}`,
      safeVersion,
      severity: rule.severity ?? 'error',
    };
  if (outOfSupport || belowMinimum)
    return {
      kind: 'end-of-life',
      belowMinimum,
      reason: line
        ? `${today > line.eol ? 'reached' : 'reaches'} end of life on ${line.eol}`
        : 'no longer gets security fixes',
      safeVersion,
      severity: 'warning',
    };
  if (line && lt(parsed, line.minimumSecure))
    return {
      kind: 'vulnerable',
      belowMinimum,
      reason: `has known security problems, fixed in ${line.minimumSecure}`,
      safeVersion,
      severity: 'warning',
    };
  return undefined;
}

function displayVersion(version: string): string {
  return version.trim().replace(/^[=v]+/, '');
}

/**
 * Compares the running versions and the repository's declarations with the
 * policy. An empty result means there's nothing to say; only `error` findings
 * should stop a command.
 */
export function runtimePolicyIssue(
  state: RuntimeState,
  policy: RuntimePolicy,
): RuntimeFinding[] {
  const today = state.today ?? currentDay();
  const node = policy.node;
  const dataNote = `Runtime data from ${node.dataAsOf}.`;
  const findings: RuntimeFinding[] = [];

  if (state.node !== undefined) {
    const parsed = parse(state.node);
    const problem = nodeProblem(state.node, node, today);
    if (!parsed) {
      findings.push({
        code: 'node-unknown',
        severity: 'error',
        message: `The running Node version (${state.node || 'unknown'}) can't be read. Use Node ${node.recommended}.`,
        safeVersion: node.recommended,
      });
    } else if (problem) {
      findings.push({
        code: `node-${problem.kind}`,
        severity:
          state.ci ||
          problem.severity === 'error' ||
          (state.creating && problem.belowMinimum)
            ? 'error'
            : 'warning',
        message: `Node ${parsed.version} ${problem.reason}. Use Node ${problem.safeVersion}. ${dataNote}`,
        safeVersion: problem.safeVersion,
      });
    } else if (parsed.major > node.testedThrough) {
      findings.push({
        code: 'node-newer-than-tested',
        severity: 'information',
        message: `Node ${parsed.version} is newer than Megamono has tested (${node.testedThrough}). Report problems at ${ISSUES_URL}. ${dataNote}`,
      });
    }
  }

  if (state.packageManager) {
    const { name, version } = state.packageManager;
    const manager = policy.packageManagers[name];
    const parsed = parse(version ?? '') ?? coerce(version);
    const rule = parsed && manager && denied(parsed.version, manager.deny);
    if (!manager || !parsed) {
      findings.push({
        code: 'package-manager-unknown',
        severity: 'error',
        message: `${name} ${version ?? 'unknown'} can't be used: its version can't be read. ${manager ? `Install ${name} ${manager.minimum} or later.` : 'Use npm, pnpm, Yarn or Bun.'}`,
      });
    } else if (rule) {
      findings.push({
        code: 'package-manager-denied',
        severity: state.ci ? 'error' : (rule.severity ?? 'error'),
        message: `${name} ${parsed.version} can't be used: ${rule.reason}. ${dataNote}`,
      });
    } else if (lt(parsed, manager.minimum)) {
      findings.push({
        code: 'package-manager-unsupported',
        severity: 'error',
        message: `${name} ${parsed.version} is older than Megamono supports. Use ${name} ${manager.minimum} or later.`,
      });
    } else if (parsed.major > manager.testedThrough) {
      findings.push({
        code: 'package-manager-newer-than-tested',
        severity: 'information',
        message: `${name} ${parsed.version} is newer than Megamono has tested (${manager.testedThrough}). Report problems at ${ISSUES_URL}. ${dataNote}`,
      });
    }
  }

  if (state.declarations) {
    const { pins, range } = state.declarations;
    for (const pin of pins) {
      const version = pinnedVersion(pin.value);
      const problem = version && nodeProblem(version, node, today);
      if (!problem) continue;
      findings.push({
        code: 'node-pin-insecure',
        severity: state.ci ? 'error' : 'warning',
        path: pin.path,
        message: `${pin.path} pins Node ${displayVersion(pin.value)}, which ${problem.reason}. Change it to ${problem.safeVersion}. ${dataNote}`,
        safeVersion: problem.safeVersion,
      });
    }
    if (pins.length === 0)
      findings.push({
        code: 'node-pin-missing',
        severity: 'information',
        message: `Nothing in this repository pins a Node version. Add .nvmrc with ${node.recommended}.`,
        safeVersion: node.recommended,
      });
    const lowest =
      range !== undefined && validRange(range) ? minVersion(range) : null;
    const problem = lowest && nodeProblem(lowest.version, node, today);
    // A minimum such as >=22 always admits early patches, so only the line matters.
    if (problem && problem.kind !== 'vulnerable')
      findings.push({
        code: 'node-range-outdated',
        severity: 'warning',
        path: 'package.json',
        message: `package.json engines.node (${range}) allows Node ${lowest.version}, which ${problem.reason}. Raise the minimum to ${minimumNodeRange(policy)}. ${dataNote}`,
        safeVersion: problem.safeVersion,
      });
  }
  return findings;
}

/** `engines.node` for a new workspace and for every published package. */
export function minimumNodeRange(policy: RuntimePolicy): string {
  return shortMinimum(policy.node.minimum);
}

/**
 * For a feature that needs the policy's minimum, such as the Playstack
 * packages. Judges the repository's `engines.node` when it has one, and the
 * running Node otherwise.
 */
export function minimumNodeIssue(
  declared: unknown,
  active: string,
  policy: RuntimePolicy,
): string | undefined {
  const needed = `Node ${minimumNodeRange(policy)}`;
  if (typeof declared === 'string') {
    const lowest = validRange(declared) ? minVersion(declared) : null;
    return lowest && !lt(lowest, policy.node.minimum)
      ? undefined
      : `${needed}, but package.json engines.node is ${declared}. Raise its minimum first.`;
  }
  const running = parse(active);
  return running && !lt(running, policy.node.minimum)
    ? undefined
    : `${needed}, and this is ${active}. Switch to Node ${policy.node.recommended}.`;
}

/**
 * Why Megamono won't write this version into a pin, naming the one to use, or
 * undefined when it's fine. For every generator and command that writes a pin.
 */
export function nodePinRefusal(
  version: string,
  policy: RuntimePolicy,
  today = currentDay(),
): string | undefined {
  const problem = nodeProblem(version, policy.node, today);
  return (
    problem &&
    `Node ${displayVersion(version)} ${problem.reason}. Use ${problem.safeVersion}. Runtime data from ${policy.node.dataAsOf}.`
  );
}

export interface NodePinFix {
  readonly from: string;
  readonly to: string;
  /** False when the fix moves to another major, which is the owner's decision. */
  readonly sameLine: boolean;
}

/** The fix for a `node-pin-insecure` value, or undefined when it's fine. */
export function nodePinFix(
  value: string,
  policy: RuntimePolicy,
  today = currentDay(),
): NodePinFix | undefined {
  const version = pinnedVersion(value);
  const problem = version && nodeProblem(version, policy.node, today);
  if (!problem) return undefined;
  return {
    from: value,
    to: problem.safeVersion,
    sameLine: parse(version)?.major === parse(problem.safeVersion)?.major,
  };
}

/** Ranges earlier Megamono versions wrote, so replacing them is safe. */
const MEGAMONO_CAPPED_RANGES: readonly string[] = [
  '>=24 <25',
  '>=24 <25 || >=26 <27',
];

export interface CappedRangeFix {
  readonly from: string;
  readonly to: string;
  /** False when the repository chose the range, which makes it a decision. */
  readonly writtenByMegamono: boolean;
}

/**
 * The same minimum without the upper bound, or undefined when the range has no
 * upper bound, names one exact version or can't be read. A capped range still
 * works, so nothing reports it as a problem.
 */
export function cappedRangeFix(range: string): CappedRangeFix | undefined {
  if (!validRange(range)) return undefined;
  const alternatives = new Range(range).set;
  const capped = alternatives.every((comparators) =>
    comparators.some(({ operator }) => operator === '<' || operator === '<='),
  );
  const lowest = minVersion(range);
  if (!capped || !lowest) return undefined;
  return {
    from: range,
    to: shortMinimum(lowest.version),
    writtenByMegamono: MEGAMONO_CAPPED_RANGES.includes(range),
  };
}

function shortMinimum(version: string): string {
  return `>=${version.replace(/(?:\.0){1,2}$/, '')}`;
}

/**
 * Whether the running package manager can work in a repository that declares
 * one. Any version of the same major can; another major may rewrite the lockfile.
 */
export function packageManagerMatches(
  active: string,
  declared: string,
): boolean {
  const running = parse(active);
  const wanted = validRange(declared) ? minVersion(declared) : null;
  return !running || !wanted || running.major === wanted.major;
}

/** Reads the Node versions a repository declares. `read` returns undefined for a missing file. */
export function readNodeDeclarations(
  read: (path: string) => string | undefined,
): NodeDeclarations {
  const pins: NodePin[] = [];
  let range: string | undefined;
  for (const path of ['.nvmrc', '.node-version']) {
    const value = read(path)
      ?.split(/\r?\n/)
      .map((line) => line.replace(/#.*/, '').trim())
      .find(Boolean);
    if (value) pins.push({ path, value });
  }
  try {
    const manifest = JSON.parse(read('package.json') ?? '{}') as {
      engines?: { node?: unknown };
      volta?: { node?: unknown };
    } | null;
    const engine = manifest?.engines?.node;
    if (typeof engine === 'string') {
      if (/^[=v]*\d+\.\d+\.\d+$/.test(engine.trim()))
        pins.push({ path: 'package.json', value: engine });
      else range = engine;
    }
    const volta = manifest?.volta?.node;
    if (typeof volta === 'string')
      pins.push({ path: 'package.json', value: volta });
  } catch {
    // Whoever reads package.json for its own sake reports that it's invalid.
  }
  const asdf = /^[ \t]*node(?:js)?[ \t]+([^\s#]+)/m.exec(
    read('.tool-versions') ?? '',
  )?.[1];
  if (asdf) pins.push({ path: '.tool-versions', value: asdf });
  const mise = miseNode(read('mise.toml') ?? '');
  if (mise) pins.push({ path: 'mise.toml', value: mise });
  return { pins, ...(range === undefined ? {} : { range }) };
}

/** `node` under `[tools]`: a string, a list or a table with `version`. */
function miseNode(source: string): string | undefined {
  let table = '';
  for (const line of source.split(/\r?\n/)) {
    const header = /^\s*\[+\s*([^\]]+?)\s*\]+/.exec(line)?.[1];
    if (header) {
      table = header.replace(/["'\s]/g, '');
      continue;
    }
    const key =
      table === 'tools'
        ? /^\s*["']?node(?:js)?["']?\s*=\s*(.*)$/
        : table === 'tools.node'
          ? /^\s*version\s*=\s*(.*)$/
          : undefined;
    const value = key?.exec(line)?.[1];
    if (!value) continue;
    const text = value.startsWith('{')
      ? /\bversion\s*=\s*["']([^"']+)["']/.exec(value)?.[1]
      : /^\[?\s*["']([^"']+)["']/.exec(value)?.[1];
    if (text) return text;
  }
  return undefined;
}
