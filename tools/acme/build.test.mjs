import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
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

/**
 * An npm whose `create-megamono` runs `create`, and whose Megamono CLI, which
 * the step after it uses, says it's running and waits.
 */
const npmThatInstalls = ({ install = '', create = '' }) => `
case "$1" in
  view) echo '"0.0.0"' ;;
  install)
    ${install}
    mkdir -p node_modules/create-megamono/dist node_modules/@megamono/cli/dist
    cat > node_modules/create-megamono/dist/cli.js <<'END'
const { mkdirSync, writeFileSync } = require('node:fs');
const folder = process.env.ACME_TEST_FOLDER;
${create}
mkdirSync(folder + '/acme');
END
    cat > node_modules/@megamono/cli/dist/bin.js <<'END'
require('node:fs').writeFileSync(process.env.ACME_TEST_FOLDER + '/ready', '');
setTimeout(() => undefined, 120_000);
END
    ;;
esac`;
const beside = (at) => `--out=${at}/acme`;

/** By now the guard has removed the temporary folder. Give it time for more. */
const guardToEnd = () => new Promise((fulfill) => setTimeout(fulfill, 1_000));

for (const [when, npm] of [
  [
    'before',
    npmThatInstalls({ install: 'touch "$ACME_TEST_FOLDER/ready"; sleep 120' }),
  ],
  ['after', npmThatInstalls({})],
])
  test(`${when} the create step, a folder with its temporary name is left alone`, async (t) => {
    const { child, ended, folder, left } = build(t, npm, beside);
    await waitFor('that step', () => existsSync(join(folder, 'ready')));
    const file = join(folder, 'megamono-acme-staging', 'someones-file');
    mkdirSync(join(file, '..'));
    writeFileSync(file, '');
    child.kill('SIGKILL');
    await ended;
    await waitFor('the folder to go', () => left().length === 0, 10_000);
    await guardToEnd();
    assert.equal(existsSync(file), true);
  });

test("an interrupted create step's temporary folder is removed", async (t) => {
  const { child, ended, folder, left } = build(
    t,
    npmThatInstalls({
      create: `mkdirSync(folder + '/megamono-acme-staging');
writeFileSync(folder + '/ready', '');
return setTimeout(() => undefined, 120_000);`,
    }),
    beside,
  );
  await waitFor('the create step', () => existsSync(join(folder, 'ready')));
  child.kill('SIGKILL');
  await ended;
  await waitFor(
    'both folders to go',
    () =>
      left().length === 0 && !existsSync(join(folder, 'megamono-acme-staging')),
    10_000,
  );
});

test("a folder with the create step's temporary name is never replaced", async (t) => {
  const make =
    'mkdir "$ACME_TEST_FOLDER/megamono-acme-staging" && touch "$ACME_TEST_FOLDER/megamono-acme-staging/someones-file"';
  // One that's there from the start, and one made while packages install.
  for (const early of [true, false]) {
    const { ended, folder, left } = build(
      t,
      npmThatInstalls({ install: early ? '' : make }),
      (at) => {
        if (early)
          execFileSync('/bin/sh', ['-c', make], {
            env: { ACME_TEST_FOLDER: at, PATH: process.env.PATH },
          });
        return beside(at);
      },
    );
    const { code, output } = await ended;
    assert.equal(code, 1);
    assert.match(output, /megamono-acme-staging, which already exists/);
    assert.doesNotMatch(output, /unfinished/);
    assert.equal(output.includes('Building acme'), !early);
    assert.deepEqual(left(), []);
    await guardToEnd();
    assert.equal(
      existsSync(join(folder, 'megamono-acme-staging/someones-file')),
      true,
    );
  }
});

test("a folder that stops the create step isn't called ours", async (t) => {
  // Someone makes it just after the script's own check.
  const { ended, folder } = build(
    t,
    npmThatInstalls({
      create: `mkdirSync(folder + '/megamono-acme-staging');
process.exit(1);`,
    }),
    beside,
  );
  const { code, output } = await ended;
  assert.equal(code, 1);
  assert.match(
    output,
    /may be in \S+megamono-acme-staging\. Look inside before you delete it/,
  );
  assert.equal(existsSync(join(folder, 'megamono-acme-staging')), true);
});
