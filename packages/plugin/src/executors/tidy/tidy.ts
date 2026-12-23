import { logger, type PromiseExecutor } from '@nx/devkit';
import {
  runTidy,
  TidyStopped,
  type TidyDependencies,
} from '../../lib/tidy-engine/run';
import type { TidyExecutorSchema } from './schema';

/** The `megamono:tidy` target: the same command as the generator. */
export async function executeTidy(
  options: TidyExecutorSchema,
  context: Pick<Parameters<PromiseExecutor>[1], 'root' | 'projectGraph'>,
  dependencies: TidyDependencies = {},
): Promise<{ success: boolean }> {
  try {
    await runTidy(
      {
        ...options,
        root: context.root,
        loadGraph: async () => context.projectGraph,
      },
      dependencies,
    );
    return { success: true };
  } catch (error) {
    if (!(error instanceof TidyStopped) || !options.json)
      logger.error((error as Error).message);
    return { success: false };
  }
}

const runExecutor: PromiseExecutor<TidyExecutorSchema> = (options, context) =>
  executeTidy(options, context);

export default runExecutor;
