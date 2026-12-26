import { join } from 'node:path';
import { couldMake, likelyValue, readEnvFile, type EnvFile } from './env-files';

export interface PhpTask {
  workspaceRoot: string;
  /** Where the command runs, and where Laravel reads its own `.env`. */
  appRoot: string;
  /** The Nx project's folder. Nearly always the same as `appRoot`. */
  projectRoot?: string;
  target?: string;
  configuration?: string;
  test: boolean;
}

const FOR_EVERY_TASK = ['.env.local', '.local.env', '.env'];

/** Files someone made for this task or configuration, such as `.env.test`. */
function taskFiles(target?: string, configuration?: string): string[] {
  return [
    target && configuration && `${target}.${configuration}`,
    configuration,
    target,
  ]
    .filter((name): name is string => Boolean(name))
    .flatMap((name) => [
      `.env.${name}.local`,
      `.env.${name}`,
      `.${name}.local.env`,
      `.${name}.env`,
    ])
    .filter((file) => !FOR_EVERY_TASK.includes(file));
}

/**
 * The environment a PHP command should get.
 *
 * Nx puts env files into the environment before a task starts, and Laravel and
 * PHPUnit both leave alone a variable that's already set. So `.env` would win
 * over phpunit.xml, and tests would use the development database. This takes out
 * what Nx added, and Laravel then reads `.env` itself, as it does in the app's
 * folder.
 *
 * Nx doesn't say where a value came from, so this compares it with the files. A
 * variable the shell sets to the same value as the file counts as the file's:
 * the other choice would let a test reset the development database.
 */
export function phpEnvironment(
  task: PhpTask,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): NodeJS.ProcessEnv {
  const nameOf = (name: string) =>
    platform === 'win32' ? name.toUpperCase() : name;
  const result = { ...env };
  const keys = new Map<string, string[]>();
  for (const key of Object.keys(result))
    keys.set(nameOf(key), [...(keys.get(nameOf(key)) ?? []), key]);
  const current = (name: string) =>
    (keys.get(name) ?? []).flatMap((key) => env[key] ?? []);

  // With this setting, Nx loads no files and everything came from the shell.
  if (current('NX_LOAD_DOT_ENV_FILES').includes('false')) return result;

  const read = (folder: string, names: string[]) =>
    names.map((name) => readEnvFile(join(folder, name), nameOf));
  const folders = [
    ...new Set([
      task.appRoot,
      task.projectRoot ?? task.appRoot,
      task.workspaceRoot,
    ]),
  ];
  const forEveryTask = folders.flatMap((folder) =>
    read(folder, FOR_EVERY_TASK),
  );
  const forThisTask = folders.flatMap((folder) =>
    read(folder, taskFiles(task.target, task.configuration)),
  );
  // Laravel reads only its own `.env`, so other tasks keep the rest.
  const removable = task.test ? forEveryTask : read(task.appRoot, ['.env']);

  // In Nx's order, the app's `.env` comes before task files at the root. A test
  // no longer gets that `.env`, so for a test those files are next in line.
  const instead = folders
    .filter(
      (folder) =>
        task.test || folder === task.appRoot || folder !== task.workspaceRoot,
    )
    .flatMap((folder) =>
      read(folder, taskFiles(task.target, task.configuration)),
    );

  const files = [...forThisTask, ...forEveryTask];
  const valuesOf = (name: string) => [
    ...new Set([...current(nameOf(name)), ...written(nameOf(name), files)]),
  ];
  const cameFrom = (sources: readonly EnvFile[], name: string, value: string) =>
    written(name, sources).some((line) =>
      couldMake(value, name, line, valuesOf),
    );

  for (const name of new Set(removable.flatMap((file) => [...file.keys()]))) {
    const [line] = written(name, instead);
    for (const key of keys.get(name) ?? []) {
      const value = env[key];
      if (
        value === undefined ||
        cameFrom(forThisTask, name, value) ||
        !cameFrom(removable, name, value)
      )
        continue;
      delete result[key];
      // `.env` hid a line written for this task, so put that value back. It does
      // when the shell repeats `.env`, or when the line is in a root file.
      if (line !== undefined) result[key] = likelyValue(name, line, valuesOf);
    }
  }
  return result;
}

function written(name: string, files: readonly EnvFile[]): string[] {
  return files.flatMap((file) => file.get(name) ?? []);
}

const TEST_NAME =
  /(?:^|[:._-])(?:tests?|testing|phpunit|pest|paratest|dusk)(?:[:._-]|$)/i;
const HERD_PHP = ['php', 'debug', 'profile', 'coverage'];

/**
 * Whether a command runs PHP or Composer, and whether it runs tests, judging by
 * its target's name and by what it starts. Undefined for anything else.
 */
export function phpCommand(
  tool: string,
  args: readonly string[],
  target = '',
): { tool: 'php' | 'composer'; test: boolean } | undefined {
  if (tool === 'herd') {
    const [command, ...rest] = args;
    if (command === 'composer') return phpCommand(command, rest, target);
    return HERD_PHP.includes(command)
      ? phpCommand('php', rest, target)
      : undefined;
  }
  if (tool !== 'php' && tool !== 'composer') return undefined;
  const words: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (!arg.startsWith('-')) words.push(arg.split(/[\\/]/).at(-1) as string);
    // Before the script's name, `-d memory_limit=1G` takes the next argument.
    else if (tool === 'php' && !words.length && /^-[cdz]$/.test(arg))
      index += 1;
  }
  // `artisan test`, `phpunit`, `composer test` or `composer run test:unit`, but
  // not `composer require pestphp/pest`.
  const names =
    tool === 'php' || /^(?:run|run-script|exec)$/.test(words[0])
      ? words.slice(0, 2)
      : words.slice(0, 1);
  return {
    tool,
    test:
      [target, ...names].some((name) => TEST_NAME.test(name)) ||
      /(?:^|\0)--env[=\0]testing(?:\0|$)/.test(args.join('\0')),
  };
}
