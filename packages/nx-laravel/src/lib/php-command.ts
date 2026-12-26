import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';

/** What starts the tests, because each reads different settings. */
export type TestTool = 'phpunit' | 'dusk' | 'other';

export interface PhpCommand {
  /** Where it runs, after `composer --working-dir` and the like. */
  folder: string;
  /** Works on packages, so it may need a login for a registry from `.env`. */
  managesPackages: boolean;
  /** Empty when it isn't known to run tests. */
  tests: ReadonlySet<TestTool>;
  /** The command, with the scripts and files it leads to. */
  text: string;
}

const HERD_PHP = ['php', 'debug', 'profile', 'coverage'];
const TOOLS: Record<string, TestTool> = {
  phpunit: 'phpunit',
  pest: 'phpunit',
  paratest: 'phpunit',
  infection: 'phpunit',
  behat: 'other',
  codecept: 'other',
  phpspec: 'other',
};
/** These check code, whatever their target is called. */
const CHECKERS =
  /^(?:pint|phpstan|psalm|rector|php-cs-fixer|phpcs|phpcbf|phplint)$/;
/** Laravel's own commands. None of these runs tests. */
const LARAVEL_COMMANDS =
  /^(?:about|auth|cache|channel|clear-compiled|completion|config|db|docs|down|env|event|help|horizon|inspire|install|key|lang|list|make|migrate|model|native|optimize|package|pail|queue|route|sanctum|schedule|schema|serve|storage|stub|telescope|tinker|up|vendor|view)(?::|$)/;

/** Of those, the ones that write nothing to a database, except cached values. */
const HARMLESS_COMMANDS =
  /^(?:about|cache|channel|clear-compiled|completion|config|docs|down|env|event|help|inspire|key|lang|list|make|optimize|package|route|storage|stub|up|vendor|view)(?::|$)/;

/** Whole names only: Composer also runs a script by the start of its name. */
const PACKAGE_COMMANDS = {
  composer:
    /^(?:install|i|update|u|upgrade|require|r|remove|rm|uninstall|reinstall|validate|audit|outdated|show|info|diagnose|bump|licenses|check-platform-reqs|dump-?autoload)$/,
  npm: /^(?:ci|clean-install|install|i|add|update|uninstall|audit|outdated)$/,
};
/** The scripts that those commands run by themselves. */
const HOOKS = {
  composer:
    /^(?:pre|post)-(?:(?:install|update)-cmd|autoload-dump|root-package-install|operations-exec|command-run|pool-create|file-download|package-(?:install|update|uninstall))$/,
  npm: /^(?:(?:pre|post)?(?:install|prepare)|prepublish)$/,
};
type ScriptTool = keyof typeof HOOKS;
type Scripts = Record<ScriptTool, Record<string, string>>;

/** Whether a name such as `test`, `ci-tests` or `unitTests` is about tests. */
export function namesTests(name: string): boolean {
  return /(?:^|[:._-])(?:tests?|testing|phpunit|pest|paratest|dusk|behat)(?:[:._-]|$)/i.test(
    name.replace(/([a-z\d])([A-Z])/g, '$1-$2'),
  );
}

/** Works out what a command runs. */
export function phpCommand(
  tool: string,
  args: readonly string[],
  appRoot: string,
  target = '',
): PhpCommand {
  if (tool === 'herd') {
    const [command, ...rest] = args;
    if (command === 'composer' || HERD_PHP.includes(command))
      return phpCommand(
        command === 'composer' ? command : 'php',
        rest,
        appRoot,
        target,
      );
  }
  const script =
    tool === 'composer' || tool === 'npm' ? scriptCall(tool, args) : undefined;
  const folder = resolve(appRoot, script?.folder ?? '.');
  const text = everythingRun([tool, ...args].join(' '), folder);
  const managesPackages = script?.managesPackages ?? false;
  // `composer require pestphp/pest` names a package and runs no tests.
  const tests = testTools(managesPackages ? text.replace(/^.*/, '') : text);
  // `composer test` can call a PHP class, which only its name tells us about.
  if (
    !tests.size &&
    !managesPackages &&
    (tool === 'php' || tool === 'composer') &&
    [target, ...args.map(baseName)].some(namesTests) &&
    !runsNoTests(text)
  )
    tests.add('phpunit');
  return { folder, managesPackages, tests, text };
}

/** `test:lint` in Laravel's starter kits runs Pint, and no tests. */
function runsNoTests(text: string): boolean {
  const [first, ...rest] = text.split('\n');
  const commands = (rest.length ? rest : [first])
    .filter((line) => !/^(?:@(?!php\b)|Composer\\Config::)/.test(line))
    .flatMap(commandsIn);
  return (
    commands.length > 0 &&
    commands.every(
      (command) =>
        LARAVEL_COMMANDS.test(artisanCommand(command) ?? '-') ||
        wordsIn(command).some((word) => CHECKERS.test(baseName(word))),
    )
  );
}

const baseName = (path: string) => path.split(/[\\/]/).at(-1) as string;
const wordsIn = (text: string) => text.split(/[\s"'`;&|()[\]=,<>]+/);
export const commandsIn = (text: string) =>
  text
    .split(/\n|&&|\|\||[;|]|(?<!>)&(?!>)/)
    .filter((command) => command.trim());

const ARTISAN =
  /\bartisan(?:["']?[\s,]+["']?-[^\s"',]*)*["']?[\s,]+["']?([a-z][\w:-]*)/;

/** The command after `artisan`, past any options. */
export function artisanCommand(text: string): string | undefined {
  return ARTISAN.exec(text)?.[1];
}

export function testTools(text: string): Set<TestTool> {
  const tools = new Set<TestTool>();
  for (const word of wordsIn(text)) {
    const tool = baseName(word).replace(/\.(?:phar|bat|php)$/, '');
    if (Object.hasOwn(TOOLS, tool)) tools.add(TOOLS[tool]);
  }
  for (const [, command] of text.matchAll(new RegExp(ARTISAN, 'g'))) {
    if (/^dusk(?::|$)/.test(command)) tools.add('dusk');
    else if (
      !LARAVEL_COMMANDS.test(command) &&
      /(?:^|:)tests?(?::|$)/.test(command)
    )
      tools.add('phpunit');
  }
  if (/\bcall\w*\(\s*["']test["']/.test(text)) tools.add('phpunit');
  if (!tools.size && environmentOption(text) === 'testing') tools.add('other');
  return tools;
}

/** Whether an `artisan` command that isn't a test may write to the database. */
export function mayChangeDatabase(text: string): boolean {
  return commandsIn(text).some((command) => {
    const name = artisanCommand(command);
    return (
      name !== undefined &&
      !HARMLESS_COMMANDS.test(name) &&
      !environmentOption(command) &&
      !testTools(command).size
    );
  });
}

/** The value of `--env`. */
export function environmentOption(text: string): string | undefined {
  return /(?:^|[\s"',])--env(?:=|["']?[\s,]+)["']?([\w.-]+)/.exec(text)?.[1];
}

/** Where a Composer or npm command runs, and which of the scripts it runs. */
function scriptCall(tool: ScriptTool, args: readonly string[]) {
  const words: string[] = [];
  let folder: string | undefined;
  const folderOption =
    tool === 'composer'
      ? /^(?:--working-dir(?:=|$)|-d)(.*)$/s
      : /^(?:--prefix(?:=|$)|-C)(.*)$/s;
  for (let index = 0; index < args.length; index += 1) {
    const option = folderOption.exec(args[index]);
    if (option) folder = option[1] || args[(index += 1)];
    else if (!args[index].startsWith('-')) words.push(args[index]);
  }
  const [first = 'run'] = words;
  const managesPackages = PACKAGE_COMMANDS[tool].test(first);
  if (tool === 'npm' && /^(?:tst?|t|i?c?it|install-(?:ci-)?test)$/.test(first))
    words.push('test');
  // `composer ci:c` runs `ci:check`.
  const short = /^(?:run(?:-script)?|exec)$/.test(first)
    ? undefined
    : new RegExp(
        `^${first.replace(/[^\w:]/g, '\\$&').replaceAll(':', '[^:]*:')}[^:]*$`,
      );
  const runs = (name: string) =>
    managesPackages
      ? HOOKS[tool].test(name)
      : tool === 'composer'
        ? words.includes(name) || short?.test(name)
        : words.includes(name.replace(/^(?:pre|post)/, '')) ||
          words.includes(name);
  return { folder, managesPackages, runs };
}

function readScripts(path: string): Record<string, string> {
  try {
    const { scripts = {}, 'scripts-aliases': aliases = {} } = JSON.parse(
      readFileSync(path, 'utf8'),
    );
    const read = Object.entries(scripts).map(
      ([name, lines]): [string, string] => [name, [lines].flat().join('\n')],
    );
    return Object.fromEntries(
      read.flatMap(([name, text]) =>
        [name, ...[aliases[name] ?? []].flat()].map((each) => [each, text]),
      ),
    );
  } catch {
    return {};
  }
}

/** A command's text with the scripts and files it leads to, each once. */
function everythingRun(line: string, folder: string): string {
  const scripts: Scripts = {
    composer: readScripts(join(folder, 'composer.json')),
    npm: readScripts(join(folder, 'package.json')),
  };
  const found: string[] = [];
  const seen = new Set<string>();
  const waiting = [line];
  const follow = (key: string, texts: () => string[]) => {
    if (seen.has(key)) return;
    seen.add(key);
    waiting.push(...texts().filter(Boolean));
  };
  while (waiting.length) {
    const text = waiting.pop() as string;
    found.push(text);
    for (const [, name] of text.matchAll(/^@([\w:.-]+)/gm))
      if (Object.hasOwn(scripts.composer, name))
        follow(`composer ${name}`, () => [scripts.composer[name]]);
    for (const [, called, rest] of text.matchAll(
      /(?:^|[\s"'`;&|(@/])(composer|npm|pnpm|yarn|bun)(?:\.phar)?((?:[ \t]+[^\s"'`;&|)]+)+)/gm,
    )) {
      const tool = called === 'composer' ? called : 'npm';
      const words = rest.trim().split(/[ \t]+/);
      for (const name of Object.keys(scripts[tool]).filter(
        scriptCall(tool, words).runs,
      ))
        follow(`${tool} ${name}`, () => [scripts[tool][name]]);
    }
    for (const word of wordsIn(text))
      if (
        /\.(?:php|sh)$|^[\w./-]*\/[\w-]+$/.test(word) &&
        !/(?:^|\/)vendor\//.test(word)
      )
        follow(resolve(folder, word), () => [
          readScript(resolve(folder, word)),
        ]);
    const command = artisanCommand(text);
    if (command && !LARAVEL_COMMANDS.test(command))
      follow(`artisan ${command}`, () => ownCommands(folder, command));
  }
  return found.join('\n');
}

/** A script's text without its comments, which can mention any tool. */
function readScript(path: string): string {
  try {
    const file = statSync(path);
    return file.isFile() && file.size < 256_000
      ? readFileSync(path, 'utf8')
          .replace(/^\s*(?:#|\/\/|\/?\*).*$/gm, '')
          .replace(/\s#\s[^"'\n]*$/gm, '')
      : '';
  } catch {
    return '';
  }
}

/** The source of an `artisan` command that the app defines itself. */
function ownCommands(folder: string, command: string): string[] {
  let files: string[] = [];
  try {
    files = readdirSync(join(folder, 'app/Console'), {
      recursive: true,
      encoding: 'utf8',
    }).map((file) => join('app/Console', file));
  } catch {
    // Laravel 11 and newer have no such folder until the first command.
  }
  return [...files, 'routes/console.php']
    .filter((file) => file.endsWith('.php'))
    .map((file) => readScript(join(folder, file)))
    .filter((source) =>
      ["'", '"'].some((quote) => source.includes(quote + command)),
    );
}
