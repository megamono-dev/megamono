import { logger, readNxJson, type Tree } from '@nx/devkit';

/**
 * From 0.1.0-next.0 or 0.1.0-next.1. What the task cache keeps for Apple and
 * Rust projects changed with this version. This only explains it.
 */
export default async function explainNativeCaches(tree: Tree): Promise<void> {
  const plugins = new Set(
    (readNxJson(tree)?.plugins ?? []).map((plugin) =>
      typeof plugin === 'string' ? plugin : plugin.plugin,
    ),
  );
  if (plugins.has('@megamono/nx-apple'))
    logger.info(
      'Apple builds now keep only the finished products, such as the app, in the Nx cache, not the whole build folder. So the first build of each Apple project after this upgrade runs in full, once. Nx deletes the old, larger cache entries about a week after they were last used. Xcode and Swift also build in a new folder now, so you can delete `.nx/apple` once to free the space that the old one takes.',
    );
  if (plugins.has('@megamono/nx-cargo'))
    logger.info(
      "Rust tests and Clippy are now cached: when nothing they depend on has changed, Nx repeats the last pass instead of running them. With Nx 22.7, they still run every time. If your tests need something outside the crate, such as a database, set `cacheTest` to false in @megamono/nx-cargo's options in nx.json.",
    );
}
