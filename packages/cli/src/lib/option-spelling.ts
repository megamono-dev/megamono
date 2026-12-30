interface Option {
  readonly name: string;
  readonly type: string;
  readonly default?: unknown;
}

export const camelOption = (name: string) =>
  name.slice(0, 2) +
  name
    .slice(2)
    .replace(/-([a-z])/g, (_, letter: string) => letter.toUpperCase());

export class InvalidBoolean extends Error {}

/** Keep every token after the option terminator out of preflight decisions. */
export function splitArguments(argv: readonly string[]) {
  const end = argv.indexOf('--');
  return end < 0
    ? { options: argv, literal: [] }
    : { options: argv.slice(0, end), literal: argv.slice(end) };
}

/**
 * Normalize only options declared for this command. A value may contain
 * spaces, equals signs or more options. Leave it and everything after -- alone.
 */
export function normalizeOptions(
  args: readonly string[],
  options: readonly Option[],
  booleans: 'flags' | 'values',
  preserveDisabled: readonly string[] = [],
): string[] {
  const aliases = new Map<string, { option: Option; negative: boolean }>();
  for (const option of options) {
    const { name, type } = option;
    const multiWord = name.slice(2).includes('-');
    // A default-on switch such as interactive also has a multi-word negative.
    if (!multiWord && option.default !== true) continue;
    const key = camelOption(name);
    if (multiWord)
      for (const spelling of [name, key])
        aliases.set(spelling, { option, negative: false });
    // --no-docs is itself an option. Nx uses it to turn off docs.
    if (type === 'boolean' && !name.startsWith('--no-')) {
      const negative = `--no-${name.slice(2)}`;
      for (const spelling of [
        negative,
        camelOption(negative),
        `--no-${key.slice(2)}`,
      ])
        aliases.set(spelling, { option, negative: true });
    }
  }

  const result: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const token = args[i];
    if (token === '--') return [...result, ...args.slice(i)];
    const split = token.indexOf('=');
    const match = aliases.get(split < 0 ? token : token.slice(0, split));
    if (!match) {
      result.push(token);
      continue;
    }
    const {
      option: { name, type },
      negative,
    } = match;
    const next = args[i + 1];
    const value = split < 0 ? undefined : token.slice(split + 1);
    if (type !== 'boolean') {
      // Keep a missing value missing so the command reports it as usual.
      const separate = next !== undefined && !next.startsWith('-');
      const text = value ?? (separate ? args[++i] : undefined);
      result.push(text === undefined ? name : `${name}=${text}`);
      continue;
    }

    const explicit =
      value ?? (next === 'true' || next === 'false' ? args[++i] : 'true');
    if (explicit !== 'true' && explicit !== 'false') {
      // A flag-only parser reports its own structured usage errors. For
      // forwarded arguments, fail before planning or installing anything.
      if (booleans === 'flags') {
        result.push(`${name}=${explicit}`);
        continue;
      }
      throw new InvalidBoolean(`${name} must be true or false.`);
    }
    // A second value must not change the meaning of a forwarded flag
    // after its explicit true is reduced to a presence-only switch.
    if (
      booleans === 'values' &&
      (args[i + 1] === 'true' || args[i + 1] === 'false')
    )
      throw new InvalidBoolean(`${name} takes only one boolean value.`);
    const enabled = (explicit === 'true') !== negative;
    if (booleans === 'flags' && !preserveDisabled.includes(name)) {
      // Presence-only switches are off by default. The last value wins.
      const previous = result.indexOf(name);
      if (previous >= 0) result.splice(previous, 1);
      if (enabled) result.push(name);
    } else {
      // Keep explicit exclusions and conflicting preview switches observable.
      result.push(enabled ? name : `${name}=false`);
    }
  }
  return result;
}
