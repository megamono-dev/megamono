import { logger, type Tree } from '@nx/devkit';
import { FsTree } from 'nx/src/generators/tree';

/**
 * Run a generator on a copy of the tree, to see what it would write. The
 * repository doesn't change, and the generator's own output isn't shown.
 */
export async function runOnCopy(
  tree: Tree,
  generate: (copy: Tree) => Promise<unknown>,
): Promise<Tree> {
  const copy = new FsTree(tree.root, false);
  for (const { path, content, type } of tree.listChanges())
    if (type === 'DELETE') copy.delete(path);
    else if (content) copy.write(path, content);
  const { info, warn } = logger;
  try {
    logger.info = logger.warn = () => undefined;
    await generate(copy);
  } finally {
    Object.assign(logger, { info, warn });
  }
  return copy;
}
