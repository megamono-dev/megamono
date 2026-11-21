import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const workspace = fileURLToPath(new URL('..', import.meta.url));
const packages = readdirSync(join(workspace, 'packages')).filter((name) => {
  const manifest = JSON.parse(
    readFileSync(join(workspace, 'packages', name, 'package.json'), 'utf8'),
  );
  return manifest.publishConfig?.access === 'public';
});

function fixture(t, { parent = 'pnpm.cjs', buildExit = 0 } = {}) {
  const root = realpathSync(
    mkdtempSync(join(tmpdir(), 'megamono yalc caller ')),
  );
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const bin = join(root, 'bin');
  const log = join(root, 'commands.jsonl');
  mkdirSync(bin);
  mkdirSync(join(root, 'tools'));
  for (const name of packages)
    mkdirSync(join(root, 'packages', name), { recursive: true });
  copyFileSync(
    join(workspace, 'tools/publish-yalc.mjs'),
    join(root, 'tools/publish-yalc.mjs'),
  );
  const put = (file, tool, exitCode = 0) => {
    writeFileSync(
      file,
      `#!/usr/bin/env node
import('node:fs').then(({appendFileSync}) => {
  appendFileSync(process.env.MEGAMONO_YALC_TEST_LOG, JSON.stringify({ tool: ${JSON.stringify(tool)}, args: process.argv.slice(2), cwd: process.cwd() }) + '\\n');
  process.exit(${exitCode});
});
`,
      { mode: 0o755 },
    );
  };
  const inherited = join(root, parent);
  const pnpmParent = parent === 'pnpm' || parent.startsWith('pnpm.');
  put(inherited, 'parent', pnpmParent ? buildExit : 44);
  put(join(bin, 'pnpm'), 'PATH-pnpm', pnpmParent ? 43 : buildExit);
  put(join(bin, 'yalc'), 'yalc');
  put(join(root, 'tools/write-build-info.mjs'), 'identity');
  put(join(root, 'tools/check-packed-exports.mjs'), 'exports');
  const result = spawnSync(
    process.execPath,
    [join(root, 'tools/publish-yalc.mjs')],
    {
      encoding: 'utf8',
      env: {
        ...process.env,
        PATH: [bin, dirname(process.execPath), process.env.PATH ?? ''].join(
          delimiter,
        ),
        npm_execpath: inherited,
        MEGAMONO_YALC_TEST_LOG: log,
      },
    },
  );
  const commands = readFileSync(log, 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
  return { result, commands, root };
}

for (const parent of ['pnpm.cjs', 'pnpm.mjs', 'pnpm.js', 'pnpm', 'pnpm.exe']) {
  test(`publishing retains the invoking ${parent} despite a stale PATH pnpm`, (t) => {
    const { result, commands, root } = fixture(t, { parent });
    assert.equal(result.status, 0, result.stderr);
    assert(!commands.some(({ tool }) => tool === 'PATH-pnpm'));
    assert.deepEqual(
      commands.slice(0, 4).map(({ tool }) => tool),
      ['yalc', 'parent', 'identity', 'exports'],
    );
    const build = commands.find(({ tool }) => tool === 'parent');
    assert.deepEqual(build.args.slice(0, 5), [
      'exec',
      'nx',
      'run-many',
      '-t',
      'build',
    ]);
    const published = commands.filter(
      ({ tool, args }) => tool === 'yalc' && args[0] === 'publish',
    );
    assert.deepEqual(
      published.map(({ cwd }) => cwd).sort(),
      packages.map((name) => join(root, 'packages', name)).sort(),
    );
    assert.match(result.stdout, /Published all Megamono packages to yalc/);
  });
}

test('an npm parent is never executed as the pnpm build CLI', (t) => {
  const { result, commands } = fixture(t, { parent: 'npm-cli.js' });
  assert.equal(result.status, 0, result.stderr);
  assert(commands.some(({ tool }) => tool === 'PATH-pnpm'));
  assert(!commands.some(({ tool }) => tool === 'parent'));
});

test('a failed build stops identity generation, packing and publication', (t) => {
  const { result, commands } = fixture(t, { buildExit: 42 });
  assert.equal(result.status, 1);
  assert.deepEqual(
    commands.map(({ tool }) => tool),
    ['yalc', 'parent'],
  );
  assert.match(result.stderr, /exited with code 42/);
  assert.doesNotMatch(result.stdout, /Published all/);
});
