import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import test from 'node:test';
import { waitFor } from './process.mjs';

const script = join(import.meta.dirname, 'build.mjs');

/** Run build.mjs with an npm that does what `npm` says, and nothing else. */
function build(t, npm, ...args) {
  const folder = realpathSync(mkdtempSync(join(tmpdir(), 'acme-test-')));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const temporary = join(folder, 'tmp');
  const bin = join(folder, 'bin');
  mkdirSync(temporary);
  mkdirSync(bin);
  writeFileSync(join(bin, 'npm'), `#!/bin/sh\n${npm}\n`);
  chmodSync(join(bin, 'npm'), 0o755);
  const child = spawn(
    process.execPath,
    [script, '--version=0.0.0', ...args.map((arg) => arg(folder))],
    {
      env: {
        ...process.env,
        TMPDIR: temporary,
        ACME_TEST_FOLDER: folder,
        PATH: [bin, process.env.PATH].join(delimiter),
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
  t.after(() => child.kill('SIGKILL'));
  let output = '';
  child.stdout.on('data', (chunk) => (output += chunk));
  child.stderr.on('data', (chunk) => (output += chunk));
  const ended = new Promise((fulfill) =>
    child.once('close', (code, signal) => fulfill({ code, signal, output })),
  );
  return {
    child,
    ended,
    folder,
    left: () => readdirSync(temporary),
  };
}

function isRunning(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

// Nx ends a command's children before the command itself, so the script can
// see a failure first. SIGKILL is what's left when it takes too long.
const interruptions = {
  SIGINT: ({ child }) => child.kill('SIGINT'),
  SIGTERM: ({ child }) => child.kill('SIGTERM'),
  SIGKILL: ({ child }) => child.kill('SIGKILL'),
  'a SIGTERM to its command': ({ npm }) => process.kill(npm, 'SIGTERM'),
};
for (const [name, interrupt] of Object.entries(interruptions))
  test(`${name} stops every process and removes the temporary folder`, async (t) => {
    const { child, ended, folder, left } = build(
      t,
      // An unfinished workspace, and a process that a process of ours started,
      // as a generator does.
      [
        'for work in "$TMPDIR"/acme-build-*; do mkdir "$work/acme"; done',
        'sleep 120 &',
        'echo $$ $! > "$ACME_TEST_FOLDER/pids"',
        'wait',
      ].join('\n'),
    );
    const file = join(folder, 'pids');
    const [npm, sleep] = await waitFor('npm', () => {
      const pids = existsSync(file) && readFileSync(file, 'utf8').trim();
      return pids && pids.split(' ').map(Number);
    });
    t.after(() => isRunning(sleep) && process.kill(sleep, 'SIGKILL'));
    assert.equal(left().length, 1);

    interrupt({ child, npm });
    await ended;
    await waitFor('the processes to stop', () => !isRunning(sleep), 10_000);
    await waitFor('the folder to go', () => left().length === 0, 10_000);
  });

test('a run that fails before there is a workspace leaves nothing', async (t) => {
  for (const args of [[], [(at) => `--out=${at}/acme`]]) {
    const { ended, left } = build(t, 'exit 1', ...args);
    assert.equal((await ended).code, 1);
    assert.deepEqual(left(), []);
  }
});

test('a run that fails later leaves only the workspace in --out', async (t) => {
  const { ended, left, folder } = build(
    t,
    'mkdir "$ACME_TEST_FOLDER/acme"\nexit 1',
    (at) => `--out=${at}/acme`,
  );
  const { code, output } = await ended;
  assert.equal(code, 1);
  assert.ok(
    output.includes(`The unfinished workspace is in ${folder}/acme.`),
    output,
  );
  assert.deepEqual(left(), []);
});

test('an --out that is in use is refused before anything is made', async (t) => {
  const { ended, left } = build(t, 'exit 1', (at) => `--out=${at}`);
  const { code, output } = await ended;
  assert.equal(code, 1);
  assert.match(output, /isn't empty/);
  assert.deepEqual(left(), []);
});
