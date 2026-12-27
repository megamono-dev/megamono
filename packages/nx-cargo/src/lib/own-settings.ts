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

/**
 * Whether the repository changes a target that the plugin infers. Nx applies
 * those settings later, so the inputs may no longer fit what runs. `filter` is
 * ignored: an entry for some projects counts for all of them.
 */
export function ownSettings(
  target: string,
  executor: string,
  targetDefaults: NxJsonConfiguration['targetDefaults'],
  projectFiles: readonly [string, Settings | undefined][],
): string | undefined {
  for (const [key, value] of Object.entries(targetDefaults ?? {}))
    if (key === target || key === executor || mayMatch(key, target))
      for (const entry of [value].flat()) {
        const setting = changed(entry);
        if (setting)
          return `\`targetDefaults\` in nx.json sets \`${setting}\` for it`;
      }
  for (const [file, targets] of projectFiles) {
    const setting = changed(targets?.[target]);
    if (setting) return `${file} sets \`${setting}\` for it`;
  }
  return undefined;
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
