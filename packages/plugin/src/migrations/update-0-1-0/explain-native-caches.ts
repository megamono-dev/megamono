import { logger, readNxJson, type Tree } from '@nx/devkit';

/**
 * From 0.1.0-next.0 or 0.1.0-next.1. What the task cache keeps for Apple and
 * Rust projects changed with this version. This only explains it.
 */
export default async function explainNativeCaches(tree: Tree): Promise<void> {
  const plugins = (readNxJson(tree)?.plugins ?? []).map((entry) =>
    typeof entry === 'string' ? { plugin: entry, options: {} } : entry,
  );
  const apple = plugins.filter(({ plugin }) => plugin === '@megamono/nx-apple');
  if (apple.length > 0) {
    // Each entry can have a folder of its own.
    const chosen = apple.map(
      ({ options }) =>
        (options as { derivedDataPath?: string } | undefined)?.derivedDataPath,
    );
    const list = (type: 'conjunction' | 'disjunction', paths: string[]) =>
      new Intl.ListFormat('en', { type }).format(
        [...new Set(paths)].map((path) => `\`${path}\``),
      );
    const old = chosen.map((path) => (path ? `${path}/Build` : '.nx/apple'));
    const own = chosen.filter((path) => path !== undefined);
    logger.info(
      [
        'Apple builds now keep only the finished products, such as the app, in the Nx cache, not the whole build folder.',
        'Xcode and Swift also build in a new folder, `.build`, next to those products. It starts empty, so the first build of each Apple project after this upgrade runs in full, once.',
        `The old builds are left over. Before you build again, you can delete ${list('conjunction', old)}.`,
        ...(own.length > 0
          ? [
              `If you have more than one Xcode project, each one now has a folder of its own in ${list('disjunction', own)}, with the project's name.`,
            ]
          : []),
        "An app isn't cached any more if it uses a dynamic library from a Swift package, or shares a package library with a framework that it links. If that package only has a prebuilt framework, you can set `cache` to `true` for the target. If a build stops because Nx can't cache it, it prints the setting to add to `project.json`. That also happens when `targetDefaults` in `nx.json` sets both `cache: true` and `inputs` for the build. The printed setting fixes that too.",
        'The old, larger entries are still in the Nx cache. To see them, run `megamono cache prune --stale-outputs`. Add `--yes` to delete them. Otherwise Nx does, about a week after they were last used.',
      ].join(' '),
    );
  }
  if (plugins.some(({ plugin }) => plugin === '@megamono/nx-cargo'))
    logger.info(
      "Rust tests and Clippy are now cached: when nothing they depend on has changed, Nx repeats the last pass instead of running them. With Nx 22.7, they still run every time. If your tests need something outside the crate, such as a database, set `cacheTest` to false in @megamono/nx-cargo's options in nx.json.",
    );
}
