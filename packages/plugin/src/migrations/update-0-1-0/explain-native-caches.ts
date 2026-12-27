import { logger, readNxJson, type Tree } from '@nx/devkit';

/**
 * From 0.1.0-next.0 or 0.1.0-next.1. What the task cache keeps for Apple and
 * Rust projects changed with this version. This only explains it.
 */
export default async function explainNativeCaches(tree: Tree): Promise<void> {
  const plugins = new Map(
    (readNxJson(tree)?.plugins ?? []).map((entry) =>
      typeof entry === 'string'
        ? [entry, undefined]
        : [entry.plugin, entry.options],
    ),
  );
  if (plugins.has('@megamono/nx-apple')) {
    const { derivedDataPath } = (plugins.get('@megamono/nx-apple') ?? {}) as {
      derivedDataPath?: string;
    };
    logger.info(
      [
        'Apple builds now keep only the finished products, such as the app, in the Nx cache, not the whole build folder.',
        'Xcode and Swift also build in a new folder, `.build`, next to those products. It starts empty, so the first build of each Apple project after this upgrade runs in full, once.',
        `The old build folder is left over. Before you build again, you can delete \`${derivedDataPath ? `${derivedDataPath}/Build` : '.nx/apple'}\`.`,
        ...(derivedDataPath
          ? [
              `If you have more than one Xcode project, each one now has a folder of its own in \`${derivedDataPath}\`, with the project's name.`,
            ]
          : []),
        'Nx deletes the old, larger cache entries about a week after they were last used.',
      ].join(' '),
    );
  }
  if (plugins.has('@megamono/nx-cargo'))
    logger.info(
      "Rust tests and Clippy are now cached: when nothing they depend on has changed, Nx repeats the last pass instead of running them. With Nx 22.7, they still run every time. If your tests need something outside the crate, such as a database, set `cacheTest` to false in @megamono/nx-cargo's options in nx.json.",
    );
}
