import {
  ADD_MODULES,
  COMMANDS,
  commandName,
  subcommandName,
  type CommandPath,
} from './commands.js';
import { camelOption, normalizeOptions } from './option-spelling.js';

const optionsFor = (path: CommandPath) =>
  (COMMANDS[path].options ?? []).flatMap((entry) =>
    'options' in entry ? entry.options : [entry],
  );

/** Use the same definition for aliases, grouped options and help. */
export function cliOptions(args: readonly string[]): readonly string[] {
  const command = commandName(args[0]);
  if (!command) return args;
  const below = subcommandName(command, args[1]);
  const path =
    command === 'add' && ADD_MODULES.some((name) => name === args[1])
      ? 'add <module>'
      : below
        ? (`${command} ${below}` as CommandPath)
        : command;
  const options = optionsFor(path);
  const flags =
    command === 'worktree' ||
    command === 'cache' ||
    command === 'feedback' ||
    path === 'add springbar' ||
    path === 'tidy';
  return normalizeOptions(args, options, flags ? 'flags' : 'values', [
    '--stale-outputs',
    '--dry-run',
  ]);
}

/**
 * Nx consumes some dashed options before the generator or executor sees them.
 * Keep Nx's own --dry-run switch and the negation in --no-docs.
 */
export function nxOptions(
  path: CommandPath,
  args: readonly string[],
): string[] {
  const names = new Set<string>(optionsFor(path).map(({ name }) => name));
  const end = args.indexOf('--');
  return args.map((token, index) => {
    if (end >= 0 && index >= end) return token;
    const [name] = token.split('=', 1);
    if (!names.has(name) || name.slice(2) === 'dry-run') return token;
    if (name.slice(2).startsWith('no-'))
      return token.endsWith('=false') ? `--${name.slice(5)}=true` : token;
    return camelOption(name) + token.slice(name.length);
  });
}

/**
 * With a separator, Nx run reads executor overrides only after it. Keep
 * runner options such as --skip-nx-cache in front of the separator and
 * move just this command's executor options and their values behind it.
 */
export function executorOptions(
  path:
    'health' | 'verify runtime' | 'verify dependencies' | 'verify container',
  args: readonly string[],
  literal: readonly string[],
  required: readonly string[] = [],
): string[] {
  const mapped = nxOptions(path, args);
  if (!literal.length) return [...required, ...mapped];

  const options = new Map(
    optionsFor(path).map((option) => [option.name as string, option.type]),
  );
  const runner: string[] = [];
  const overrides = [...required];
  for (let i = 0; i < args.length; i++) {
    const token = args[i];
    const type = options.get(token.split('=', 1)[0]);
    if (!type) {
      runner.push(mapped[i]);
      continue;
    }
    overrides.push(mapped[i]);
    const next = args[i + 1];
    if (
      !token.includes('=') &&
      next !== undefined &&
      !next.startsWith('-') &&
      (type !== 'boolean' || next === 'true' || next === 'false')
    )
      overrides.push(mapped[++i]);
  }
  return [...runner, '--', ...overrides, ...literal.slice(1)];
}
