/*
 * Keeps the repository map in AGENTS.md current when a generator adds or changes
 * projects. @megamono/plugin writes the map. This package can be used without
 * it, and then there is no map to update. Each package with such a generator
 * ships this file. Edit it only in packages/nx-cloudflare/src/lib/agents-map.ts,
 * then run `node tools/sync-shared-files.mjs`.
 */
import type { GeneratorCallback, ProjectConfiguration, Tree } from '@nx/devkit';
import { createRequire } from 'node:module';
import { join } from 'node:path';

interface PlannedProject extends Pick<
  ProjectConfiguration,
  'projectType' | 'tags' | 'targets'
> {
  readonly name: string;
  readonly root: string;
}

type Generator<Options extends unknown[], Result> = (
  tree: Tree,
  ...options: Options
) => Promise<Result>;

interface AgentsMap {
  updatesAgentsMap<Options extends unknown[], Result>(
    generator: Generator<Options, Result>,
  ): Generator<Options, Result | GeneratorCallback>;
  planAgentsMap(
    tree: Tree,
    plan: { readonly projects: readonly PlannedProject[] },
  ): Promise<void>;
}

/** The workspace's own copy, or undefined without one that has a map. */
function installedAgentsMap(tree: Tree): AgentsMap | undefined {
  try {
    return createRequire(join(tree.root, 'package.json'))(
      '@megamono/plugin/agents-map',
    ) as AgentsMap;
  } catch {
    return undefined;
  }
}

/** Wrap a generator, so it updates the map as its last file step. */
export function updatesAgentsMap<Options extends unknown[], Result>(
  generator: Generator<Options, Result>,
): Generator<Options, Result | GeneratorCallback> {
  return Object.assign(
    async (tree: Tree, ...options: Options) => {
      const map = installedAgentsMap(tree);
      return map
        ? map.updatesAgentsMap(generator)(tree, ...options)
        : generator(tree, ...options);
    },
    // For the test that looks for generators without this.
    { [Symbol.for('megamono.updates-agents-map')]: true },
  );
}

/** Show how the projects in a plan change the map. This writes nothing. */
export async function planAgentsMap(
  tree: Tree,
  ...projects: readonly PlannedProject[]
): Promise<void> {
  await installedAgentsMap(tree)?.planAgentsMap(tree, { projects });
}
