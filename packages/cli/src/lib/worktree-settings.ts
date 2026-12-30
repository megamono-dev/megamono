import { lstatSync, readFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import type { GitWorktree } from './git-worktrees.js';

/** `worktrees` in megamono.json, as far as these commands use it. */
export interface WorktreeSettings {
  readonly directory: string;
  readonly copy: readonly string[];
}

const DEFAULT_DIRECTORY = '../{repo}.worktrees';

/** The same rule as the plugin's schema. The plugin can be missing here. */
const isInsideWorkspace = (path: unknown): path is string =>
  typeof path === 'string' &&
  path.length > 0 &&
  !isAbsolute(path) &&
  !path.includes('\\') &&
  !path.split('/').includes('..');

export class SettingsError extends Error {}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

export function worktreeSettings(root: string): WorktreeSettings {
  const file = join(root, 'megamono.json');
  let source: string;
  try {
    if (!lstatSync(file, { throwIfNoEntry: false }))
      return { directory: DEFAULT_DIRECTORY, copy: [] };
    source = readFileSync(file, 'utf8');
  } catch {
    throw new SettingsError(
      `Can't read ${file}. Check the file and its permissions.`,
    );
  }
  let config: unknown;
  try {
    config = JSON.parse(source);
  } catch {
    throw new SettingsError(
      `${file} isn't valid JSON, so its worktree settings can't be read.`,
    );
  }
  if (!isObject(config))
    throw new SettingsError(`${file} must contain a JSON object.`);
  const { worktrees = {} } = config;
  if (!isObject(worktrees))
    throw new SettingsError(`worktrees in ${file} must be a JSON object.`);
  const { directory = DEFAULT_DIRECTORY, copy = [] } = worktrees;
  if (
    typeof directory !== 'string' ||
    !directory ||
    /[{}]/.test(directory.replaceAll('{repo}', ''))
  )
    throw new SettingsError(
      'worktrees.directory in megamono.json has to be a path. The only name it can hold in braces is {repo}.',
    );
  if (!Array.isArray(copy) || !copy.every(isInsideWorkspace))
    throw new SettingsError(
      'worktrees.copy in megamono.json has to be a list of paths inside the workspace, such as apps/api/.env.local.',
    );
  return { directory, copy };
}

/** The repository's folder name. A bare one can end in .git, or be named that. */
export function repositoryName(main: GitWorktree): string {
  const name = basename(main.path);
  if (!main.bare) return name;
  return /^\.?(?:git|bare)$/.test(name)
    ? basename(dirname(main.path))
    : name.replace(/\.git$/, '');
}

/** The folder for new worktrees. `directory` counts from the main checkout. */
export function worktreeDirectory(
  main: GitWorktree,
  { directory }: WorktreeSettings,
): string {
  return resolve(
    main.path,
    directory.replaceAll('{repo}', repositoryName(main)),
  );
}
