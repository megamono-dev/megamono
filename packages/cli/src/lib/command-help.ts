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
  readonly description: string;
  /**
   * How plain help writes it. An option that takes a value needs this, such as
   * `--only=<groups>`, unless its choices say enough: `--router=pages|app`.
   */
  readonly syntax?: string;
  /** The option this one needs. An option that works with two has two entries. */
  readonly after?: `--${string}`;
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

const optionsIn = (entry: OptionEntry) =>
  'options' in entry
    ? entry.options.map((option) => ({
        ...option,
        description: entry.description,
      }))
    : [
        {
          ...entry,
          description: entry.after
            ? `With ${entry.after}: ${entry.description}`
            : entry.description,
        },
      ];

/** The only place that decides the shape of the JSON. */
export function commandHelp(
  path: string,
  definition: CommandDefinition,
): CommandHelp {
  const options = new Map<string, CommandHelpOption>();
  for (const option of (definition.options ?? []).flatMap(optionsIn)) {
    const earlier = options.get(option.name);
    options.set(option.name, {
      name: option.name,
      type: option.type,
      default: option.default ?? (option.type === 'boolean' ? false : null),
      choices: option.choices ?? null,
      required: option.required ?? false,
      description: earlier
        ? `${earlier.description}. ${option.description}`
        : option.description,
    });
  }
  return {
    name: path ? `megamono ${path}` : 'megamono',
    summary: definition.summary,
    usage: definition.usage,
    options: [...options.values()],
    examples: definition.examples ?? [],
    exitCodes: definition.exitCodes ?? [],
  };
}

const INDENT = '  ';
const COLUMNS = 80;

function wrap(text: string, width: number): readonly string[] {
  const lines = [''];
  for (const word of text.split(' ')) {
    const line = lines[lines.length - 1];
    if (line && line.length + 1 + word.length > width) lines.push(word);
    else lines[lines.length - 1] = line ? `${line} ${word}` : word;
  }
  return lines;
}

/** Text of any length, in lines that fit a terminal. */
export const paragraph = (text: string) => wrap(text, COLUMNS).join('\n');

/** A two-column list. A long first column gets a line of its own. */
export function helpRows(
  rows: readonly (readonly [string, string])[],
  width = 21,
  columns = COLUMNS,
): string {
  const margin = INDENT + ' '.repeat(width);
  return rows
    .map(([left, right]) => {
      const start =
        left.length < width && !left.includes('\n')
          ? left.padEnd(width)
          : `${left.replaceAll('\n', `\n${INDENT}`)}\n${margin}`;
      return (
        INDENT +
        start +
        wrap(right, columns - margin.length).join(`\n${margin}`)
      );
    })
    .join('\n');
}

function syntaxOf(entry: OptionEntry): string {
  if (entry.syntax !== undefined) return entry.syntax;
  if ('options' in entry) return '';
  const syntax = entry.choices
    ? `${entry.name}=${entry.choices.join('|')}`
    : entry.name;
  return entry.after ? `${entry.after} ${syntax}` : syntax;
}

/** What the name and the description don't say yet: `(default: pages)`. */
function factsOf(entry: OptionEntry): string {
  if ('options' in entry) return '';
  const { choices, required, default: value } = entry;
  const said = `${syntaxOf(entry).slice(entry.name.length)} ${entry.description}`;
  const facts = [
    ...(required ? ['required'] : []),
    ...(choices?.some((choice) => !said.match(new RegExp(`\\b${choice}\\b`)))
      ? [`any of: ${choices.join(', ')}`]
      : []),
    ...(value === undefined ? [] : [`default: ${value}`]),
  ];
  return facts.length ? ` (${facts.join('; ')})` : '';
}

/** An overview leaves the facts to the command's own help. */
export const optionRows = (
  options: readonly OptionEntry[] = [],
  {
    width,
    facts = true,
  }: { readonly width?: number; readonly facts?: boolean } = {},
) =>
  helpRows(
    options.map((entry) => [
      syntaxOf(entry),
      entry.description + (facts ? factsOf(entry) : ''),
    ]),
    width,
  );

/** The parts of plain help that list facts, for the parts a command has. */
export function helpSections(
  { options, exitCodes, examples }: CommandDefinition,
  { width }: { readonly width?: number } = {},
): string {
  return [
    ...(options ? [`Options:\n${optionRows(options, { width })}`] : []),
    ...(exitCodes
      ? [
          `Exit codes:\n${helpRows(
            exitCodes.map(({ code, description }) => [`${code}`, description]),
            3,
          )}`,
        ]
      : []),
    ...(examples ? [`Examples:\n${exampleRows(examples)}`] : []),
  ].join('\n\n');
}

export const exampleRows = (examples: readonly string[] = []) =>
  examples.map((example) => INDENT + example).join('\n');

const help = ['--help', '-h'];
const asksForVersion = ([first]: readonly string[]) =>
  ['--version', '-v'].includes(first);

/** Whether these arguments ask for help, which never runs the command. */
export const asksForHelp = (args: readonly string[]) =>
  !asksForVersion(args) && help.some((flag) => args.includes(flag));

/** Whether these arguments ask for that help as JSON. */
export function asksForJsonHelp(args: readonly string[]): boolean {
  const end = args.indexOf('--');
  const own = end < 0 ? args : args.slice(0, end);
  return asksForHelp(own) && own.includes('--json');
}
