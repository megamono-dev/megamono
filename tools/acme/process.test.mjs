import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { start, stop, waitFor } from './process.mjs';

function isRunning(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

test('a child that has ended is never signalled again', async (t) => {
  const child = start('/bin/sh', ['-c', 'exit 0']);
  await once(child, 'close');
  // The system could have given its number to another process by now.
  const kill = t.mock.method(process, 'kill', () => true);
  await stop(child);
  assert.equal(kill.mock.callCount(), 0);
});

test('what a child started is stopped, even after the child has ended', async (t) => {
  const child = start('/bin/sh', ['-c', 'sleep 120 >/dev/null 2>&1 & echo $!']);
  let output = '';
  child.stdout.on('data', (chunk) => (output += chunk));
  await once(child, 'close');
  const pid = Number(output);
  t.after(() => isRunning(pid) && process.kill(pid, 'SIGKILL'));
  assert.equal(isRunning(pid), true);
  await stop(child);
  await waitFor('it to stop', () => !isRunning(pid), 5_000);
});

test(
  "a folder the guard can't remove doesn't keep the others",
  { skip: process.getuid() === 0 && 'root can remove anything' },
  async (t) => {
    const folder = mkdtempSync(join(tmpdir(), 'acme-guard-test-'));
    const locked = join(folder, 'locked');
    t.after(() => {
      chmodSync(locked, 0o755);
      rmSync(folder, { recursive: true, force: true });
    });
    const stuck = join(locked, 'stuck');
    const other = join(folder, 'other');
    for (const path of [stuck, other]) {
      mkdirSync(path, { recursive: true });
      writeFileSync(join(path, 'file'), '');
    }
    chmodSync(locked, 0o555);
    const guard = spawn(
      process.execPath,
      [join(import.meta.dirname, 'guard.mjs')],
      { stdio: ['pipe', 'ignore', 'ignore'] },
    );
    t.after(() => guard.kill('SIGKILL'));
    guard.stdin.end(
      `${[stuck, other].map((path) => JSON.stringify(['temporary', path])).join('\n')}\n`,
    );
    const [code] = await once(guard, 'close');
    assert.equal(code, 0);
    assert.equal(existsSync(stuck), true);
    assert.equal(existsSync(other), false);
  },
);
