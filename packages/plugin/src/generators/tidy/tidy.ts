import { createProjectGraphAsync, type Tree } from '@nx/devkit';
import {
  runTidy,
  stageFiles,
  type TidyDependencies,
} from '../../lib/tidy-engine/run';
import type { TidyGeneratorSchema } from './schema';

/**
 * `megamono tidy`. Without `--yes` this only prints the plan. On a dry run the
 * fixes go into Nx's tree, so Nx lists them without writing.
 */
export async function tidyGenerator(
  tree: Tree,
  options: TidyGeneratorSchema,
  dependencies: TidyDependencies & {
    readonly loadGraph?: Parameters<typeof runTidy>[0]['loadGraph'];
  } = {},
): Promise<void> {
  const { staged } = await runTidy(
    {
      ...options,
      root: tree.root,
      loadGraph:
        dependencies.loadGraph ??
        (() => createProjectGraphAsync({ exitOnError: false })),
      dryRun: process.env.NX_DRY_RUN === 'true',
    },
    dependencies,
  );
  if (staged) stageFiles(tree, staged);
}

export default tidyGenerator;
