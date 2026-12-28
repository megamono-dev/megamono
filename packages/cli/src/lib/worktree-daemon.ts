import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, readlinkSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { realPath } from './git-worktrees.js';
import { planRemoval, type Removal } from './safe-removal.js';

/** The Nx daemon that a checkout started. */
export interface Daemon {
  readonly pid: number;
  /** False when it has ended, or when that number is another program now. */
  readonly running: boolean;
}

/** Where a daemon writes who it is. It ends when this isn't about it any more. */
const daemonFile = (workspace: string) =>
  join(workspace, '.nx', 'workspace-data', 'd', 'server-process.json');

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function output(command: string, args: readonly string[]): string {
  return (
    spawnSync(command, [...args], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 10_000,
    }).stdout ?? ''
  );
}

interface ProcessFacts {
  /** Left out when nothing here may say, which some sandboxes don't allow. */
  readonly command?: string;
  readonly folder?: string;
}

/** The command and the folder of a process, as far as this system says. */
function describeProcess(pid: number): ProcessFacts {
  if (process.platform === 'linux')
    try {
      return {
        command: readFileSync(`/proc/${pid}/cmdline`, 'utf8').replaceAll(
          '\0',
          ' ',
        ),
        folder: readlinkSync(`/proc/${pid}/cwd`),
      };
    } catch {
      return {};
    }
  const folder = /^n(.+)$/m.exec(
    output('lsof', ['-a', '-p', String(pid), '-d', 'cwd', '-Fn']),
  )?.[1];
  const command = output('ps', ['-ww', '-o', 'command=', '-p', String(pid)]);
  return {
    ...(command ? { command } : {}),
    ...(folder ? { folder } : {}),
  };
}

/** Whether a process is the Nx daemon of this workspace, and nothing else. */
function daemonOf(workspace: string, pid: number): 'yes' | 'no' | 'likely' {
  if (!isAlive(pid)) return 'no';
  const { command, folder } = describeProcess(pid);
  if (
    (folder !== undefined && realPath(folder) !== realPath(workspace)) ||
    (command !== undefined &&
      !/[\\/]daemon[\\/]server[\\/]start\.js/.test(command))
  )
    return 'no';
  // The workspace's own file names this process, and nothing disagrees.
  return folder !== undefined && command !== undefined ? 'yes' : 'likely';
}

export function readDaemon(workspace: string): Daemon | undefined {
  let pid: unknown;
  try {
    pid = JSON.parse(readFileSync(daemonFile(workspace), 'utf8')).processId;
  } catch {
    return undefined;
  }
  return typeof pid === 'number' && Number.isInteger(pid) && pid > 1
    ? { pid, running: daemonOf(workspace, pid) !== 'no' }
    : undefined;
}

async function ended(pid: number, within: number): Promise<boolean> {
  for (let waited = 0; waited < within; waited += 100) {
    if (!isAlive(pid)) return true;
    await wait(100);
  }
  return !isAlive(pid);
}

/** Stop a workspace's own daemon. Gives false when it's still there. */
export async function stopDaemon(workspace: string): Promise<boolean> {
  const daemon = readDaemon(workspace);
  // It looks at this file all the time, and ends by itself without it.
  rmSync(daemonFile(workspace), { force: true });
  if (!daemon?.running) return true;
  if (await ended(daemon.pid, 3000)) return true;
  // Older versions don't look. By now, the number could be another program's.
  if (daemonOf(workspace, daemon.pid) === 'yes')
    process.kill(daemon.pid, 'SIGTERM');
  return (
    (await ended(daemon.pid, 5000)) || daemonOf(workspace, daemon.pid) === 'no'
  );
}

/** The folders where Nx puts each user's sockets, outside of every checkout. */
export function socketRoots(): readonly string[] {
  return process.platform === 'win32' || !process.getuid
    ? []
    : [
        join('/tmp/.nx', String(process.getuid()), 'sockets'),
        join(homedir(), '.nx', 'sockets'),
      ];
}

/**
 * What a workspace's daemon leaves outside the checkout. Nx names the folders
 * after the workspace's path, so another one's can't have the same name.
 */
export function daemonLeftovers(
  workspace: string,
  roots = socketRoots(),
): readonly Removal[] {
  const pid = readDaemon(workspace)?.pid;
  const name = (length: number, ...parts: string[]) => {
    const hash = createHash('sha256');
    for (const part of parts) hash.update(part);
    return hash.digest('hex').slice(0, length);
  };
  const names = [workspace, realPath(workspace)].flatMap((path) => [
    name(8, path.toLowerCase()),
    ...(pid === undefined ? [] : [name(20, path.toLowerCase(), String(pid))]),
  ]);
  return roots.flatMap((root) =>
    [...new Set(names)].flatMap((folder) => {
      // `/tmp` is a link on macOS, and Nx's own folder in it never is.
      const within = realPath(root);
      const removal = planRemoval(within, join(within, folder));
      return typeof removal === 'string' ? [] : [removal];
    }),
  );
}
