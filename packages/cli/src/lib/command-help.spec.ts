import { readdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { runMegamonoCli } from './cli.js';
import { commandHelp, type CommandHelp } from './command-help.js';
import { COMMANDS } from './commands.js';

type Path = keyof typeof COMMANDS;
const PATHS = Object.keys(COMMANDS) as Path[];
const helpFor = (path: Path) => commandHelp(path, COMMANDS[path]);

async function run(...args: readonly string[]) {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const unexpected = () => {
    throw new Error('Help must not run or ask anything.');
  };
  const { exitCode } = await runMegamonoCli(args, {
    cwd: tmpdir(),
    version: '0.0.1',
    stdout: (message) => stdout.push(message),
    stderr: (message) => stderr.push(message),
    runCommand: unexpected,
    workspaceMutationState: unexpected,
    activeToolchainState: unexpected,
  });
  return { exitCode, stdout: stdout.join('\n'), stderr: stderr.join('\n') };
}

/** The words that name a command. Any module name gets the shared help. */
const wordsOf = (path: Path) =>
  path.replace('<module>', 'docs').split(' ').filter(Boolean);
const page = async (path: Path) =>
  (await run(...wordsOf(path), '--help')).stdout;
const flat = (text: string) => text.replace(/\s+/g, ' ');
const flagsIn = (text: string) =>
  new Set(text.match(/(?<![\w-])--[a-zA-Z][a-zA-Z-]*/g) ?? []);
const optionNames = (paths: readonly Path[]) =>
  new Set(
    paths.flatMap((path) => helpFor(path).options.map(({ name }) => name)),
  );

/** An example's command: the longest one that its words start with. */
const commandOf = (example: string) =>
  PATHS.filter((path) => `${example} `.startsWith(`megamono ${path} `))
    .sort((left, right) => right.length - left.length)
    .at(0);

describe('--help --json', () => {
  it.each(PATHS)(
    'prints the help of `megamono %s`, and nothing else',
    async (path) => {
      const result = await run(...wordsOf(path), '--help', '--json');
      expect(result).toMatchObject({ exitCode: 0, stderr: '' });
      expect(JSON.parse(result.stdout)).toEqual(helpFor(path));
      expect(helpFor(path)).toMatchSnapshot();
    },
  );

  it.each([
    [['--json', '--help'], 'megamono'],
    [['-h', '--json'], 'megamono'],
    [['--help', '--json', 'tidy'], 'megamono'],
    [['tidy', '--json', '--help'], 'megamono tidy'],
    [['--json', 'tidy', '-h'], 'megamono tidy'],
    [['tidy', '--only=docs', '--help', '--json'], 'megamono tidy'],
    [['add', '--help', 'app', '--json'], 'megamono add'],
    [['add', 'app', 'web', '--help', '--json'], 'megamono add app'],
    [['add', 'ci', '--json', '--help'], 'megamono add <module>'],
    [
      ['verify', 'runtime', 'api', '--help', '--json'],
      'megamono verify runtime',
    ],
    [['generate', 'app', '--help', '--json'], 'megamono generate'],
  ])('%j is about %s', async (args, name) => {
    const { exitCode, stdout } = await run(...args);
    expect(exitCode).toBe(0);
    expect(JSON.parse(stdout)).toMatchObject({ name });
  });

  it.each([
    ['nope', 'Unknown command nope.'],
    ['add nope', 'Unknown command add nope.'],
    ['auth nope', 'Unknown command auth nope.'],
    ['verify nope', 'Unknown command verify nope.'],
    ['diagnostics nope', 'Unknown command diagnostics nope.'],
  ])('refuses %s on stderr with exit code 2', async (words, message) => {
    const result = await run(...words.split(' '), '--help', '--json');
    expect(result).toMatchObject({ exitCode: 2, stdout: '' });
    expect(result.stderr).toContain(message);
  });

  it('leaves the version, and what comes after --, alone', async () => {
    expect(
      JSON.parse((await run('--version', '--json', '--help')).stdout),
    ).toMatchObject({ package: '@megamono/cli', version: '0.0.1' });
    expect((await run('init', '--help', '--', '--json')).stdout).toMatch(
      /^Usage: megamono init/,
    );
  });

  it('describes every option', () => {
    const undescribed = PATHS.flatMap((path) =>
      (COMMANDS[path].options ?? [])
        .filter((entry) => !entry.description?.trim())
        .map((entry) => `${path} ${JSON.stringify(entry)}`),
    );
    expect(undescribed).toEqual([]);
  });

  it('has the shape that the schema publishes', () => {
    const read = (path: string) =>
      JSON.parse(readFileSync(join(__dirname, '../..', path), 'utf8'));
    const schema = read('schemas/command-help.schema.json');
    // The plugin's tests already use this validator.
    const { default: Ajv } = createRequire(
      join(__dirname, '../../../plugin/package.json'),
    )('ajv/dist/2020');
    const validate = new Ajv({ allowUnionTypes: true }).compile(schema);
    for (const path of PATHS)
      expect(validate(helpFor(path)), JSON.stringify(validate.errors)).toBe(
        true,
      );

    const [option] = helpFor('tidy').options;
    for (const options of [
      [{ ...option, description: undefined }],
      [{ ...option, description: '' }],
    ])
      expect(
        validate(JSON.parse(JSON.stringify({ ...helpFor('tidy'), options }))),
      ).toBe(false);

    const { exports, files } = read('package.json');
    expect(exports['./schemas/command-help.schema.json']).toBe(
      './schemas/command-help.schema.json',
    );
    expect(files).toContain('schemas');
  });
});

/** The lines under a heading. */
const linesOf = (text: string, heading: string) =>
  text.split(`\n${heading}:\n`).at(1)?.split('\n\n')[0].split('\n') ?? [];

/** The rows under a heading, as pairs of what's left and right. */
function rowsOf(text: string, heading: string): [string, string][] {
  const rows: [string, string][] = [];
  for (const line of linesOf(text, heading)) {
    const [, left, right = ''] =
      line.match(/^ {2}(\S.*?)(?:(?: {2,}| (?=[A-Z]))(\S.*))?$/) ?? [];
    const last = rows.at(-1);
    if (left === undefined && last)
      last[1] = `${last[1]} ${line.trim()}`.trim();
    // Options that share a description have a line each, before it.
    else if (last && !last[1])
      rows.splice(-1, 1, [`${last[0]} ${left}`, right]);
    else rows.push([left, right]);
  }
  return rows;
}

/** What a row of options says, read back from the text alone. */
function optionsOf(rows: readonly [string, string][]): CommandHelp['options'] {
  const options = new Map<string, CommandHelp['options'][number]>();
  for (const [syntax, text] of rows) {
    const [, words, facts = ''] =
      text.match(/^(.*?)(?: \(((?:required|any of: |default: ).*)\))?$/) ?? [];
    const fact = (name: string) =>
      facts
        .split('; ')
        .find((entry) => entry.startsWith(name))
        ?.slice(name.length)
        .trim();
    const flags = syntax.split(/ (?=--)|\|(?=--)/);
    // `--version --json` is about --json, once --version has a row of its own.
    const after = options.has(flags[0]) ? flags.shift() : undefined;
    const shared = syntax.includes('|--') ? flags.at(-1)?.split('=')[1] : '';
    for (const flag of flags) {
      const [, name, own] = flag.match(/^(--[a-zA-Z-]+)\[?=?(.*?)\]?$/) ?? [];
      const value = own || shared;
      const listed = words.match(/\w+(?:, \w+)+, (?:or|and) \w+/)?.[0];
      const choices = !value
        ? null
        : !/[<']/.test(value)
          ? value
              .split(/[|,]/)
              .map((it) => (/^\d+$/.test(it) ? Number(it) : it))
          : (fact('any of:')?.split(', ') ??
            (value === '<groups>' && listed
              ? listed.split(/, (?:or |and )?/)
              : null));
      const type = !value
        ? 'boolean'
        : /^<\w+s>$|,/.test(value)
          ? 'array'
          : value === '<number>' || /^\d/.test(value)
            ? 'number'
            : 'string';
      const written = fact('default:');
      const description = after ? `With ${after}: ${words}` : words;
      const earlier = options.get(name);
      options.set(name, {
        name,
        type,
        default: type === 'boolean' ? written === 'true' : (written ?? null),
        choices,
        required: facts.split('; ').includes('required'),
        description: earlier
          ? `${earlier.description}. ${description}`
          : description,
      } as CommandHelp['options'][number]);
    }
  }
  return [...options.values()];
}

/** Every field of a command's help, read back from its own page alone. */
function readBack(path: Path, text: string): CommandHelp {
  const [usage, summary] = text.split('\n\n');
  return {
    name: path ? `megamono ${path}` : 'megamono',
    summary: flat(summary).replace(/\.$/, ''),
    usage: usage
      .replace('Usage: ', '')
      .replace(/\n +(?=\[)/g, ' ')
      .replace(/\n +/g, '\n'),
    options: optionsOf(rowsOf(text, path ? 'Options' : 'Global options')),
    examples: linesOf(text, 'Examples').map((line) => line.trim()),
    exitCodes: rowsOf(text, 'Exit codes').map(([code, description]) => ({
      code: Number(code),
      description,
    })),
  };
}

describe('plain help', () => {
  it.each(PATHS)('`megamono %s` prints this', async (path) => {
    expect(await page(path)).toMatchSnapshot();
  });

  it.each(PATHS)(
    '`megamono %s` says what the JSON says, field for field',
    async (path) => {
      expect(readBack(path, await page(path))).toEqual(helpFor(path));
    },
  );

  it('differs from the JSON when only one of them says something', async () => {
    const text = await page('verify container');
    const same = helpFor('verify container');
    expect(readBack('verify container', text)).toEqual(same);
    for (const [said, instead] of [
      ['Also run docker build', ''],
      ['Also run docker build', 'Also run docker build now'],
      [' (default: Dockerfile)', ''],
      ['  --smoke              Also run docker build\n', ''],
      ['  --smoke  ', '  --smoke              Try it\n  --new    '],
      ['  2  It takes no arguments', '  2  It takes no argument'],
      ['  0  Nothing needs fixing\n', ''],
      ['  megamono verify container --dockerfile=apps/api/Dockerfile\n', ''],
      ["Check a Dockerfile's dependency inputs.", 'Check a Dockerfile.'],
    ]) {
      expect(text).toContain(said);
      const changed = text.replace(said, instead);
      expect(
        readBack('verify container', changed),
        `${said} -> ${instead}`,
      ).not.toEqual(same);
    }
  });

  it('gives the same facts on the pages that list options of others', async () => {
    for (const [on, heading, about] of [
      ['', 'Init-only options', 'init'],
      ['auth', 'Options of auth login', 'auth login'],
      ['add', 'Integration options', 'add integration'],
    ] as const) {
      const rows = optionsOf(rowsOf(await page(on), heading));
      expect(rows.length).toBeGreaterThan(1);
      for (const { name, type, choices, description } of rows)
        expect(helpFor(about).options).toContainEqual(
          expect.objectContaining({ name, type, choices, description }),
        );
    }
  });

  it.each(PATHS)(
    '`megamono %s` names no option without help for it',
    async (path) => {
      // A page can also be about the commands below it.
      const names = optionNames(
        PATHS.filter((other) => !other || !path || other.startsWith(path)),
      );
      expect(
        [...flagsIn(await page(path))].filter((flag) => !names.has(flag)),
      ).toEqual([]);
    },
  );

  it.each(PATHS)(
    '`megamono %s` keeps its lists to 80 columns',
    async (path) => {
      const lists = (await page(path)).match(
        /^(?:.*[Oo]ptions(?: of [a-z ]+)?|Exit codes):\n(?: .*\n?)*/gm,
      );
      // An example has to stay on one line to be copied.
      for (const line of (lists ?? []).join('\n').split('\n'))
        expect(line.length, line).toBeLessThanOrEqual(80);
    },
  );

  it.each([
    ['--help', ''],
    ['-h', ''],
    ['--help tidy', ''],
    ['help', ''],
    ['help tidy', 'tidy'],
    ['help tidy --json', 'tidy'],
    ['help add app', 'add app'],
    ['help database', 'add database'],
    ['help feature', 'add feature'],
    ['verify runtime --help', 'verify runtime'],
    ['verify runtime api -h', 'verify runtime'],
    ['auth login --help', 'auth login'],
    ['auth login --service-url=nope --help', 'auth login'],
    ['add database primary --adapter=prisma --yes --help', 'add database'],
    ['add ci --yes --help', 'add <module>'],
    ['health --profile=ci --help', 'health'],
    ['generate --name=api --help', 'generate'],
    ['feedback --submit --help', 'feedback'],
  ] as const)(
    '`megamono %s` prints help and does nothing',
    async (args, path) => {
      expect(await run(...args.split(' '))).toEqual({
        exitCode: 0,
        stdout: await page(path),
        stderr: '',
      });
    },
  );

  it.each([
    ['nope --help', 'Unknown command nope.'],
    ['add nope --help', 'Unknown command add nope.'],
    ['verify nope --help', 'Unknown command verify nope.'],
    ['help nope', 'Unknown help topic nope.'],
    // Names that every object has.
    ['help constructor', 'Unknown help topic constructor.'],
    ['help toString', 'Unknown help topic toString.'],
    ['toString --help', 'Unknown command toString.'],
    ['add constructor --help', 'Unknown command add constructor.'],
  ])('`megamono %s` exits 2', async (args, message) => {
    const result = await run(...args.split(' '));
    expect(result).toMatchObject({ exitCode: 2, stdout: '' });
    expect(result.stderr).toContain(message);
  });

  it('names the generator that you ask about', async () => {
    const text = await page('generate');
    expect(text).toContain('@megamono/plugin:<name> --help');
    for (const args of ['generate app --help', 'help generate app'])
      expect((await run(...args.split(' '))).stdout).toBe(
        text.replace('plugin:<name>', 'plugin:app'),
      );
    // It's for people to paste, so nothing but a name goes in.
    expect((await run('generate', '$(id)', '--help')).stdout).toBe(text);
  });

  it('list every command on the first page', async () => {
    const [, commands] = (await page('')).split(/Commands:\n|\n\nGlobal/);
    const listed = new Set(commands.match(/(?<=^ {2})[a-z]+/gm));
    const all = new Set(
      PATHS.filter(Boolean).map((path) => path.split(' ')[0]),
    );
    expect([...listed].sort()).toEqual([...all].sort());
  });

  it('only use documented options in examples', () => {
    for (const path of PATHS)
      for (const example of helpFor(path).examples) {
        const command = commandOf(
          example.replace(/ add (docs|ci)\b/, ' add <module>'),
        );
        for (const flag of flagsIn(example))
          expect(optionNames([command as Path]), example).toContain(flag);
      }
  });
});

describe('the definitions and the code', () => {
  const source = readdirSync(__dirname)
    .filter((file) => file.endsWith('.ts') && !file.endsWith('.spec.ts'))
    .map((file) => readFileSync(join(__dirname, file), 'utf8'))
    .join('\n');

  /** Options that Megamono passes to Git, a package manager or its own plugin. */
  const PASSED_ON = new Set(
    `--dev --exact --exclude-standard --full-name --get --ignore-scripts
     --is-inside-work-tree --localPackages --name-only --no-audit --no-frozen-lockfile
     --no-fund --no-package-lock --no-pure --others --planOnly --porcelain --quiet
     --root --save-dev --save-exact --short --show-prefix --symref --type
     --untracked-files`.split(/\s+/),
  );
  /** Other ways to write an option that has help. */
  const SPELLINGS: Readonly<Record<string, string>> = {
    '--dryRun': '--dry-run',
    '--no-interactive': '--interactive',
    // `--playstack-${kind}`
    '--playstack-': '--playstack-web',
  };

  // command-options.spec.ts checks each command on its own.
  it('has help for every option that the code reads', () => {
    const documented = optionNames(PATHS);
    const read = [...source.matchAll(/['"`](--[a-zA-Z][a-zA-Z-]*)/g)]
      .map(([, flag]) => SPELLINGS[flag] ?? flag)
      .filter((flag) => !PASSED_ON.has(flag));
    expect(read.length).toBeGreaterThan(50);
    expect([...new Set(read)].filter((flag) => !documented.has(flag))).toEqual(
      [],
    );
  });

  it('has help for every command that the code runs', () => {
    // `command` and `target` can only be compared with a defined name. This
    // catches a comparison with the word itself, which compiles either way.
    const compared = [
      ...source.matchAll(
        /\b(?:args\[\d\]|action|subject|word|below) [!=]== '([a-z][\w-]*)'/g,
      ),
    ].map(([, word]) => word);
    const words = new Set(PATHS.flatMap((path) => path.split(' ')));
    expect(compared.filter((word) => !words.has(word))).toEqual([]);
  });

  /** Where the options that a command passes on are defined. */
  const PLUGIN = join(__dirname, '../../../plugin/src');
  const SPRINGBAR_AND_PLAYSTACK = [
    '--springbar',
    '--springbar-candidates',
    '--playstack',
    '--playstack-packages',
    '--playstack-web',
    '--playstack-api',
  ];
  const FORWARDED: Partial<
    Record<Path, { readonly schema: string; readonly own?: readonly string[] }>
  > = {
    init: {
      schema: 'generators/workspace-init',
      own: SPRINGBAR_AND_PLAYSTACK,
    },
    adopt: {
      schema: 'generators/workspace-init',
      own: [...SPRINGBAR_AND_PLAYSTACK, '--write', '--artifact-manifest'],
    },
    'add app': { schema: 'generators/app', own: ['--local-packages'] },
    // The name is required, but it's usually the first argument.
    'add library': { schema: 'generators/library', own: ['--name'] },
    'add feature': { schema: 'generators/feature', own: ['--name'] },
    'add database': { schema: 'generators/database' },
    'add integration': {
      schema: 'generators/playstack-integrate',
      own: ['--artifact-manifest'],
    },
    'add <module>': { schema: 'generators/workspace-init' },
    health: { schema: 'executors/check' },
    // Nx takes --dry-run for itself.
    tidy: { schema: 'generators/tidy', own: ['--dry-run'] },
    'verify runtime': {
      schema: 'executors/verify-runtime',
      own: ['--artifact-manifest'],
    },
    'verify dependencies': {
      schema: 'executors/verify-workspace-dependencies',
      own: ['--artifact-manifest'],
    },
    'verify container': {
      schema: 'executors/verify-container',
      own: ['--artifact-manifest'],
    },
  };

  it.each(Object.entries(FORWARDED))(
    '`megamono %s` only documents options that the plugin takes',
    (path, { schema, own = [] }) => {
      const { properties, required = [] } = JSON.parse(
        readFileSync(join(PLUGIN, schema, 'schema.json'), 'utf8'),
      );
      for (const option of helpFor(path as Path).options) {
        if (own.includes(option.name)) continue;
        const off = option.name.startsWith('--no-');
        const key = option.name
          .replace(/^--(no-)?/, '')
          .replace(/-([a-z])/g, (_, letter: string) => letter.toUpperCase());
        const property = properties[key];
        expect(property, `${option.name} in ${schema}`).toBeDefined();
        const { type, default: value, enum: choices } = property;
        if (type && option.type !== 'array')
          expect(option.type, option.name).toBe(type);
        if (choices)
          expect(option.choices, option.name).toEqual(
            expect.arrayContaining(choices),
          );
        if (choices)
          expect(choices, option.name).toEqual(
            expect.arrayContaining([...(option.choices ?? [])]),
          );
        if (value !== undefined)
          expect(option.default, option.name).toBe(off ? !value : value);
        expect(option.required, option.name).toBe(required.includes(key));
      }
    },
  );
});
