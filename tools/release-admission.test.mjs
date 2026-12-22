import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { createRequire } from 'node:module';
import { delimiter, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';
import { indexes, newestNode } from './newest-node.mjs';

const runner = fileURLToPath(new URL('./qualify-release.mjs', import.meta.url));
const { satisfies } = createRequire(
  new URL('../packages/cli/package.json', import.meta.url),
)('semver');

const root = new URL('../', import.meta.url);
const json = (path) => JSON.parse(readFileSync(new URL(path, root), 'utf8'));
const { runtimePolicy } = json('packages/plugin/compatibility.json');
const supportedLines = Object.entries(runtimePolicy.node.lines)
  .filter(([, { eol }]) => eol >= runtimePolicy.node.dataAsOf)
  .map(([line]) => line);

/** Everything wrong with a manifest's `engines`: it takes a minimum and no maximum. */
function engineProblems({ name, engines }) {
  if (!engines?.node) return [`${name} declares no engines.node`];
  return Object.entries(engines).flatMap(([engine, range]) =>
    satisfies('999999.0.0', range)
      ? []
      : [`${name} engines.${engine} has an upper bound: ${range}`],
  );
}

// Read from disk, so a new package is covered the day it's added.
const publishedPackages = readdirSync(new URL('packages/', root), {
  withFileTypes: true,
})
  .filter(
    (entry) =>
      entry.isDirectory() &&
      existsSync(new URL(`packages/${entry.name}/package.json`, root)),
  )
  .map((entry) => json(`packages/${entry.name}/package.json`))
  .filter((manifest) => !manifest.private);

test('no published package has an upper bound in engines', () => {
  assert(publishedPackages.length >= 10);
  assert.deepEqual(
    [...publishedPackages, json('package.json')].flatMap(engineProblems),
    [],
  );
  for (const range of [
    '>=22 <27',
    '>=24 <25 || >=26 <27',
    '^26.0.0',
    '26.x',
    '26.15.1',
  ])
    for (const engine of ['node', 'pnpm', 'npm'])
      assert.equal(
        engineProblems({
          name: 'capped',
          engines: { node: '>=22', [engine]: range },
        }).length,
        1,
        `${engine} ${range}`,
      );
});

test('every published package starts at the policy minimum and keeps its Nx range', () => {
  for (const manifest of publishedPackages) {
    assert.equal(
      manifest.engines.node,
      `>=${runtimePolicy.node.minimum.split('.', 1)[0]}`,
      manifest.name,
    );
    for (const peer of ['nx', '@nx/devkit'])
      if (manifest.peerDependencies?.[peer])
        assert(
          !satisfies('26.0.0', manifest.peerDependencies[peer]),
          `${manifest.name} ${peer} peer`,
        );
  }
});

test('the repository pins the Node it recommends', () => {
  assert.equal(
    readFileSync(new URL('.nvmrc', root), 'utf8').trim(),
    runtimePolicy.node.recommended,
  );
  assert(
    satisfies(
      runtimePolicy.node.recommended,
      json('package.json').engines.node,
    ),
  );
});

test('the blocking workflow covers the published Node 26 compatibility anchors', () => {
  const workflow = parse(
    readFileSync(
      new URL('../.github/workflows/nx-compatibility.yml', import.meta.url),
      'utf8',
    ),
  );
  const registry = JSON.parse(
    readFileSync(
      new URL('../packages/plugin/compatibility.json', import.meta.url),
      'utf8',
    ),
  );
  assert.deepEqual(
    workflow.jobs.stable.strategy.matrix.include.map((entry) => ({
      ...entry,
      node: String(entry.node),
    })),
    registry.compatibilityTests.stable,
  );
  assert.deepEqual(
    registry.compatibilityTests.stable
      .filter((entry) => entry.node === '26')
      .map((entry) => entry.nx),
    ['22.2.3', '23.3.1', '24.0.4'],
  );
  const minimum = runtimePolicy.node.minimum.split('.', 1)[0];
  const covered = workflow.jobs.stable.strategy.matrix.include.map(({ node }) =>
    String(node),
  );
  // The minimum and every supported line, and one lane past its end of life.
  assert(covered.includes(minimum));
  assert.deepEqual(
    supportedLines.filter((line) => !covered.includes(line)),
    [],
  );
  assert.equal(
    covered.filter((line) => !supportedLines.includes(line)).length,
    1,
  );
  assert.deepEqual(
    workflow.jobs.portfolio.strategy.matrix.node.map(String),
    supportedLines,
  );
  assert(
    workflow.jobs.portfolio.steps.some(
      (step) =>
        step.if === `matrix.node == ${minimum}` &&
        step.run?.includes('create-megamono/e2e/selection-matrix'),
    ),
  );
  const node26 = workflow.jobs.node26;
  assert.notEqual(node26['continue-on-error'], true);
  assert(node26.steps.some((step) => step.with?.['node-version'] === 26));
  for (const tasks of ['build', 'lint test']) {
    const step = node26.steps.find((step) =>
      step.run?.includes(`nx run-many -t ${tasks} `),
    );
    assert(
      step?.run.includes('--skip-nx-cache'),
      `${tasks} must execute on Node 26`,
    );
  }
  assert(
    node26.steps.some(
      (step) =>
        step.run?.includes(
          'create-megamono:e2e-selection-matrix-local-registry',
        ) &&
        step.env?.MEGAMONO_MATRIX_CASES === 'packages-pnpm,web-npm' &&
        step.env?.MEGAMONO_MATRIX_VERIFY === 'build',
    ),
  );
});

test('every workflow that runs megamono:check asks for the newest Node patch', () => {
  // In CI the check rejects a vulnerable Node, and a runner can cache one.
  const jobs = {
    'ci.yml': ['plan', 'linux'],
    'release.yml': ['release'],
    'release-qualification.yml': ['qualify'],
    'nx-compatibility.yml': ['stable', 'portfolio', 'node26', 'future'],
  };
  for (const [file, names] of Object.entries(jobs)) {
    const workflow = parse(
      readFileSync(new URL(`.github/workflows/${file}`, root), 'utf8'),
    );
    for (const name of names) {
      const setup = workflow.jobs[name].steps.findLast((step) =>
        step.uses?.startsWith('actions/setup-node@'),
      );
      assert.equal(setup.with['check-latest'], true, `${file} ${name}`);
    }
  }
});

test('the newest Node lane reports and never blocks', () => {
  const { newest } = parse(
    readFileSync(
      new URL('.github/workflows/nx-compatibility.yml', root),
      'utf8',
    ),
  ).jobs;
  assert.equal(newest['continue-on-error'], true);
  assert.equal(
    newest.if,
    "github.event_name == 'schedule' || github.event_name == 'workflow_dispatch'",
  );
  assert.deepEqual(newest.strategy.matrix.channel, Object.keys(indexes));
  assert.equal(newest['runs-on'], 'ubuntu-latest');
  for (const script of [
    'packages/plugin/e2e/nx-compatibility.e2e.mjs',
    'packages/create-megamono/e2e/selection-matrix-local-registry.e2e.mjs',
  ])
    assert(
      newest.steps.some((step) => step.run === `node ${script}`),
      script,
    );
  assert.equal(
    newestNode([
      { version: 'v26.15.1' },
      { version: 'v27.0.0-alpha.0.4.0' },
      { version: 'v27.0.0-alpha.0.3.0' },
      { version: 'v24.24.0' },
    ]),
    '27.0.0-alpha.0.4.0',
  );
  assert.equal(
    newestNode([
      { version: 'v28.0.0-nightly20261221aaaaaaaaaa' },
      { version: 'v28.0.0-nightly20261222c3a70ab0ab' },
    ]),
    '28.0.0-nightly20261222c3a70ab0ab',
  );
  assert.throws(() => newestNode([]), /lists no versions/);
});

test('consumer runtime switches never execute the authoring pnpm cache CLI', () => {
  const workflow = parse(
    readFileSync(
      new URL('../.github/workflows/nx-compatibility.yml', import.meta.url),
      'utf8',
    ),
  );
  for (const job of ['stable', 'portfolio']) {
    const steps = workflow.jobs[job].steps;
    const authoring = steps.find(
      (step) => step.uses === 'actions/setup-node@v5',
    );
    assert.equal(authoring.with['node-version'], 24);
    assert.equal(authoring.with.cache, 'pnpm');
    const consumerIndex = steps.findIndex(
      (step) => step.with?.['node-version'] === '${{ matrix.node }}',
    );
    assert(consumerIndex > 0);
    assert.equal(steps[consumerIndex].with['package-manager-cache'], false);
    for (const step of steps.slice(consumerIndex + 1)) {
      if (step.run?.includes('pnpm exec'))
        assert.match(step.if ?? '', /matrix\.node == 24/);
    }
  }
});

function qualify(t, refusedCommand, phase = 'checks') {
  const directory = mkdtempSync(join(tmpdir(), 'megamono-release-admission-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const bin = join(directory, 'bin');
  const log = join(directory, 'commands.jsonl');
  mkdirSync(bin);
  const pnpm = join(bin, 'pnpm');
  writeFileSync(
    pnpm,
    `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(args) + '\\n');
if (args.join(' ') === ${JSON.stringify(refusedCommand)}) process.exit(42);
`,
  );
  chmodSync(pnpm, 0o755);
  const result = spawnSync(process.execPath, [runner], {
    encoding: 'utf8',
    env: {
      ...process.env,
      PATH: `${bin}${delimiter}${process.env.PATH ?? ''}`,
      MEGAMONO_QUALIFY_PHASE: phase,
    },
  });
  return {
    result,
    commands: readFileSync(log, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line)),
  };
}

test('a failed installed-artifact check prevents audit, builds, and release qualification', (t) => {
  const { result, commands } = qualify(t, 'run tooling:check');
  assert.notEqual(result.status, 0);
  assert.deepEqual(commands, [['run', 'tooling:check']]);
});

test('a failed tooling consumer fixture prevents audit, builds, and release qualification', (t) => {
  const { result, commands } = qualify(t, 'run tooling:test');
  assert.notEqual(result.status, 0);
  assert.deepEqual(commands, [
    ['run', 'tooling:check'],
    ['run', 'tooling:test'],
  ]);
});

test('an unignored advisory prevents builds and release qualification', (t) => {
  const { result, commands } = qualify(t, 'run security:audit');
  assert.notEqual(result.status, 0);
  assert.deepEqual(commands, [
    ['run', 'tooling:check'],
    ['run', 'tooling:test'],
    ['run', 'security:audit'],
  ]);
});

test('a failed packed Expo qualification prevents subsequent release consumers', (t) => {
  const refused =
    'exec nx run @megamono/plugin:e2e-expo-consumer --skip-nx-cache --output-style=stream';
  const { result, commands } = qualify(t, refused, 'consumers');
  assert.notEqual(result.status, 0);
  assert.equal(commands.at(-1).join(' '), refused);
  assert(
    !commands.some((args) =>
      args.includes('@megamono/plugin:e2e-convert-local-registry'),
    ),
  );
});
