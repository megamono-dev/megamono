import assert from 'node:assert/strict';
import { access } from 'node:fs/promises';
import { after, before, test } from 'node:test';
import { buildAcme, checkAcme, readGraph } from './build.mjs';
import { compareGraph, expectedGraph } from './graph.mjs';
import { publishAcme } from './publish.mjs';
import { appleTests, webStatus, withServices } from './runtime.mjs';

/**
 * Builds acme from scratch and uses it. This needs macOS with Xcode, Rust and
 * the network. Set ACME_VERSION to try a released version, and ACME_KEEP=1 to
 * keep the workspace.
 */
let acme;

before(async () => {
  acme = await buildAcme({ version: process.env.ACME_VERSION });
});

after(async () => {
  if (!acme) return;
  const keep = Boolean(process.env.ACME_KEEP);
  await acme.close({ keep });
  if (keep) console.log(`acme is in ${acme.root}`);
});

test('the project graph has exactly the expected edges', async () => {
  const { problems, edges } = compareGraph(await readGraph(acme));
  assert.deepEqual(problems, []);
  assert.deepEqual(
    edges.filter((edge) => !/^apps\/\w+-e2e /.test(edge)),
    expectedGraph.edges.map(([from, to]) => `${from} -> ${to}`).sort(),
  );
});

test('no file still asks for text to be filled in', async () => {
  // `git grep` exits 1 when it finds nothing.
  await assert.rejects(
    acme.run('git', ['grep', '-nE', 'Replace this|TODO']),
    / exited 1 /,
  );
});

test('every test passes, and so does megamono:check --ci', async () => {
  await checkAcme(acme);
});

test('a dry run shows what would be published', async () => {
  const lines = [];
  const { pushed, changes } = await publishAcme({
    from: acme.root,
    log: (line) => lines.push(line),
  });
  assert.equal(pushed, false);
  assert.match(changes, /README\.md/);
  console.log(lines.join('\n'));
});

test('web and apple call the API over HTTP, and the Mac app talks to syncd', async () => {
  await withServices(acme, async (services) => {
    await access(services.socket);
    const status = await webStatus(acme, services);
    assert.equal(await status(), 'api: ok');

    // These two skip unless the services are up, so a skip fails here.
    const passed = await appleTests(acme, services);
    assert.ok(passed.includes('testReadsTheAPIOverHTTP'), passed.join());
    assert.ok(passed.includes('testReadsSyncdOverItsSocket'), passed.join());

    // Proof that the page isn't making its answer up.
    await services.stopApi();
    assert.equal(await status(), 'api: not running');
  });

  // syncd was started with the README's own command. Only .nx/ is new.
  const { stdout } = await acme.run('git', ['status', '--porcelain']);
  const added = stdout.split('\n').filter((line) => line.startsWith('??'));
  assert.deepEqual(added, ['?? .nx/']);
});
