import { logger, type ExecutorContext } from '@nx/devkit';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import {
  hasProducts,
  publishProducts,
  type PublishedProducts,
} from '../../lib/publish';

/** The options of nx:run-commands, and where the products go. */
export interface AppleRunOptions {
  products: PublishedProducts;
  command?: string | string[];
  commands?: unknown[];
  [option: string]: unknown;
}

type RunCommands = (
  options: Record<string, unknown>,
  context: ExecutorContext,
) => Promise<{ success: boolean }>;

/** Nx has moved this file, and lists where it is. */
function runCommands(): RunCommands {
  const require = createRequire(__filename);
  const list = require.resolve('nx/executors.json');
  const { executors } = require(list) as {
    executors: Record<string, { implementation: string }>;
  };
  return (
    require(join(dirname(list), executors['run-commands'].implementation)) as {
      default: RunCommands;
    }
  ).default;
}

export default async function appleRunExecutor(
  { products, ...options }: AppleRunOptions,
  context: ExecutorContext,
  run: RunCommands = runCommands(),
): Promise<{ success: boolean }> {
  const result = await run(options, context);
  if (!result.success) return result;
  // A project can replace the command with one of its own.
  const unquoted = (text: string) => text.replace(/['"\\]/g, '');
  if (
    !unquoted(JSON.stringify([options.command, options.commands])).includes(
      unquoted(products.from),
    )
  ) {
    if (!(await hasProducts(context.root, products))) return result;
    logger.error(
      `This target's own command builds in ${products.to}, where Nx puts cached products back, so a later build could keep an old one. Make the command build in ${products.from}.`,
    );
    return { success: false };
  }
  try {
    await publishProducts(context.root, products);
  } catch (error) {
    logger.error((error as Error).message);
    return { success: false };
  }
  return result;
}
