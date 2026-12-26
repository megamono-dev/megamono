import { existsSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { readEnvFile } from './env-files';
import {
  commandsIn,
  environmentOption,
  testTools,
  type PhpCommand,
} from './php-command';

export interface TestSettings {
  /** Whether the app's own test settings give a variable a value. */
  has(name: string): boolean;
  /** Laravel reads `.env.testing` in place of `.env`, not as well as it. */
  replacesAppEnv: boolean;
  /** Where to set a variable for these tests. None for Behat and the like. */
  files: string[];
}

/**
 * Finds what tests set for themselves, in phpunit.xml and in the env file
 * Laravel uses for them, usually `.env.testing`.
 *
 * `appEnv` is the APP_ENV that the tests will get from the environment.
 */
export function testSettings(
  command: PhpCommand,
  appEnv: string | undefined,
): TestSettings {
  const { folder, tests, text } = command;
  const each = [...tests].map((tool) => {
    const xmlFiles =
      tool === 'phpunit'
        ? phpunitFiles(folder, text)
        : tool === 'dusk'
          ? [join(folder, 'phpunit.dusk.xml')].filter(existsSync)
          : [];
    const [first = new Map<string, string>(), ...others] =
      xmlFiles.map(xmlVariables);
    // With several files, only what all of them set is sure to be set.
    const inXml = (name: string) =>
      first.has(name) && others.every((other) => other.has(name));
    const environment =
      environmentOption(text) ?? appEnv ?? first.get('APP_ENV') ?? '';
    const envFiles = (
      tool === 'dusk'
        ? ['.env.dusk.local', '.env.dusk']
        : environment
          ? [`.env.${environment}`]
          : []
    ).map((file) => join(folder, file));
    const own = envFiles.map((file) => readEnvFile(file));
    return {
      has: (name: string) => inXml(name) || own.some((file) => file.has(name)),
      replacesAppEnv: envFiles.some((file) => existsSync(file)),
      files: tool === 'dusk' && !xmlFiles.length ? envFiles.slice(1) : xmlFiles,
    };
  });
  return {
    has: (name) =>
      each.length > 0 &&
      (setByScript(text, name) || each.every((tool) => tool.has(name))),
    replacesAppEnv: each.some((tool) => tool.replacesAppEnv),
    files: each.flatMap((tool) => tool.files),
  };
}

/**
 * Whether a script sets a variable before all of its tests: `@putenv NAME=…` at
 * the start, or `NAME=… php artisan test` for each one.
 */
function setByScript(text: string, name: string): boolean {
  const set = `${name.replaceAll('.', '\\.')}=`;
  const tests = commandsIn(text).filter((command) => testTools(command).size);
  return (
    new RegExp(
      `^.*\\n(?:(?:@putenv |Composer\\\\Config::).*\\n)*@putenv ${set}`,
    ).test(text) ||
    (tests.length > 0 &&
      tests.every((command) =>
        new RegExp(`^\\s*(?:(?:cross-)?env\\s+)?(?:\\w+=\\S*\\s+)*${set}`).test(
          command,
        ),
      ))
  );
}

/** The settings files PHPUnit reads: the ones a command names, or its default. */
function phpunitFiles(folder: string, text: string): string[] {
  if (/--no-configuration\b/.test(text)) return [];
  // Before the test command, as in `php -c folder artisan test`, -c is PHP's.
  const named = commandsIn(text)
    .flatMap((command) => [
      ...command
        .replace(/^.*?\b(?:artisan|phpunit|pest|paratest)\b/, '')
        .matchAll(
          /(?:^|[\s"',])(?:--configuration(?:=|["',\s]+)|-c(?:=|["',\s]*))([^\s"',]+)/g,
        ),
    ])
    .map(([, path]) => resolve(folder, path))
    .filter((path) => /\.xml(?:\.dist)?$/.test(path) || isFolder(path));
  return (named.length ? named : [folder]).map((path) =>
    isFolder(path) ? defaultFile(path) : path,
  );
}

function defaultFile(folder: string): string {
  const files = ['phpunit.xml', 'phpunit.dist.xml', 'phpunit.xml.dist'].map(
    (name) => join(folder, name),
  );
  return files.find((path) => existsSync(path)) ?? files[0];
}

function isFolder(path: string): boolean {
  return statSync(path, { throwIfNoEntry: false })?.isDirectory() ?? false;
}

/** `<env>` and `<server>` tags. PHPUnit gives both to Laravel. */
function xmlVariables(path: string): Map<string, string> {
  let xml = '';
  try {
    xml = readFileSync(path, 'utf8').replace(
      /<!--[^]*?-->|<!\[CDATA\[[^]*?\]\]>/g,
      '',
    );
  } catch {
    // Without the file, PHPUnit sets nothing.
  }
  const [, settings = ''] = /<php>([^]*?)<\/php\s*>/.exec(xml) ?? [];
  const attribute = (tag: string, name: string) =>
    new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`)
      .exec(tag)
      ?.slice(1)
      .find((value) => value !== undefined);
  return new Map(
    [...settings.matchAll(/<(?:env|server)(?=\s)(?:"[^"]*"|'[^']*'|[^>"'])*>/g)]
      .map(([tag]) => [attribute(tag, 'name'), attribute(tag, 'value') ?? ''])
      .filter((pair): pair is [string, string] => Boolean(pair[0])),
  );
}
