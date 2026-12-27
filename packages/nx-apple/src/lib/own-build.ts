import {
  parseJson,
  type NxJsonConfiguration,
  type TargetConfiguration,
} from '@nx/devkit';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { movesProducts } from './products';

type Settings = Partial<TargetConfiguration<Record<string, unknown>>>;
type Defaults = NxJsonConfiguration['targetDefaults'];

const words = (value: unknown): string[] =>
  [value ?? []].flat().flatMap((item) => String(item).split(/\s+/));

/** Which of its own options makes a build put its products somewhere else. */
const ownBuild = ({ options, configurations = {} }: Settings) => {
  for (const own of [options, ...Object.values(configurations)]) {
    const key = ['command', 'commands', 'cwd'].find((name) => own?.[name]);
    const moved = movesProducts([
      ...words(own?.args),
      ...words(own?.xcodebuildArgs),
    ]);
    if (key ?? moved) return key ?? moved;
  }
  return undefined;
};

/**
 * Whether Nx still stores all of a target's products. `...` in outputs stands
 * for the plugin's.
 */
const covers = (own: readonly unknown[], outputs: readonly string[]) =>
  own.includes('...') ||
  outputs.every((output) =>
    own.some((path) => `${output}/`.startsWith(`${path}/`)),
  );

/**
 * Why Nx can't store what a target builds, when the project or nx.json changes
 * how it builds or which files Nx stores. Nx applies those settings after the plugin's.
 */
export function ownBuildReason(
  name: string,
  { executor = '', outputs = [] }: TargetConfiguration,
  projectRoot: string,
  targetDefaults: Defaults = {},
): string | undefined {
  const read = (file: string) => {
    try {
      return parseJson(readFileSync(join(projectRoot, file), 'utf8'));
    } catch {
      return undefined;
    }
  };
  const settings: [string, Settings | undefined][] = [
    ...Object.entries(targetDefaults)
      // A key can be a glob. One that might match counts.
      .filter(([key]) => [name, executor].includes(key) || /[*?[{(]/.test(key))
      .flatMap(([, own]) =>
        [own]
          .flat()
          .map((entry): [string, Settings] => ['nx.json', entry as Settings]),
      ),
    ['project.json', read('project.json')?.targets?.[name]],
    ['package.json', read('package.json')?.nx?.targets?.[name]],
  ];
  for (const [file, own] of settings) {
    // With an executor of its own, it isn't the plugin's target any more.
    if (!own || (own.executor && own.executor !== executor)) continue;
    const key = ownBuild(own);
    if (key) return `${file} sets \`${key}\` for it`;
    if (own.outputs && !covers(own.outputs, outputs))
      return `the \`outputs\` in ${file} leave out what it builds`;
  }
  return undefined;
}
