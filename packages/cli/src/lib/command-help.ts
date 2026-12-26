/**
 * What a command's help says. Plain help and `--help --json` both come from
 * these definitions, so they can't disagree.
 */
export interface CommandDefinition {
  readonly summary: string;
  /** One line for each way to write the command. */
  readonly usage: string;
  readonly options?: readonly OptionEntry[];
  readonly examples?: readonly string[];
  readonly exitCodes?: readonly CommandHelpExitCode[];
}

/** An option, or several that share one line of plain help. */
export type OptionEntry = OptionDefinition | OptionGroup;

interface OptionFacts {
  /** The flag as you type it. */
  readonly name: `--${string}`;
  readonly type: OptionType;
  /** What you get without the option. A boolean is false unless this says so. */
  readonly default?: OptionValue;
  readonly choices?: readonly (string | number)[];
  readonly required?: boolean;
}

export interface OptionDefinition extends OptionFacts {
  /** A line break only affects plain help. */
  readonly description: string;
  /** How plain help writes it, when that's more than the name: `--only=<groups>`. */
  readonly syntax?: string;
}

export interface OptionGroup {
  readonly syntax: string;
  readonly description: string;
  readonly options: readonly OptionFacts[];
}

/** The schemas of Megamono's generators use the same names. */
export type OptionType = 'boolean' | 'string' | 'number' | 'array';
export type OptionValue = boolean | string | number;

/**
 * What `megamono <command> --help --json` prints. Scripts and agents read it, so
 * change it together with `schemas/command-help.schema.json`.
 */
export interface CommandHelp {
  readonly name: string;
  readonly summary: string;
  readonly usage: string;
  readonly options: readonly CommandHelpOption[];
  readonly examples: readonly string[];
  readonly exitCodes: readonly CommandHelpExitCode[];
}

export interface CommandHelpOption {
  readonly name: string;
  readonly type: OptionType;
  readonly default: OptionValue | null;
  readonly choices: readonly (string | number)[] | null;
  readonly required: boolean;
  readonly description: string;
}

export interface CommandHelpExitCode {
  readonly code: number;
  readonly description: string;
}

const oneLine = (text: string) => text.replace(/\s*\n\s*/g, ' ');

/** The only place that decides the shape of the JSON. */
export function commandHelp(
  path: string,
  definition: CommandDefinition,
): CommandHelp {
  return {
    name: path ? `megamono ${path}` : 'megamono',
    summary: definition.summary,
    usage: definition.usage,
    options: (definition.options ?? []).flatMap((entry) => {
      const description = oneLine(entry.description);
      return ('options' in entry ? entry.options : [entry]).map((option) => ({
        name: option.name,
        type: option.type,
        default: option.default ?? (option.type === 'boolean' ? false : null),
        choices: option.choices ?? null,
        required: option.required ?? false,
        description,
      }));
    }),
    examples: definition.examples ?? [],
    exitCodes: (definition.exitCodes ?? []).map(({ code, description }) => ({
      code,
      description: oneLine(description),
    })),
  };
}

const INDENT = '  ';

/** A two-column list. A long first column gets a line of its own. */
export function helpRows(
  rows: readonly (readonly [string, string])[],
  width = 21,
): string {
  const margin = INDENT + ' '.repeat(width);
  return rows
    .map(([left, right]) => {
      const start =
        left.length < width && !left.includes('\n')
          ? left.padEnd(width)
          : `${left.replaceAll('\n', `\n${INDENT}`)}\n${margin}`;
      return INDENT + start + right.replaceAll('\n', `\n${margin}`);
    })
    .join('\n');
}

export const optionRows = (
  options: readonly OptionEntry[] = [],
  width?: number,
) =>
  helpRows(
    options.map((entry) => [
      entry.syntax ?? ('name' in entry ? entry.name : ''),
      entry.description,
    ]),
    width,
  );

export const exitCodeRows = (exitCodes: readonly CommandHelpExitCode[] = []) =>
  helpRows(
    exitCodes.map(({ code, description }) => [`${code}`, description]),
    3,
  );

export const exampleRows = (examples: readonly string[] = []) =>
  examples.map((example) => INDENT + example).join('\n');

/** Whether these arguments ask for a command's help as JSON. */
export function asksForJsonHelp(args: readonly string[]): boolean {
  const end = args.indexOf('--');
  const own = end < 0 ? args : args.slice(0, end);
  return (
    own.includes('--json') &&
    (own.includes('--help') || own.includes('-h')) &&
    !['--version', '-v'].includes(own[0])
  );
}
