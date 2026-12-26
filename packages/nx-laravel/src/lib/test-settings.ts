import { existsSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { readEnvFile } from './env-files';
import { environmentOption, type PhpCommand } from './php-command';

export interface TestSettings {
  /** Whether the app's own test settings give a variable a value. */
  has(name: string): boolean;
  /** Laravel reads `.env.testing` in place of `.env`, not as well as it. */
  replacesAppEnv: boolean;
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
  const sets = [...tests].map((tool): TestSettings => {
    const xml =
      tool === 'phpunit'
        ? phpunitVariables(folder, text)
        : tool === 'dusk'
          ? xmlVariables(join(folder, 'phpunit.dusk.xml'))
          : new Map<string, string>();
    const environment =
      environmentOption(text) ?? appEnv ?? xml.get('APP_ENV') ?? '';
    const files =
      tool === 'dusk'
        ? ['.env.dusk.local', '.env.dusk']
        : environment
          ? [`.env.${environment}`]
          : [];
    const own = files.map((file) => readEnvFile(join(folder, file)));
    return {
      has: (name) => xml.has(name) || own.some((file) => file.has(name)),
      replacesAppEnv: files.some((file) => existsSync(join(folder, file))),
    };
  });
  return {
    has: (name) => sets.length > 0 && sets.every((each) => each.has(name)),
    replacesAppEnv: sets.some((each) => each.replacesAppEnv),
  };
}

/** The variables PHPUnit sets, from the file a command names or the default. */
function phpunitVariables(folder: string, text: string): Map<string, string> {
  if (/--no-configuration\b/.test(text)) return new Map();
  const named = [
    ...text.matchAll(
      /(?:^|[\s"',])(?:--configuration(?:=|["',\s]+)|-c(?:=|["',\s]*))([^\s"',]+)/g,
    ),
  ]
    .map(([, path]) => resolve(folder, path))
    .filter((path) => /\.xml(?:\.dist)?$/.test(path) || isFolder(path));
  const [first, ...others] = (named.length ? named : [folder]).map((path) =>
    xmlVariables(isFolder(path) ? defaultFile(path) : path),
  );
  // With several files, only what all of them set is sure to be set.
  return new Map(
    [...first].filter(([name]) => others.every((other) => other.has(name))),
  );
}

function defaultFile(folder: string): string {
  const files = ['phpunit.xml', 'phpunit.dist.xml', 'phpunit.xml.dist'].map(
    (name) => join(folder, name),
  );
  return files.find((path) => statSync(path, { throwIfNoEntry: false })) ?? '';
}

function isFolder(path: string): boolean {
  return statSync(path, { throwIfNoEntry: false })?.isDirectory() ?? false;
}

/** `<env>` and `<server>` tags. PHPUnit gives both to Laravel. */
function xmlVariables(path: string): Map<string, string> {
  let xml = '';
  try {
    xml = readFileSync(path, 'utf8').replace(/<!--[^]*?-->/g, '');
  } catch {
    // Without the file, PHPUnit sets nothing.
  }
  const attribute = (tag: string, name: string) =>
    new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`)
      .exec(tag)
      ?.slice(1)
      .find((value) => value !== undefined);
  return new Map(
    [...xml.matchAll(/<(?:env|server)(?=\s)(?:"[^"]*"|'[^']*'|[^>"'])*>/g)]
      .map(([tag]) => [attribute(tag, 'name'), attribute(tag, 'value') ?? ''])
      .filter((pair): pair is [string, string] => Boolean(pair[0])),
  );
}
