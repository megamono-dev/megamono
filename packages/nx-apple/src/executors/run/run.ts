import { logger, type ExecutorContext } from '@nx/devkit';
import { join } from 'node:path';
import { nxRequire } from '../../lib/nx-require';
import { buildAndPublish } from '../../lib/outputs';
import {
  isFromSwift,
  movesProducts,
  swiftBuilds,
  swiftConfiguration,
  swiftFolder,
} from '../../lib/products';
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
  const { require, folder } = nxRequire();
  const { executors } = require('./executors.json') as {
    executors: Record<string, { implementation: string }>;
  };
  return (
    require(join(folder, executors['run-commands'].implementation)) as {
      default: RunCommands;
    }
  ).default;
}

/** The options that nx:run-commands doesn't pass on to the command. */
const KNOWN = new Set([
  ...['command', 'commands', 'args', '__unparsed__', 'forwardAllArgs', 'cwd'],
  ...['env', 'envFile', 'color', 'no-color', 'parallel', 'no-parallel'],
  ...['readyWhen', 'usePty', 'streamOutput', 'verbose', 'tty', 'products'],
]);

/** Everything that nx:run-commands adds to the command. */
function addedWords(
  options: Partial<AppleRunOptions>,
  { target, configurationName = '' }: ExecutorContext,
): string[] {
  const typed: string[] = options.__unparsed__ ?? [];
  // What someone typed is in the options too, but not always by its own name.
  const own = typed.length
    ? { ...target?.options, ...target?.configurations?.[configurationName] }
    : options;
  return [
    ...Object.entries(own)
      .filter(([key]) => !KNOWN.has(key))
      .map(([key, value]) => `--${key}=${value}`),
    ...[options.args ?? []].flat(),
    // Nx takes these for itself, as in `--args="-c release"`.
    ...typed.filter((word) => !/^--(?:args|verbose)=/.test(word)),
  ].flatMap((words) => words.split(/\s+/).filter(Boolean));
}

const unquoted = (value: unknown) =>
  (JSON.stringify(value) ?? '').replace(/['"\\]/g, '');

export default async function appleRunExecutor(
  { products, ...options }: AppleRunOptions,
  context: ExecutorContext,
  run: RunCommands = runCommands(),
): Promise<{ success: boolean }> {
  const args = addedWords(options, context);
  const command = unquoted([options.command, options.commands]);
  const isOwn = !command.includes(unquoted(products.from).trim());
  const swift = isFromSwift(products) ? swiftConfiguration(args) : undefined;
  const added = swift ? swift.unclear : movesProducts(args);
  const unknown =
    products.unknown ??
    (isOwn
      ? 'it has its own command'
      : added
        ? `\`${added}\` can change what's built or where`
        : // Nx leaves them out of the command then.
          options.forwardAllArgs === false && args.length > 0
          ? '`forwardAllArgs` is false'
          : undefined);
  if (isOwn && command.includes(unquoted(products.to))) {
    logger.error(
      `This target's own command builds in ${products.to}, where Nx puts cached products back, so a later build could keep an old one. Make it build in ${products.from}.`,
    );
    return { success: false };
  }
  const folder =
    swift && options.forwardAllArgs !== false ? swiftFolder(args) : undefined;
  // Otherwise something else is unclear too, such as a command of your own.
  const isArgument =
    swift?.unclear !== undefined &&
    (products.unknown ?? unknown)?.includes(`\`${swift.unclear}\``);
  return buildAndPublish(
    context,
    products.from,
    products,
    () => run(options, context),
    {
      unknown,
      configuration: swift?.configuration,
      elsewhere: isOwn
        ? 'where your own command puts them'
        : folder && `in ${folder}`,
      sure: isArgument ? swiftBuilds(args, products.files) : [],
    },
  );
}
