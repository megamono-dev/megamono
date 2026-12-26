import { existsSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { couldMake, likelyValue, readEnvFile, type EnvFile } from './env-files';
import {
  artisanCommand,
  commandsIn,
  environmentOption,
  namesTests,
  type PhpCommand,
} from './php-command';
import { testSettings } from './test-settings';

export interface PhpTask {
  command: PhpCommand;
  workspaceRoot: string;
  /** The Nx project's folder. Nearly always the folder the command runs in. */
  projectRoot?: string;
  target?: string;
  configuration?: string;
}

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

export interface PhpEnvironment {
  env: NodeJS.ProcessEnv;
  /** Names that tests won't read from the app's `.env` either. */
  leftOut: string[];
  /** What to say when tests will use the app's own database. */
  warning?: string;
}

/**
 * The environment a command should get.
 *
 * Nx puts env files into the environment before a task starts, and Laravel and
 * PHPUnit both leave alone a variable that's already set. So `.env` would win
 * over phpunit.xml, and tests would use the development database.
 *
 * - No command gets the app's own `.env`, because any of them could lead to
 *   tests. Laravel reads it itself, as it does in the app's folder. Commands
 *   for packages keep it for its logins, without the database.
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
): PhpEnvironment {
  const { command, target, configuration, workspaceRoot } = task;
  const { folder } = command;
  const test = command.tests.size > 0;
  const result = { ...env };
  const leftOut: string[] = [];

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
  // A test in a folder inside the project reads that folder's `.env`, so for a
  // test the project's own is like any other shared file.
  const app = folders
    .filter((at) => at === folder || (!test && at !== workspaceRoot))
    .flatMap((at) => read(at, ['.env']));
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
  const settings = testSettings(command, keptAppEnv);
  const database = databaseNames([folder, task.projectRoot ?? folder]);
  const urlDecides = shared.some(({ variables }) =>
    [...variables].some(
      ([name, line]) =>
        line &&
        /(?:^|_)(?:URL|URI|DSN)$/.test(name) &&
        database.uses(name) &&
        !settings.has(name),
    ),
  );
  const changesDatabase = commandsIn(command.text).some(
    (each) =>
      /^(?:migrate|db)(?::|$)/.test(artisanCommand(each) ?? '') &&
      !environmentOption(each),
  );
  const unsafe = new Map<string, string>();
  const wrongForRest = new Map<string, string>();
  let databaseChosen = ['DB_DATABASE', 'DB_URL'].some(
    (name) => settings.has(name) || chosen(name) || written(name, instead)[0],
  );

  for (const name of new Set(
    (test ? shared : app).flatMap(({ variables }) => [...variables.keys()]),
  )) {
    const [line] = written(name, instead);
    const replaced = test && settings.has(name);
    for (const key of keys.get(name) ?? []) {
      const value = env[key];
      if (value === undefined || sourceOf(forThisTask, name, value)) continue;
      const other = test ? sourceOf(others, name, value) : undefined;
      if (!sourceOf(app, name, value)) {
        if (!other) continue;
        if (!replaced && line === undefined) {
          if (
            /(?:^|_)DATABASE$/.test(name) &&
            onlyForTests(value) &&
            !urlDecides
          )
            databaseChosen ||= name === 'DB_DATABASE';
          else if (value) unsafe.set(name, other.path);
          continue;
        }
        if (replaced && value && changesDatabase && database.uses(name))
          wrongForRest.set(name, other.path);
      } else if (test && !other && !replaced && line === undefined) {
        // The app's `.env` hides another file's database here. The shell may have
        // named that one too, because Nx drops a value that a root file repeats.
        const hidden = others.find(({ variables }) => variables.get(name));
        if (hidden && database.isNamedBy(name)) unsafe.set(name, hidden.path);
      } else if (
        command.managesPackages &&
        !replaced &&
        name !== 'APP_ENV' &&
        !database.uses(name)
      )
        continue;
      delete result[key];
      // Another file hid a line written for this task, so put that value back.
      // It does when the shell repeats it, or when the line is in a root file.
      if (line !== undefined) result[key] = likelyValue(name, line, valuesOf);
      else if (replaced || settings.replacesAppEnv) leftOut.push(name);
    }
  }

  // A URL in the app's `.env` counts for more than DB_DATABASE in phpunit.xml.
  const appUrl = ['DB_URL', 'DATABASE_URL'].find(
    (name) =>
      database.uses(name) &&
      written(name, app)[0] &&
      !settings.has(name) &&
      !settings.replacesAppEnv &&
      !chosen(name) &&
      !written(name, instead)[0],
  );
  for (const name of unsafe.keys())
    if (!database.uses(name) || (databaseChosen && !database.isNamedBy(name)))
      unsafe.delete(name);
  const files = [...new Set(settings.files)].map((file) => pathIn(task, file));
  const ownFile = pathIn(task, join(folder, `.env.${target ?? 'test'}`));
  if (unsafe.size) {
    const [it, line] = unsafe.size > 1 ? ['them', 'lines'] : ['it', 'line'];
    throw stopped(task, unsafe, [
      'These tests would use a database that may not be only for tests',
      'and nothing sets it for tests',
      `${files.length ? `Set ${it} in ${files.join(' and ')}, or move` : 'Move'} the ${line} to ${ownFile}. Then run the tests again.`,
    ]);
  }
  if (wrongForRest.size)
    throw stopped(task, wrongForRest, [
      'This script runs tests and also changes a database with artisan, and the two need different databases',
      'and your test settings set it too',
      'Run the tests in one target and the artisan command in another.',
    ]);
  const unset =
    test && existsSync(join(folder, 'config/database.php'))
      ? databaseChosen
        ? appUrl
        : 'DB_DATABASE'
      : undefined;
  return {
    env: result,
    leftOut: leftOut.sort(),
    warning:
      unset &&
      `Nothing sets ${unset} for these tests, so they use the app's own database, from .env or config/database.php, and can empty it. To prevent that, set ${unset} in ${[...files, ownFile][0]}.`,
  };
}

function written(name: string, sources: readonly Source[]): string[] {
  return sources.flatMap(({ variables }) => variables.get(name) ?? []);
}

/** `:memory:`, or a name that ends in the word test, such as `app_test`. */
function onlyForTests(database: string): boolean {
  if (database === ':memory:') return true;
  const name = database.replace(/^.*[\\/]|\.(?:sqlite3?|db3?)$/g, '');
  return (
    !database.includes('://') && /(?:^|[^a-z])(?:tests?|testing)$/i.test(name)
  );
}

/** What the app's config/database.php reads. */
function databaseNames(folders: string[]) {
  // Without the file, Laravel 11 and newer read names that start with DB_.
  const config = folders
    .map((folder) => join(folder, 'config/database.php'))
    .filter((file) => existsSync(file))
    .map((file) => readFileSync(file, 'utf8'))
    .join('\n');
  const uses = (name: string) =>
    /^DB_/.test(name) ||
    (!/^(?:REDIS|APP)_/.test(name) &&
      new RegExp(`['"]${name}['"]`).test(config));
  return {
    uses,
    /** Whether it says which database, and not only how to reach it. */
    isNamedBy: (name: string) =>
      uses(name) &&
      (/(?:^|_)(?:DATABASE|DB|NAME|URL|URI|DSN)$/.test(name) ||
        new RegExp(
          `['"](?:database|url|dsn)['"]\\s*=>[^\\n,]*['"]${name}['"]`,
        ).test(config)),
  };
}

/** An error that names the variables and their files, never a value. */
function stopped(
  task: PhpTask,
  names: ReadonlyMap<string, string>,
  [why, each, whatToDo]: [string, string, string],
): Error {
  return new Error(
    [
      `${why}, so nothing was run.`,
      ...[...names].map(
        ([name, path]) => `${name} comes from ${pathIn(task, path)}, ${each}.`,
      ),
      whatToDo,
    ].join('\n'),
  );
}

const pathIn = (task: PhpTask, path: string) =>
  relative(task.workspaceRoot, path).replaceAll('\\', '/');
