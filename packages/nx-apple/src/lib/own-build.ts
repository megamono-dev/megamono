import {
  parseJson,
  type NxJsonConfiguration,
  type TargetConfiguration,
} from '@nx/devkit';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { nxRequire } from './nx-require';
import { isFromSwift, movesProducts, swiftConfiguration } from './products';

type Settings = Partial<TargetConfiguration<Record<string, unknown>>>;
type Defaults = NonNullable<NxJsonConfiguration['targetDefaults']>;

const words = (value: unknown): string[] =>
  [value ?? []]
    .flat()
    .flatMap((item) => String(item).split(/\s+/).filter(Boolean));

/** Which of its own options makes a build put its products somewhere else. */
const ownBuild = (
  { options, configurations = {} }: Settings,
  isSwift: boolean,
) => {
  for (const own of [options, ...Object.values(configurations)]) {
    const key = ['command', 'commands', 'cwd'].find((name) => own?.[name]);
    const args = [...words(own?.args), ...words(own?.xcodebuildArgs)];
    const moved = isSwift
      ? swiftConfiguration(args).unclear
      : movesProducts(args);
    if (key ?? moved) return key ?? moved;
  }
  return undefined;
};

function matchesGlob(name: string, glob: string): boolean {
  if (!/[*?[{(]/.test(glob)) return false;
  try {
    const { require } = nxRequire();
    const { version } = require('./package.json') as { version: string };
    // Older versions only take a name or an executor.
    if (/^(?:1[0-8]|19\.[0-4])\./.test(version)) return false;
    const { minimatch } = require('minimatch') as {
      minimatch: (name: string, glob: string) => boolean;
    };
    return minimatch(name, glob);
  } catch {
    return true;
  }
}

/**
 * The entries of `targetDefaults` that Nx can use for a target. It takes one
 * key: the executor, the name, or else the longest glob. A `filter` can rule
 * an entry out, so then the next key counts too.
 */
function defaultsFor(name: string, executor: string, defaults: Defaults) {
  const found: Settings[] = [];
  for (const key of [
    ...[executor, name].filter((key) => key in defaults),
    ...Object.keys(defaults)
      .filter((key) => key !== name && matchesGlob(name, key))
      .sort((a, b) => b.length - a.length),
  ]) {
    const entries = [defaults[key]].flat() as (Settings & {
      filter?: unknown;
    })[];
    found.push(...entries);
    if (entries.some(({ filter }) => !filter)) break;
  }
  return found;
}

/**
 * Whether Nx still stores all of a target's products. `...` in outputs stands
 * for the plugin's.
 */
const covers = (own: readonly unknown[], outputs: readonly string[]) =>
  own.includes('...') ||
  outputs.every((output) =>
    own.some((path) => `${output}/`.startsWith(`${path}/`)),
  );

function read(projectRoot: string, file: string) {
  try {
    return parseJson(readFileSync(join(projectRoot, file), 'utf8'));
  } catch {
    return undefined;
  }
}

/** A target's own settings, in the order that Nx applies them. */
const ownSettings = (
  name: string,
  projectRoot: string,
): [string, Settings | undefined][] => [
  ['package.json', read(projectRoot, 'package.json')?.nx?.targets?.[name]],
  ['project.json', read(projectRoot, 'project.json')?.targets?.[name]],
];

/** The file where someone turned caching on for this one target. */
export function cachedBy(
  name: string,
  projectRoot: string,
): string | undefined {
  const [file, own] =
    ownSettings(name, projectRoot)
      .filter(([, own]) => own?.cache !== undefined)
      .at(-1) ?? [];
  return own?.cache ? file : undefined;
}

/**
 * Why Nx can't store what a target builds, when the project or nx.json changes
 * how it builds or which files Nx stores. Nx applies those settings after the
 * plugin's, in this order. With `unknown`, nobody knows what it builds either.
 */
export function ownBuildReason(
  name: string,
  { executor = '', outputs = [], options }: TargetConfiguration,
  projectRoot: string,
  targetDefaults: Defaults = {},
): { because: string; unknown?: boolean } | undefined {
  const settings: [string, Settings | undefined][] = [
    ...defaultsFor(name, executor, targetDefaults).map(
      (own): [string, Settings] => ['nx.json', own],
    ),
    ...ownSettings(name, projectRoot),
  ];
  const isSwift = isFromSwift(options?.products);
  let last: { file: string; outputs: readonly unknown[] } | undefined;
  for (const [file, own] of settings) {
    // With an executor of its own, it isn't the plugin's target any more.
    if (!own || (own.executor && own.executor !== executor)) continue;
    const key = ownBuild(own, isSwift);
    if (key)
      return { because: `${file} sets \`${key}\` for it`, unknown: true };
    if (own.outputs)
      last = {
        file,
        outputs: own.outputs.flatMap((path) =>
          (path as unknown) === '...' ? (last?.outputs ?? [path]) : [path],
        ),
      };
  }
  return last && !covers(last.outputs, outputs)
    ? {
        because: `the \`outputs\` in ${last.file} leave out what it builds`,
      }
    : undefined;
}
