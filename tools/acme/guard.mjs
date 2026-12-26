import { rm } from 'node:fs/promises';

/**
 * Cleans up after a script that was interrupted. process.mjs starts this apart
 * from the script and tells it, a line at a time, which processes are running
 * and which folders are temporary. The input ends when the script does, however
 * that happened, and whatever is still on the list goes then.
 *
 * The script can't do this itself. Nx stops a command by ending its children
 * first and killing what's left a moment later, and `node --test` exits without
 * waiting for anyone's cleanup.
 */
const processes = new Set();
const folders = new Set();

for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'])
  process.on(signal, () => undefined);

const apply = {
  started: (pid) => processes.add(pid),
  ended: (pid) => processes.delete(pid),
  temporary: (folder) => folders.add(folder),
  settled: (folder) => folders.delete(folder),
};
let input = '';
process.stdin.setEncoding('utf8');
try {
  for await (const chunk of process.stdin) {
    const lines = (input + chunk).split('\n');
    input = lines.pop();
    for (const line of lines) {
      const [event, value] = JSON.parse(line);
      apply[event](value);
    }
  }
} catch {
  // The script is gone, which is all this waits for.
}

/** Signal every group that's left. False once there are none. */
function signalAll(signal) {
  for (const pid of processes)
    try {
      process.kill(-pid, signal);
    } catch {
      processes.delete(pid);
    }
  return processes.size > 0;
}

// Whatever happens below, this ends.
setTimeout(() => process.exit(1), 120_000).unref();

signalAll('SIGTERM');
const start = Date.now();
while (signalAll(Date.now() - start > 5_000 ? 'SIGKILL' : 0)) {
  if (Date.now() - start > 10_000) break;
  await new Promise((fulfill) => setTimeout(fulfill, 50));
}
for (const folder of folders)
  await rm(folder, { recursive: true, force: true, maxRetries: 5 }).catch(
    () => undefined,
  );
