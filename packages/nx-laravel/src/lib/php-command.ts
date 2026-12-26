import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';

/** What starts the tests, because each reads different settings. */
export type TestTool = 'phpunit' | 'dusk' | 'other';

export interface PhpCommand {
  /** Where it runs, after `composer --working-dir` and the like. */
  folder: string;
  /** Whether it runs Laravel, or a script, which can start Laravel. */
  leavesOutAppEnv: boolean;
  /** Empty when it doesn't run tests. */
  tests: ReadonlySet<TestTool>;
  /** The command, with every script and file it leads to. */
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
/** `composer require pestphp/pest` names a package and runs no tests. */
const TEST_PACKAGES =
  /^(?:phpunit\/phpunit|pestphp\/pest|brianium\/paratest|infection\/infection|behat\/behat|phpspec\/phpspec)(?::|$)/;
/** These check code, whatever their target is called. */
const CHECKERS =
  /^(?:pint|phpstan|psalm|rector|php-cs-fixer|phpcs|phpcbf|phplint)$/;
/** Laravel's own commands. None of these runs tests. */
const LARAVEL_COMMANDS =
  /^(?:about|auth|cache|channel|clear-compiled|completion|config|db|docs|down|env|event|help|horizon|inspire|install|key|lang|list|make|migrate|model|native|optimize|package|pail|queue|route|sanctum|schedule|schema|serve|storage|stub|telescope|tinker|up|vendor|view)(?::|$)/;
const EMPTIES_DATABASE = /^(?:migrate:(?:fresh|refresh|reset)|db:wipe)$/;

/** Whether a name such as `test`, `ci-tests` or `unitTests` is about tests. */
export function namesTests(name: string): boolean {
  return /(?:^|[:._-])(?:tests?|testing|phpunit|pest|paratest|dusk|behat)(?:[:._-]|$)/i.test(
    name.replace(/([a-z\d])([A-Z])/g, '$1-$2'),
  );
}

/**
 * Works out what a command runs. Undefined means it runs neither the app nor a
 * script, so its environment can stay as it is: `composer install`, `npm ci`.
 */
export function phpCommand(
  tool: string,
  args: readonly string[],
  appRoot: string,
  target = '',
): PhpCommand | undefined {
  if (tool === 'herd') {
    const [command, ...rest] = args;
    if (command === 'composer')
      return phpCommand(command, rest, appRoot, target);
    return HERD_PHP.includes(command)
      ? phpCommand('php', rest, appRoot, target)
      : undefined;
  }
  if (tool !== 'php' && tool !== 'composer' && tool !== 'npm') return undefined;

  const start = tool === 'php' ? undefined : scriptCall(tool, args);
  const folder = resolve(appRoot, start?.folder ?? '.');
  const scripts: Scripts = {
    composer: readScripts(join(folder, 'composer.json')),
    npm: readScripts(join(folder, 'package.json')),
  };
  const line = [tool, ...args].join(' ');
  const text = everythingRun(line, folder, scripts);
  const tests = testTools(text);

  if (tool === 'npm')
    return start?.runs || tests.size
      ? { folder, leavesOutAppEnv: true, tests, text }
      : undefined;
  if (tool === 'composer') {
    const script =
      start?.runs || Object.hasOwn(scripts.composer, start?.name ?? '');
    if (!script && !tests.size) return undefined;
    // A script can call PHP code directly, which only its name tells us about.
    if (
      !tests.size &&
      !onlyChecksCode(text) &&
      [target, start?.name ?? ''].some(namesTests)
    )
      tests.add('phpunit');
    return { folder, leavesOutAppEnv: true, tests, text };
  }

  const command = artisanCommand(line);
  const file = args.map(baseName).find((name) => /\.php$/.test(name)) ?? '';
  const binary = args.find((arg) => /(?:^|[\\/])vendor[\\/]/.test(arg));
  if (!tests.size && command && EMPTIES_DATABASE.test(command)) {
    if (namesTests(target)) tests.add('other');
  } else if (
    !tests.size &&
    !(command && LARAVEL_COMMANDS.test(command)) &&
    !(binary && CHECKERS.test(baseName(binary))) &&
    [target, file, command ?? ''].some(namesTests)
  )
    tests.add('phpunit');
  return {
    folder,
    leavesOutAppEnv:
      tests.size > 0 ||
      Boolean(binary) ||
      /\bartisan\b|bootstrap[\\/]app\b/.test(text),
    tests,
    text,
  };
}

/** `test:lint` in Laravel's starter kits runs Pint, and no tests. */
function onlyChecksCode(text: string): boolean {
  const [, ...lines] = text.split('\n');
  return (
    lines.some((line) => !line.startsWith('@')) &&
    lines.every((line) => {
      const [first] = line.replace(/^@php\s+/, '').split(/\s/);
      return first.startsWith('@') || CHECKERS.test(baseName(first));
    })
  );
}

const baseName = (path: string) => path.split(/[\\/]/).at(-1) as string;
const wordsIn = (text: string) => text.split(/[\s"'`;&|()[\]=,<>]+/);

/** The command after `artisan`, past any options. */
function artisanCommand(text: string): string | undefined {
  return ARTISAN.exec(text)?.[1];
}
const ARTISAN =
  /\bartisan(?:["']?[\s,]+["']?-[^\s"',]*)*["']?[\s,]+["']?([a-z][\w:-]*)/;

function testTools(text: string): Set<TestTool> {
  const tools = new Set<TestTool>();
  for (const word of wordsIn(text)) {
    if (TEST_PACKAGES.test(word)) continue;
    const tool = baseName(word).replace(/\.(?:phar|bat|php)$/, '');
    if (Object.hasOwn(TOOLS, tool)) tools.add(TOOLS[tool]);
  }
  for (const [, command] of text.matchAll(new RegExp(ARTISAN, 'g'))) {
    if (/^dusk(?::|$)/.test(command)) tools.add('dusk');
    else if (
      !command.startsWith('make:') &&
      /(?:^|:)tests?(?::|$)/.test(command)
    )
      tools.add('phpunit');
  }
  if (/\bcall\w*\(\s*["']test["']/.test(text)) tools.add('phpunit');
  if (!tools.size && environmentOption(text) === 'testing') tools.add('other');
  return tools;
}

/** The value of `--env`. */
export function environmentOption(text: string): string | undefined {
  return /(?:^|[\s"',])--env(?:=|["']?[\s,]+)["']?([\w.-]+)/.exec(text)?.[1];
}

type Scripts = Record<'composer' | 'npm', Record<string, string>>;

function readScripts(path: string): Record<string, string> {
  try {
    const { scripts } = JSON.parse(readFileSync(path, 'utf8'));
    return Object.fromEntries(
      Object.entries(scripts ?? {}).map(([name, lines]) => [
        name,
        [lines]
          .flat()
          .filter((line) => typeof line === 'string')
          .join('\n'),
      ]),
    );
  } catch {
    return {};
  }
}

/** What a Composer or npm command runs, and where. */
function scriptCall(tool: string, args: readonly string[]) {
  const words: string[] = [];
  let folder: string | undefined;
  for (let index = 0; index < args.length; index += 1) {
    const [option, joined] = args[index].split(/=(.*)/s);
    const takesFolder =
      tool === 'composer'
        ? /^(?:--working-dir|-d)$/.test(option)
        : /^(?:--prefix|-C)$/.test(option);
    const takesValue =
      takesFolder ||
      (tool === 'composer'
        ? /^(?:--timeout|--format|-f)$/.test(option)
        : /^(?:--workspace|-w|--filter|-F)$/.test(option));
    if (!option.startsWith('-')) words.push(args[index]);
    else if (tool === 'composer' && /^-d./.test(option))
      folder = option.slice(2);
    else if (takesValue) {
      const value = joined ?? args[(index += 1)];
      if (takesFolder) folder = value;
    }
  }
  const [first = '', second = ''] = words;
  if (/^run(?:-s\w*)?$/.test(first))
    return { folder, name: second, runs: true };
  if (/^(?:exec|x)$/.test(first)) return { folder, name: '', runs: true };
  const name = tool !== 'composer' && /^ts?t?$/.test(first) ? 'test' : first;
  return {
    folder,
    name,
    runs: tool !== 'composer' && /^(?:test|start|stop|restart)$/.test(name),
  };
}

/** A command's text with the scripts and files it leads to, each once. */
function everythingRun(line: string, folder: string, scripts: Scripts): string {
  const found: string[] = [];
  const seen = new Set<string>();
  const waiting = [line];
  const follow = (tool: keyof Scripts, name: string) => {
    for (const each of tool === 'npm' ||
    /^(?:install|update|require|remove|dump-autoload)$/.test(name)
      ? [`pre${name}`, name, `post${name}`, ...COMPOSER_EVENTS]
      : [name]) {
      const key = `${tool} ${each}`;
      if (seen.has(key) || !Object.hasOwn(scripts[tool], each)) continue;
      seen.add(key);
      waiting.push(scripts[tool][each]);
    }
  };
  while (waiting.length) {
    const text = waiting.pop() as string;
    found.push(text);
    for (const [, name] of text.matchAll(/^@([\w:.-]+)/gm))
      follow('composer', name);
    for (const [, called, rest] of text.matchAll(
      /(?:^|[\s"'`;&|(@/])(composer|npm|pnpm|yarn|bun)(?:\.phar)?((?:[ \t]+[^\s"'`;&|)]+)+)/gm,
    )) {
      const tool = called === 'composer' ? 'composer' : 'npm';
      const { name } = scriptCall(called, rest.trim().split(/[ \t]+/));
      follow(tool, name);
    }
    for (const word of wordsIn(text)) {
      const path = resolve(folder, word);
      if (seen.has(path) || !/\.(?:php|sh)$|^[\w./-]*\/[\w-]+$/.test(word))
        continue;
      seen.add(path);
      const source = /(?:^|\/)vendor\//.test(word) ? '' : readScript(path);
      if (source) waiting.push(source);
    }
    // One of the app's own commands can start the tests.
    const command = artisanCommand(text);
    if (command && !LARAVEL_COMMANDS.test(command) && !seen.has(command)) {
      seen.add(command);
      waiting.push(...ownCommands(folder, command));
    }
  }
  return found.join('\n');
}

const COMPOSER_EVENTS = ['install', 'update', 'autoload-dump']
  .flatMap((name) => [`pre-${name}`, `post-${name}`])
  .flatMap((name) => [name, `${name}-cmd`]);

function readScript(path: string): string {
  try {
    const file = statSync(path);
    return file.isFile() && file.size < 256_000
      ? readFileSync(path, 'utf8')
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
