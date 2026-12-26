import { readdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { runMegamonoCli } from './cli.js';
import { commandHelp, type CommandHelpOption } from './command-help.js';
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

/** How to print the plain help that covers each command. */
const PLAIN_HELP: Readonly<Record<Path, readonly string[]>> = {
  '': ['--help'],
  help: ['--help'],
  generate: ['--help'],
  init: ['init', '--help'],
  adopt: ['adopt', '--help'],
  add: ['add', '--help'],
  'add app': ['add', '--help'],
  'add library': ['add', '--help'],
  'add integration': ['add', '--help'],
  'add <module>': ['add', '--help'],
  'add feature': ['add', 'feature', '--help'],
  'add database': ['add', 'database', '--help'],
  'add springbar': ['add', 'springbar', '--help'],
  auth: ['auth', '--help'],
  'auth login': ['auth', '--help'],
  'auth status': ['auth', '--help'],
  'auth logout': ['auth', '--help'],
  account: ['account', '--help'],
  'account list': ['account', '--help'],
  'account use': ['account', '--help'],
  health: ['health', '--help'],
  tidy: ['tidy', '--help'],
  doctor: ['doctor', '--help'],
  verify: ['verify', '--help'],
  'verify runtime': ['verify', '--help'],
  'verify artifacts': ['verify', '--help'],
  'verify dependencies': ['verify', '--help'],
  'verify container': ['verify', '--help'],
  diagnostics: ['diagnostics', '--help'],
  'diagnostics packages': ['diagnostics', '--help'],
  feedback: ['feedback', '--help'],
};

const PAGES = [
  ...new Set(Object.values(PLAIN_HELP).map((args) => args.join(' '))),
];
const page = async (key: string) => (await run(...key.split(' '))).stdout;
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
      // Any module name asks for the help that they share.
      const words = path.replace('<module>', 'docs').split(' ').filter(Boolean);
      const result = await run(...words, '--help', '--json');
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

describe('plain help and JSON', () => {
  it.each(PAGES)('`megamono %s` still reads the same', async (key) => {
    expect(await page(key)).toMatchSnapshot();
  });

  it('say the same, apart from what plain help leaves out', async () => {
    const missing: Record<string, string[]> = {};
    for (const path of PATHS) {
      const own = flat(await page(PLAIN_HELP[path].join(' ')));
      const others = [
        '--help',
        ...(path.startsWith('add ') ? ['add --help'] : []),
      ];
      const anywhere = flat(
        [own, ...(await Promise.all(others.map(page)))].join('\n'),
      );
      // The first page has the options that only init takes.
      const text = path === 'init' ? anywhere : own;
      const help = helpFor(path);
      const lists = (option: CommandHelpOption) =>
        (option.choices ?? []).every((choice) =>
          new RegExp(`(?<![\\w-])${choice}(?![\\w-])`).test(text),
        );
      const absent = [
        ...(anywhere.includes(help.summary) ? [] : ['summary']),
        ...help.usage
          .split('\n')
          .filter((line) => !anywhere.includes(line))
          .map(() => 'usage'),
        ...help.options.flatMap((option) => [
          ...(flagsIn(text).has(option.name) ? [] : [`${option.name} name`]),
          ...(text.toLowerCase().includes(option.description.toLowerCase())
            ? []
            : [`${option.name} description`]),
          ...(lists(option) ? [] : [`${option.name} choices`]),
          ...(typeof option.default === 'string' &&
          !text.includes(option.default)
            ? [`${option.name} default`]
            : []),
        ]),
        ...help.examples
          .filter((example) => !anywhere.includes(example))
          .map((example) => `example ${example}`),
        ...help.exitCodes
          .filter(
            ({ code, description }) =>
              !text.includes(`${code} ${description}`) &&
              !text.includes(
                `Exit ${code} means ${description[0].toLowerCase()}${description.slice(1)}`,
              ),
          )
          .map(({ code }) => `exit code ${code}`),
      ];
      if (absent.length) missing[path || 'megamono'] = absent;
    }
    // Plain help names these options without describing them, or only covers the
    // command as part of another. Don't add to this: describe new ones in both.
    expect(missing).toMatchInlineSnapshot(`
      {
        "account list": [
          "summary",
          "--service-url description",
          "--service-url default",
        ],
        "account use": [
          "summary",
          "--service-url description",
          "--service-url default",
        ],
        "add": [
          "summary",
        ],
        "add <module>": [
          "--dry-run description",
        ],
        "add app": [
          "--name description",
          "--styling name",
          "--styling description",
          "--styling choices",
          "--router description",
          "--displayName description",
          "--applicationId description",
          "--applePlatforms description",
          "--applePlatforms choices",
          "--appleTargetLayout description",
          "--appleProjectName description",
          "--appleDeviceFamily description",
          "--manifestVersion description",
          "--contentScriptMatches description",
          "--dry-run description",
          "--interactive description",
          "--yes description",
        ],
        "add database": [
          "--interactive description",
        ],
        "add integration": [
          "--packages description",
        ],
        "add library": [
          "summary",
          "--platform description",
          "--publishable description",
          "--access description",
          "--skipInstall description",
          "--dry-run description",
          "--yes description",
        ],
        "add springbar": [
          "--springbar-candidates description",
          "--dry-run description",
          "--yes description",
        ],
        "adopt": [
          "--survey description",
          "--format description",
          "--format choices",
          "--format default",
          "--only description",
          "--only choices",
          "--dry-run description",
          "--yes description",
        ],
        "auth login": [
          "summary",
          "usage",
        ],
        "auth logout": [
          "summary",
          "usage",
        ],
        "auth status": [
          "summary",
          "usage",
        ],
        "diagnostics packages": [
          "--json description",
          "--packages description",
          "--yalc-store description",
          "--source-root description",
        ],
        "feedback": [
          "--packages description",
          "--yalc-store description",
          "--source-root description",
        ],
        "generate": [
          "usage",
        ],
        "health": [
          "--profile description",
        ],
        "help": [
          "usage",
        ],
        "init": [
          "--survey description",
          "--profile description",
          "--profile choices",
          "--only description",
          "--only choices",
          "--dry-run description",
          "--interactive description",
          "--yes description",
          "--ci description",
        ],
        "megamono": [
          "summary",
        ],
        "verify artifacts": [
          "summary",
          "--artifact-manifest description",
          "--json description",
        ],
        "verify container": [
          "summary",
          "--dockerfile description",
          "--smoke description",
          "--artifact-manifest description",
        ],
        "verify dependencies": [
          "summary",
          "--checkActiveToolchain description",
          "--artifact-manifest description",
        ],
        "verify runtime": [
          "summary",
          "--outputPath description",
          "--webpackEvidence description",
          "--artifact-manifest description",
        ],
      }
    `);
  });

  it.each(PAGES)(
    '`megamono %s` has nothing that JSON leaves out',
    async (key) => {
      const text = await page(key);
      const paths = PATHS.filter((path) => PLAIN_HELP[path].join(' ') === key);
      // The first page is about every command, and the add page about every add.
      const covered = PATHS.filter(
        (path) =>
          key === '--help' ||
          paths.includes(path) ||
          (key === 'add --help' && path.startsWith('add')),
      );
      const names = optionNames(covered);
      expect([...flagsIn(text)].filter((flag) => !names.has(flag))).toEqual([]);

      const [usage] = text.split('\n\n');
      for (const line of flat(
        usage.split('\nDefaults')[0].replace('Usage: ', ''),
      ).split(/ (?=megamono )/))
        expect(
          paths.flatMap((path) => helpFor(path).usage.split('\n')),
        ).toContain(line);

      const examples = text.match(/^ {2}megamono .*$/gm) ?? [];
      for (const example of examples)
        expect(helpFor(commandOf(example.trim()) as Path).examples).toContain(
          example.trim(),
        );

      const [, codes = ''] = text.split('Exit codes:\n');
      expect(codes.match(/^ {2}\d+/gm)?.map(Number) ?? []).toEqual(
        codes
          ? paths.flatMap((path) =>
              helpFor(path).exitCodes.map(({ code }) => code),
            )
          : [],
      );
    },
  );

  it('list every command on the first page', async () => {
    const [, commands] = (await page('--help')).split(/Commands:\n|\n\nGlobal/);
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
  const FORWARDED: Partial<
    Record<Path, { readonly schema: string; readonly own?: readonly string[] }>
  > = {
    init: {
      schema: 'generators/workspace-init',
      own: [
        '--springbar',
        '--springbar-candidates',
        '--playstack',
        '--playstack-packages',
        '--playstack-web',
        '--playstack-api',
      ],
    },
    adopt: { schema: 'generators/workspace-init', own: ['--write'] },
    'add app': { schema: 'generators/app' },
    'add library': { schema: 'generators/library' },
    'add feature': { schema: 'generators/feature' },
    'add database': { schema: 'generators/database' },
    'add integration': { schema: 'generators/playstack-integrate' },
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
