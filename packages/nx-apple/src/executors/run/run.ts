import { logger, type ExecutorContext } from '@nx/devkit';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { movesProducts } from '../../lib/products';
import { buildAndPublish } from '../../lib/outputs';
import type { PublishedProducts } from '../../lib/publish';

/** The options of nx:run-commands, and where the products go. */
export interface AppleRunOptions {
  products: PublishedProducts;
  command?: string | string[];
  commands?: unknown[];
  args?: string | string[];
  __unparsed__?: string[];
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

const unquoted = (value: unknown) =>
  (JSON.stringify(value) ?? '').replace(/['"\\]/g, '');

export default async function appleRunExecutor(
  { products, ...options }: AppleRunOptions,
  context: ExecutorContext,
  run: RunCommands = runCommands(),
): Promise<{ success: boolean }> {
  const args = [options.args ?? [], options.__unparsed__ ?? []]
    .flat()
    .flatMap((words) => words.split(/\s+/));
  const command = unquoted([options.command, options.commands]);
  const isOwn = !command.includes(unquoted(products.from).trim());
  const moved = isOwn ? 'its own command' : movesProducts(args);
  const configuration = args
    .filter((_, index) => /^(-c|--configuration)$/.test(args[index - 1] ?? ''))
    .at(-1);
  if (isOwn && command.includes(unquoted(products.to))) {
    logger.error(
      `This target's own command builds in ${products.to}, where Nx puts cached products back, so a later build could keep an old one. Make it build in ${products.from}.`,
    );
    return { success: false };
  }
  return buildAndPublish(
    context,
    products.from,
    products,
    () => run(options, context),
    moved,
    configuration === 'release' ? 'release' : 'debug',
  );
}
