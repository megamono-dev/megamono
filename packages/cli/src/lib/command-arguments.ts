import type { CommandDefinition, OptionDefinition } from './command-help.js';

export interface CommandArguments {
  /** The options without a value that were given. */
  readonly flags: ReadonlySet<string>;
  /** Explicit exclusions, distinct from omitted selectors. */
  readonly disabled: ReadonlySet<string>;
  readonly values: Readonly<Record<string, string>>;
  /** What was typed without a flag, in order. */
  readonly words: readonly string[];
}

/**
 * Read a command's arguments with the definition that its help comes from, so
 * the two can't disagree. Gives what's wrong with them when they don't fit.
 */
export function commandArguments(
  name: string,
  definition: CommandDefinition,
  args: readonly string[],
): CommandArguments | { readonly invalid: string } {
  const options = new Map(
    (definition.options ?? [])
      .filter((entry): entry is OptionDefinition => 'name' in entry)
      .map((option) => [option.name as string, option]),
  );
  const flags = new Set<string>();
  const disabled = new Set<string>();
  const values: Record<string, string> = {};
  const words: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index];
    if (!argument.startsWith('-')) {
      if (!argument || words.length === (definition.arguments?.length ?? 0))
        return {
          invalid: `megamono ${name} doesn't take ${argument || 'an empty name'}.`,
        };
      words.push(argument);
      continue;
    }
    const equals = argument.indexOf('=');
    const flag = equals < 0 ? argument : argument.slice(0, equals);
    const option = options.get(flag);
    if (!option) return { invalid: `megamono ${name} doesn't take ${flag}.` };
    if (option.type === 'boolean') {
      if (equals >= 0) {
        if (
          flag.slice(2).includes('-') &&
          argument.slice(equals + 1) === 'false'
        ) {
          flags.delete(flag);
          disabled.add(flag);
          continue;
        }
        return { invalid: `${flag} takes no value.` };
      }
      disabled.delete(flag);
      flags.add(flag);
      continue;
    }
    const value = equals < 0 ? args[++index] : argument.slice(equals + 1);
    if (!value || (equals < 0 && value.startsWith('-')))
      return { invalid: `${flag} needs a value: ${flag}=${option.value}.` };
    if (Object.hasOwn(values, flag))
      return { invalid: `${flag} can only be given once.` };
    if (option.type === 'number' && !/^\d+$/.test(value))
      return { invalid: `${flag} takes a whole number.` };
    values[flag] = value;
  }
  const missing = definition.arguments?.find(
    ({ required }, index) => required && words[index] === undefined,
  );
  return missing
    ? { invalid: `megamono ${name} needs a ${missing.name}.` }
    : { flags, disabled, values, words };
}
