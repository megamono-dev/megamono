import { readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { couldMake, likelyValue, readEnvFile, type EnvFile } from './env-files';
import { namesTests, type PhpCommand } from './php-command';
import { testSettings } from './test-settings';

export interface PhpTask {
  command: PhpCommand;
  workspaceRoot: string;
  /** The Nx project's folder. Nearly always the folder the command runs in. */
  projectRoot?: string;
  target?: string;
  configuration?: string;
}

/** These say which database, not only how to reach it. */
const NAMES_DATABASE = /(?:^|_)(?:DATABASE|NAME|URL|URI|DSN)$/;
const FOR_EVERY_TASK = ['.env.local', '.local.env', '.env'];

/** The files Nx reads for a target or a configuration, such as `.env.test`. */
function filesNamed(name?: string): string[] {
  return name
    ? [
        `.env.${name}.local`,
        `.env.${name}`,
        `.${name}.local.env`,
        `.${name}.env`,
      ].filter((file) => !FOR_EVERY_TASK.includes(file))
    : [];
}

interface Source {
  path: string;
  variables: EnvFile;
}

/**
 * The environment a PHP command should get, and the names that were left out and
 * that tests won't read from the app's `.env` either.
 *
 * Nx puts env files into the environment before a task starts, and Laravel and
 * PHPUnit both leave alone a variable that's already set. So `.env` would win
 * over phpunit.xml, and tests would use the development database.
 *
 * - The app's own `.env` never goes to Laravel or to a script. Laravel reads it
 *   itself, as it does in the app's folder.
 * - Tests don't get a value from another file that every task gets, when
 *   phpunit.xml or `.env.testing` sets that variable. When neither does and it
 *   decides which database is used, this stops: nothing says whether that
 *   database is only for tests.
 *
 * Nx doesn't say where a value came from, so this compares it with the files. A
 * variable the shell sets to the same value as a file counts as the file's.
 */
export function phpEnvironment(
  task: PhpTask,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): { env: NodeJS.ProcessEnv; leftOut: string[] } {
  const { command, target, configuration, workspaceRoot } = task;
  const { folder } = command;
  const test = command.tests.size > 0;
  const result = { ...env };
  const leftOut: string[] = [];
  if (!test && !command.leavesOutAppEnv) return { env: result, leftOut };

  const nameOf = (name: string) =>
    platform === 'win32' ? name.toUpperCase() : name;
  const keys = new Map<string, string[]>();
  for (const key of Object.keys(result))
    keys.set(nameOf(key), [...(keys.get(nameOf(key)) ?? []), key]);
  const current = (name: string) =>
    (keys.get(name) ?? []).flatMap((key) => env[key] ?? []);

  const folders = [
    ...new Set([folder, task.projectRoot ?? folder, workspaceRoot]),
  ];
  const read = (at: string, names: string[]): Source[] =>
    names.map((name) => ({
      path: join(at, name),
      variables: readEnvFile(join(at, name), nameOf),
    }));
  // A `production` configuration isn't about tests, even when a test runs in it.
  const ownConfiguration =
    !test || configuration === 'ci' || namesTests(configuration ?? '');
  const own = (at: string) =>
    read(at, [
      ...filesNamed(target && configuration && `${target}.${configuration}`),
      ...(ownConfiguration ? filesNamed(configuration) : []),
      ...filesNamed(target),
    ]);
  const forThisTask = folders.flatMap(own);
  const app = read(folder, ['.env']);
  const others = folders.flatMap((at) =>
    read(at, [
      ...(ownConfiguration ? [] : filesNamed(configuration)),
      ...FOR_EVERY_TASK.filter((name) => at !== folder || name !== '.env'),
    ]),
  );
  // In Nx's order, the app's `.env` comes before task files at the root. A test
  // no longer gets that `.env`, so for a test those files are next in line.
  const instead = folders
    .filter((at) => test || at === folder || at !== workspaceRoot)
    .flatMap(own);

  const all = [...forThisTask, ...app, ...others];
  const valuesOf = (name: string) => [
    ...new Set([...current(nameOf(name)), ...written(nameOf(name), all)]),
  ];
  const sourceOf = (sources: Source[], name: string, value: string) =>
    sources.find(({ variables }) => {
      const line = variables.get(name);
      return line !== undefined && couldMake(value, name, line, valuesOf);
    });
  const shared = [...app, ...others];
  /** A value no file explains came from the shell or CI. */
  const chosen = (name: string) =>
    current(name).some(
      (value) =>
        value &&
        (sourceOf(forThisTask, name, value) || !sourceOf(shared, name, value)),
    );

  const fromPhpunit = testSettings(command, undefined);
  const keptAppEnv = current('APP_ENV').find(
    (value) =>
      chosen('APP_ENV') ||
      (!sourceOf(app, 'APP_ENV', value) && !fromPhpunit.has('APP_ENV')),
  );
  const setForTests = testSettings(command, keptAppEnv);
  const unsafe = new Map<string, string>();

  for (const name of new Set(
    (test ? shared : app).flatMap(({ variables }) => [...variables.keys()]),
  )) {
    const [line] = written(name, instead);
    for (const key of keys.get(name) ?? []) {
      const value = env[key];
      if (value === undefined || sourceOf(forThisTask, name, value)) continue;
      const other = test ? sourceOf(others, name, value) : undefined;
      const replaced = test && setForTests.has(name);
      if (!sourceOf(app, name, value)) {
        if (!other) continue;
        if (!replaced && line === undefined) {
          if (value) unsafe.set(name, other.path);
          continue;
        }
      } else if (test && !other && !replaced && line === undefined) {
        // The app's `.env` hides another file's database here. The shell may have
        // named that one too, because Nx drops a value that a root file repeats.
        const hidden = others.find(({ variables }) => variables.get(name));
        if (hidden && NAMES_DATABASE.test(name)) unsafe.set(name, hidden.path);
      }
      delete result[key];
      // Another file hid a line written for this task, so put that value back.
      // It does when the shell repeats it, or when the line is in a root file.
      if (line !== undefined) result[key] = likelyValue(name, line, valuesOf);
      else if (replaced || setForTests.replacesAppEnv) leftOut.push(name);
    }
  }

  const databaseChosen = ['DB_DATABASE', 'DB_URL'].some(
    (name) =>
      setForTests.has(name) || chosen(name) || written(name, instead)[0],
  );
  const stops = [...unsafe].filter(
    ([name]) =>
      isDatabase(name, folder) &&
      (NAMES_DATABASE.test(name) || !databaseChosen),
  );
  if (stops.length) throw unsafeDatabase(stops, task);
  return { env: result, leftOut: leftOut.sort() };
}

function written(name: string, sources: readonly Source[]): string[] {
  return sources.flatMap(({ variables }) => variables.get(name) ?? []);
}

/** Whether Laravel uses a variable to connect to a database. */
function isDatabase(name: string, folder: string): boolean {
  if (/^DB_/.test(name)) return true;
  if (!/(?:^|_)(?:DB|DATABASE)(?:_|$)/.test(name) || /^REDIS_/.test(name))
    return false;
  // Other tools have names like these too, such as Prisma's DATABASE_URL.
  try {
    const config = readFileSync(join(folder, 'config/database.php'), 'utf8');
    return new RegExp(`['"]${name}['"]`).test(config);
  } catch {
    return false;
  }
}

function unsafeDatabase(stops: [string, string][], task: PhpTask): Error {
  const at = (path: string) =>
    relative(task.workspaceRoot, path).replaceAll('\\', '/');
  const { folder } = task.command;
  return new Error(
    [
      'These tests would use a database that may not be only for tests, so nothing was run.',
      ...stops.map(
        ([name, path]) =>
          `${name} comes from ${at(path)}, and nothing sets it for tests.`,
      ),
      `Set ${stops.length > 1 ? 'them' : 'it'} in ${at(join(folder, 'phpunit.xml'))}, or move the line to ${at(join(folder, `.env.${task.target ?? 'test'}`))}. Then run the tests again.`,
    ].join('\n'),
  );
}
