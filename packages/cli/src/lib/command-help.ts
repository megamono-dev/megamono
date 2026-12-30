/**
 * What a command's help says. Plain help and `--help --json` both come from
 * these definitions, so they can't disagree.
 */
export interface CommandDefinition {
  readonly summary: string;
  /** One line for each way to write the command. */
  readonly usage: string;
  readonly arguments?: readonly ArgumentDefinition[];
  readonly options?: readonly OptionEntry[];
  readonly examples?: readonly string[];
  readonly exitCodes?: readonly CommandHelpExitCode[];
}

/** Commands by the words after `megamono`, such as `add app`. */
export type Commands = Readonly<Record<string, CommandDefinition>>;

/** An option, or several that share one line of plain help. */
export type OptionEntry = OptionDefinition | OptionGroup;

interface ValueFacts {
  readonly type: OptionType;
  /**
   * What the value looks like, such as `<path>`. In brackets, it can be left out.
   * Without this, an option shows its choices and an argument its name.
   */
  readonly value?: string;
  /** What you get without the option. A boolean is false unless this says so. */
  readonly default?: OptionValue;
  readonly choices?: readonly (string | number)[];
  readonly required?: boolean;
}

/** A value without a flag. They're in the order that you type them. */
export interface ArgumentDefinition extends ValueFacts {
  readonly name: string;
  readonly description: string;
}

interface OptionFacts extends ValueFacts {
  /** The flag as you type it. */
  readonly name: `--${string}`;
}

export interface OptionDefinition extends OptionFacts {
  readonly description: string;
  /** The option this one needs. An option that works with two has two entries. */
  readonly after?: `--${string}`;
}

export interface OptionGroup {
  /** How plain help writes them. */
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
  readonly schemaVersion: 1;
  readonly type: 'megamono.help';
  readonly name: string;
  readonly summary: string;
  readonly usage: string;
  readonly commands: readonly CommandHelpCommand[];
  readonly arguments: readonly CommandHelpValue[];
  readonly options: readonly CommandHelpValue[];
  readonly examples: readonly string[];
  readonly exitCodes: readonly CommandHelpExitCode[];
}

export interface CommandHelpCommand {
  readonly name: string;
  readonly summary: string;
}

/** An argument or an option. */
export interface CommandHelpValue {
  readonly name: string;
  readonly type: OptionType;
  readonly value: string | null;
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

const nameOf = (path: string) => (path ? `megamono ${path}` : 'megamono');

/** The paths of the commands right below one, in the order of their help. */
export const pathsBelow = (path: string, commands: Commands) =>
  Object.keys(commands).filter(
    (other) =>
      other && other === `${path} ${other.split(' ').at(-1)}`.trimStart(),
  );

function valueOf(entry: ArgumentDefinition | OptionFacts): string | null {
  if (entry.value !== undefined) return entry.value;
  if (!entry.name.startsWith('--')) return `<${entry.name}>`;
  return entry.choices?.join('|') ?? null;
}

const factsAbout = (
  entry: ArgumentDefinition | (OptionFacts & { readonly description: string }),
): CommandHelpValue => ({
  name: entry.name,
  type: entry.type,
  value: valueOf(entry),
  default: entry.default ?? (entry.type === 'boolean' ? false : null),
  choices: entry.choices ?? null,
  required: entry.required ?? false,
  description: entry.description,
});

/** The only place that decides the shape of the JSON. */
export function commandHelp(path: string, commands: Commands): CommandHelp {
  const definition = commands[path];
  const options = new Map<string, CommandHelpValue>();
  for (const option of (definition.options ?? []).flatMap(optionsIn)) {
    const earlier = options.get(option.name);
    const facts = factsAbout(option);
    options.set(option.name, {
      ...facts,
      description: earlier
        ? `${earlier.description}. ${facts.description}`
        : facts.description,
    });
  }
  return {
    schemaVersion: 1,
    type: 'megamono.help',
    name: nameOf(path),
    summary: definition.summary,
    usage: definition.usage,
    commands: pathsBelow(path, commands).map((below) => ({
      name: nameOf(below),
      summary: commands[below].summary,
    })),
    arguments: (definition.arguments ?? []).map(factsAbout),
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
  if ('options' in entry) return entry.syntax;
  const value = valueOf(entry);
  const written = !value
    ? ''
    : value.startsWith('[')
      ? `[=${value.slice(1)}`
      : // A shell would split it.
        `=${value === '<json>' ? `'${value}'` : value}`;
  return `${entry.after ? `${entry.after} ` : ''}${entry.name}${written}`;
}

/** The value of an argument, in brackets when it can be left out. */
const argumentSyntax = (entry: ArgumentDefinition) => {
  const value = valueOf(entry) ?? '';
  return entry.required ? value : `[${value.replace(/^<|>$/g, '')}]`;
};

/** What the name and the description don't say yet: `(default: pages)`. */
function factsOf(entry: ArgumentDefinition | OptionDefinition): string {
  const { choices, required, default: value } = entry;
  // An argument's brackets say whether it's required.
  const isOption = entry.name.startsWith('--');
  const said = `${isOption ? valueOf(entry) : ''} ${entry.description}`;
  const facts = [
    ...(isOption && required ? ['required'] : []),
    ...(choices?.some((choice) => !said.match(new RegExp(`\\b${choice}\\b`)))
      ? [`any of: ${choices.join(', ')}`]
      : []),
    ...(value === undefined ? [] : [`default: ${value}`]),
  ];
  return facts.length ? ` (${facts.join('; ')})` : '';
}

const argumentRows = (entries: readonly ArgumentDefinition[]) =>
  helpRows(
    entries.map((entry) => [
      argumentSyntax(entry),
      entry.description + factsOf(entry),
    ]),
  );

/** A command as a list shows it, such as `app [type]`. */
export function commandRow(
  path: string,
  commands: Commands,
): readonly [string, string] {
  const { arguments: takes = [], summary } = commands[path];
  return [
    [
      path,
      // The path of `add <module>` has its argument already.
      ...takes.map(argumentSyntax).filter((syntax) => !path.includes(syntax)),
    ].join(' '),
    summary,
  ];
}

/** The commands below one, for its plain help. */
export const commandsSection = (path: string, commands: Commands) =>
  `Commands:\n${helpRows(
    pathsBelow(path, commands).map((below) => {
      const [left, right] = commandRow(below, commands);
      return [left.slice(path.length).trimStart(), right];
    }),
  )}`;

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
      entry.description +
        (facts && !('options' in entry) ? factsOf(entry) : ''),
    ]),
    width,
  );

/** The parts of plain help that list facts, for the parts a command has. */
export function helpSections(
  { arguments: takes, options, exitCodes, examples }: CommandDefinition,
  { width }: { readonly width?: number } = {},
): string {
  return [
    ...(takes ? [`Arguments:\n${argumentRows(takes)}`] : []),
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

// Nx can exit successfully after displaying help without running a generator.
// Intercept valued flags too, before an add command can mistake that for a plan.
const help = /^(?:--help|-h)(?:=|$)/;
const asksForVersion = ([first]: readonly string[]) =>
  ['--version', '-v'].includes(first);

/** Whether these arguments ask for help, which never runs the command. */
export const asksForHelp = (args: readonly string[]) =>
  !asksForVersion(args) && args.some((arg) => help.test(arg));

/** Whether arguments that ask for help ask for it as JSON. */
export function asksForJsonHelp(args: readonly string[]): boolean {
  const end = args.indexOf('--');
  const own = end < 0 ? args : args.slice(0, end);
  return (own[0] === 'help' || asksForHelp(own)) && own.includes('--json');
}
