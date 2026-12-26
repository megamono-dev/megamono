import { spawn } from 'node:child_process';
import { join } from 'node:path';

/** Who acme's commits are from, whoever runs this. Nobody's key signs them. */
export const gitIdentity = {
  GIT_AUTHOR_NAME: 'Megamono',
  GIT_AUTHOR_EMAIL: 'noreply@megamono.com',
  GIT_COMMITTER_NAME: 'Megamono',
  GIT_COMMITTER_EMAIL: 'noreply@megamono.com',
  GIT_CONFIG_COUNT: '2',
  GIT_CONFIG_KEY_0: 'commit.gpgsign',
  GIT_CONFIG_VALUE_0: 'false',
  GIT_CONFIG_KEY_1: 'tag.gpgsign',
  GIT_CONFIG_VALUE_1: 'false',
};

/**
 * This process's environment without its npm settings. npm reads them in any
 * case, and one of them could name another registry or another .npmrc.
 */
export function environment(extra = {}) {
  return {
    ...Object.fromEntries(
      Object.entries(process.env).filter(([key]) => !/^npm_config_/i.test(key)),
    ),
    ...extra,
  };
}

let guard;

/** Tell guard.mjs something, starting it the first time. */
function tell(event, value) {
  if (!guard) {
    // The shell exits at once, so the guard isn't a child of this process and
    // isn't stopped along with it.
    const shell = spawn(
      '/bin/sh',
      [
        '-c',
        '"$0" "$1" <&3 3<&- &',
        process.execPath,
        join(import.meta.dirname, 'guard.mjs'),
      ],
      { detached: true, stdio: ['ignore', 'ignore', 'ignore', 'pipe'] },
    );
    guard = shell.stdio[3];
    shell.unref();
    guard.unref();
  }
  guard.write(`${JSON.stringify([event, value])}\n`);
}

/**
 * Remove `folders` if this process ends, however it ends, before the function
 * this returns is called.
 */
export function removeIfInterrupted(...folders) {
  for (const folder of folders) tell('temporary', folder);
  return () => {
    for (const folder of folders) tell('settled', folder);
  };
}

/** Something stopped the command, rather than the command failing. */
const wasStopped = (code, signal) =>
  Boolean(signal) || [129, 130, 143].includes(code);

/** Children whose group is gone. The system can use their numbers again. */
const ended = new WeakSet();

/** Start a command in a process group of its own, so stop() reaches all of it. */
export function start(command, args, { cwd, env } = {}) {
  const child = spawn(command, args, {
    cwd,
    env: environment(env),
    shell: false,
    detached: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (child.pid) {
    tell('started', child.pid);
    child.once('exit', (code, signal) => {
      if (wasStopped(code, signal)) signalGroup(child, 'SIGTERM');
      // Its number stays taken for as long as anything it started is running.
      const check = () => {
        if (signalGroup(child, 0)) return void setTimeout(check, 100).unref();
        ended.add(child);
        tell('ended', child.pid);
      };
      check();
    });
  }
  return child;
}

/** Run a command and stop on failure. Its output is captured. */
export function run(command, args, { cwd, env } = {}) {
  return new Promise((fulfill, reject) => {
    const child = start(command, args, { cwd, env });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => (stdout += chunk));
    child.stderr.on('data', (chunk) => (stderr += chunk));
    child.once('error', reject);
    child.once('close', (code, signal) => {
      if (code === 0) return fulfill({ stdout, stderr });
      const error = new Error(
        [
          `${[command, ...args].join(' ')} ${signal ? `stopped after ${signal}` : `exited ${code}`} (in ${cwd ?? process.cwd()})`,
          stdout.trim().slice(-12_000),
          stderr.trim().slice(-6_000),
        ]
          .filter(Boolean)
          .join('\n'),
      );
      error.interrupted = wasStopped(code, signal);
      reject(error);
    });
  });
}

/** Send a signal to a child's whole group. False once the group is gone. */
function signalGroup({ pid }, signal) {
  try {
    process.kill(-pid, signal);
    return true;
  } catch {
    return false;
  }
}

/** Stop a child this script started and everything it started, and wait. */
export async function stop(child) {
  if (!child?.pid || ended.has(child)) return;
  signalGroup(child, 'SIGTERM');
  const deadline = Date.now() + 5_000;
  while (signalGroup(child, 0)) {
    if (Date.now() > deadline) signalGroup(child, 'SIGKILL');
    await new Promise((fulfill) => setTimeout(fulfill, 50));
  }
}

/** Call `attempt` until it returns something truthy, or time runs out. */
export async function waitFor(label, attempt, timeout = 60_000) {
  const deadline = Date.now() + timeout;
  let last;
  while (Date.now() < deadline) {
    try {
      const value = await attempt();
      if (value) return value;
    } catch (error) {
      last = error;
    }
    await new Promise((fulfill) => setTimeout(fulfill, 200));
  }
  throw new Error(
    `Timed out waiting for ${label}.${last ? ` ${last.message}` : ''}`,
  );
}
