import { execFile } from 'node:child_process';
import { realpath } from 'node:fs/promises';
import { resolve } from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export interface GitOptions {
  readonly env?: Readonly<Record<string, string>>;
  readonly input?: string;
}

export async function git(
  directory: string,
  args: readonly string[],
  { env, input }: GitOptions = {},
): Promise<string> {
  const running = execFileAsync('git', [...args], {
    cwd: directory,
    maxBuffer: 256 * 1024 * 1024,
    env: { ...process.env, ...env },
  });
  if (input !== undefined) running.child.stdin?.end(input);
  return (await running).stdout;
}

/** Runs Git on exact file names, which can hold characters it reads as a pattern. */
export function gitOnFiles(
  directory: string,
  args: readonly string[],
  files: readonly string[],
): Promise<string> {
  return git(directory, ['--literal-pathspecs', ...args, '--', ...files]);
}

export interface Repository {
  /** The workspace, with symlinks resolved like the paths below. */
  readonly root: string;
  readonly top: string;
  readonly gitDirectory: string;
  readonly index: string;
}

/** Finds the Git repository around the workspace, or undefined without one. */
export async function findRepository(
  workspaceRoot: string,
): Promise<Repository | undefined> {
  const root = await realpath(workspaceRoot);
  try {
    const ask = async (...args: string[]) =>
      resolve(root, (await git(root, ['rev-parse', ...args])).trimEnd());
    return {
      root,
      top: await realpath(await ask('--show-toplevel')),
      gitDirectory: await ask('--absolute-git-dir'),
      index: await ask('--git-path', 'index'),
    };
  } catch {
    return undefined;
  }
}

/** Uncommitted and untracked files, as Git's short status lists them. */
export async function uncommittedChanges(
  workspaceRoot: string,
): Promise<readonly string[]> {
  return (
    await git(workspaceRoot, [
      'status',
      '--porcelain',
      '--untracked-files=all',
      '--',
      ':/',
    ])
  )
    .split('\n')
    .filter(Boolean);
}
