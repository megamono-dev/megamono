import { parseJson, type NxJsonConfiguration } from '@nx/devkit';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

/** Settings that change neither what a target does nor what it depends on. */
const HARMLESS = new Set([
  ...['cache', 'dependsOn', 'outputs', 'metadata', 'parallelism'],
  ...['continuous', 'syncGenerators', 'filter'],
]);

type Settings = Record<string, unknown>;

const changed = (settings: unknown) =>
  settings && typeof settings === 'object'
    ? Object.keys(settings).find((key) => !HARMLESS.has(key))
    : undefined;

/** Up to its first special character, a glob has to match as it is. */
function mayMatch(key: string, name: string): boolean {
  const special = key.search(/^!|[*?[\]{}]|[!+@]\(/);
  return special !== -1 && name.startsWith(key.slice(0, special));
}

export interface OwnSettings {
  /** Why the plugin leaves caching off. */
  because: string;
  /** What Nx does all the same, when these settings turn caching on. */
  cached?: string;
}

const NX_JSON = '`targetDefaults` in nx.json';

/**
 * How the repository changes a target that the plugin infers. Nx applies those
 * settings later, so the inputs may no longer fit what runs. `filter` is
 * ignored: an entry for some projects counts for all of them.
 */
export function ownSettings(
  target: string,
  executor: string,
  targetDefaults: NxJsonConfiguration['targetDefaults'] = {},
  projectFiles: readonly [string, Settings | undefined][] = [],
  nxVersion = '',
): OwnSettings | undefined {
  // Nx uses one key: the executor, the name, or else the longest glob.
  const keys = [
    ...[executor, target].filter((key) => key in targetDefaults),
    ...Object.keys(targetDefaults)
      .filter((key) => key !== target && mayMatch(key, target))
      .sort((a, b) => b.length - a.length),
  ];
  const entries = (key: string) =>
    [targetDefaults[key]].flat() as (Settings | undefined)[];
  const files = projectFiles.map(
    ([file, targets]) => [file, targets?.[target]] as const,
  );
  let because: string | undefined;
  for (const [from, settings] of [
    ...keys.flatMap(entries).map((entry) => [NX_JSON, entry] as const),
    ...files,
  ]) {
    const setting = changed(settings);
    if (setting) because ??= `${from} sets \`${setting}\` for it`;
  }
  if (!because) return undefined;

  // Before 19.5, Nx applies them only to a project with a project.json or package.json of
  // its own, and can take the name before the executor.
  const before195 = /^(18|19\.[0-4])\./.test(nxVersion);
  const applied = (before195 ? keys : keys.slice(0, 1)).flatMap(entries);
  let cache: unknown;
  let inputsFrom: string | undefined;
  for (const [from, settings] of [
    ...applied.map((entry) => [NX_JSON, entry] as const),
    ...files,
  ]) {
    const own = (settings ?? {}) as Settings;
    cache = own.cache ?? cache;
    if (own.inputs) inputsFrom = from;
  }
  if (cache !== true || !inputsFrom) return { because };
  const sure =
    !(before195 && keys.length > 0) &&
    [executor, target].includes(keys[0] ?? target) &&
    !applied.some((entry) => entry?.filter);
  return {
    because,
    cached: `${sure ? 'Cached' : 'Maybe cached'} by the \`inputs\` in ${inputsFrom}, and not by the plugin's.`,
  };
}

/** The targets in a project's own files, by file. */
export function projectTargets(root: string): [string, Settings | undefined][] {
  const read = (file: string) => {
    try {
      return parseJson(readFileSync(join(root, file), 'utf8'));
    } catch {
      return undefined;
    }
  };
  return [
    ['project.json', read('project.json')?.targets],
    ['package.json', read('package.json')?.nx?.targets],
  ];
}
