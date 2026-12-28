import { spawnSync } from 'node:child_process';
import { gitEnvironment } from './git-worktrees.js';

/** A remote's address can hold a password or a token. */
const withoutSecrets = (text: string) =>
  text.replace(/([a-z][a-z\d+.-]*:\/\/)[^/\s@]+@/gi, '$1');

/** Run a Git command that changes something, and say what went wrong. */
export function changeGit(
  folder: string,
  args: readonly string[],
  /** In milliseconds. Without it, Git can take as long as it needs. */
  timeout?: number,
): { readonly ok: boolean; readonly message: string } {
  const { status, stderr, error } = spawnSync('git', ['-C', folder, ...args], {
    encoding: 'utf8',
    env: gitEnvironment(),
    maxBuffer: 64 * 1024 * 1024,
    stdio: ['ignore', 'ignore', 'pipe'],
    ...(timeout === undefined ? {} : { timeout }),
  });
  if (status === 0) return { ok: true, message: '' };
  const lines = withoutSecrets(stderr ?? '')
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
  const cause = lines.find((line) => /^(?:fatal|error):/.test(line));
  return {
    ok: false,
    message: `Git says: ${cause ?? lines.at(-1) ?? error?.message ?? 'nothing'}`,
  };
}
