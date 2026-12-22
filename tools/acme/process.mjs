import { spawn } from 'node:child_process';

/** Run a command and stop on failure. Output is captured unless `inherit` is set. */
export function run(command, args, { cwd, env, inherit = false } = {}) {
  return new Promise((fulfill, reject) => {
    const child = spawn(command, args, {
      cwd,
      env: { ...process.env, ...env },
      shell: false,
      stdio: inherit ? 'inherit' : ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout?.on('data', (chunk) => (stdout += chunk));
    child.stderr?.on('data', (chunk) => (stderr += chunk));
    child.once('error', reject);
    child.once('close', (code, signal) => {
      if (code === 0) return fulfill({ stdout, stderr });
      reject(
        new Error(
          [
            `${[command, ...args].join(' ')} ${signal ? `stopped after ${signal}` : `exited ${code}`} (in ${cwd ?? process.cwd()})`,
            stdout.trim().slice(-12_000),
            stderr.trim().slice(-6_000),
          ]
            .filter(Boolean)
            .join('\n'),
        ),
      );
    });
  });
}

/** Stop a child this script started, and wait for it. */
export async function stop(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const closed = new Promise((fulfill) => child.once('close', fulfill));
  child.kill('SIGTERM');
  const timer = setTimeout(() => child.kill('SIGKILL'), 5_000);
  await closed;
  clearTimeout(timer);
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
