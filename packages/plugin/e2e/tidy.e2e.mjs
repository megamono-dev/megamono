/**
 * `megamono tidy` and `megamono health` from packed packages: break each thing
 * that tidy fixes, preview, apply, and check that `megamono:check` passes.
 */
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { resolveConsumerNpmCli } from '../../../tools/consumer-npm.mjs';

const workspace = resolve(import.meta.dirname, '../../..');
const require = createRequire(join(workspace, 'package.json'));
const root = mkdtempSync(join(tmpdir(), 'megamono-tidy-consumer-'));
const npmCli = resolveConsumerNpmCli();
const env = {
  ...Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !key.startsWith('NX_')),
  ),
  CI: 'false',
  NX_DAEMON: 'false',
  NX_ISOLATE_PLUGINS: 'false',
  npm_config_cache: process.env.MEGAMONO_NPM_CACHE ?? join(root, 'npm-cache'),
};
const execute = (file, args, cwd = root) =>
  execFileSync(file, args, {
    cwd,
    env,
    encoding: 'utf8',
    timeout: 900_000,
    maxBuffer: 16_000_000,
    stdio: 'pipe',
  });
const npm = (args, cwd = root) =>
  execute(process.execPath, [npmCli, ...args], cwd);
const git = (...args) =>
  execute('git', [
    '-c',
    'user.name=Fixture',
    '-c',
    'user.email=fixture@example.com',
    '-c',
    'commit.gpgsign=false',
    ...args,
  ]);
const commit = (message) => {
  git('add', '-A');
  git('commit', '-qm', message);
};
const put = (path, value) => {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(
    join(root, path),
    typeof value === 'string' ? value : `${JSON.stringify(value, null, 2)}\n`,
  );
};
const text = (path) => readFileSync(join(root, path), 'utf8');
const json = (path) => JSON.parse(text(path));
/** Every file Git would show, with its contents. */
const snapshot = () =>
  Object.fromEntries(
    git('ls-files', '-co', '--exclude-standard')
      .split('\n')
      // Init links .claude/skills to .agents/skills, whose files are listed too.
      .filter(
        (path) =>
          path &&
          existsSync(join(root, path)) &&
          statSync(join(root, path)).isFile(),
      )
      .sort()
      .map((path) => [
        path,
        createHash('sha256')
          .update(readFileSync(join(root, path)))
          .digest('hex'),
      ]),
  );
const megamono = (...args) => {
  const { status, stdout, stderr } = spawnSync(
    process.execPath,
    [join(root, 'node_modules/@megamono/cli/dist/bin.js'), ...args],
    { cwd: root, env, encoding: 'utf8', timeout: 900_000 },
  );
  return { status, stdout, stderr, output: `${stdout}\n${stderr}` };
};
/**
 * Runs `health --json` in a pipe and in a terminal, as a person and as Claude
 * Code: Nx prints something else for each. Only the report may be on stdout.
 */
const healthReport = (status) => {
  const errors = join(root, 'node_modules/.health-stderr');
  // Starts a program in a terminal, the same way on every platform.
  const inTerminal = `
import os, pty, sys
pid, terminal = pty.fork()
if pid == 0:
    os.execvp(sys.argv[1], sys.argv[1:])
while True:
    try:
        printed = os.read(terminal, 65536)
    except OSError:
        break
    if not printed:
        break
    sys.stdout.buffer.write(printed)
sys.stdout.flush()
sys.exit(os.waitstatus_to_exitcode(os.waitpid(pid, 0)[1]))
`;
  const command = [
    process.execPath,
    join(root, 'node_modules/@megamono/cli/dist/bin.js'),
    'health',
    '--json',
  ];
  const person = Object.fromEntries(
    Object.entries(env).filter(([key]) => !key.startsWith('CLAUDE')),
  );
  const reports = [person, { ...person, CLAUDECODE: '1' }].flatMap(
    (environment) =>
      [
        command,
        [
          'python3',
          '-c',
          inTerminal,
          'sh',
          '-c',
          // Leaves stdout on the terminal, and takes everything else away.
          'test -t 1 && exec "$@" 2>"$0"',
          errors,
          ...command,
        ],
      ].map(([file, ...args]) => {
        const result = spawnSync(file, args, {
          cwd: root,
          env: environment,
          encoding: 'utf8',
          timeout: 900_000,
        });
        assert.equal(result.status, status, result.stdout + result.stderr);
        return JSON.parse(result.stdout);
      }),
  );
  for (const report of reports) {
    assert.equal(report.purpose, 'validation');
    assert.equal(report.success, status === 0);
    assert.deepEqual(report, reports[0]);
  }
};
const document = (values) =>
  `---\n${Object.entries({
    visibility: 'internal',
    projects: ['web'],
    topics: ['architecture'],
    summary: 'A fixture.',
    date: '2026-01-05',
    supersedes: null,
    references: [],
    external_references: [],
    ...values,
  })
    .map(([key, value]) => `${key}: ${JSON.stringify(value)}`)
    .join('\n')}\n---\n\n# Fixture\n`;

try {
  const packed = Object.fromEntries(
    ['plugin', 'cli'].map((name) => [
      `@megamono/${name}`,
      `file:./${
        JSON.parse(
          npm(
            ['pack', '--ignore-scripts', '--json', '--pack-destination', root],
            join(workspace, 'packages', name),
          ),
        )[0].filename
      }`,
    ]),
  );
  put('package.json', {
    name: '@fixture/source',
    private: true,
    devDependencies: {
      ...packed,
      ...Object.fromEntries(
        ['nx', '@nx/devkit', '@nx/js', 'typescript'].map((name) => [
          name,
          require(`${name}/package.json`).version,
        ]),
      ),
    },
  });
  put('.gitignore', 'node_modules\nnpm-cache\n.nx\n*.tgz\n');
  put('nx.json', {});
  put('tsconfig.base.json', { compilerOptions: { baseUrl: '.', paths: {} } });
  npm([
    'install',
    '--ignore-scripts',
    '--no-audit',
    '--no-fund',
    '--legacy-peer-deps',
  ]);
  git('init', '-q', '-b', 'main');
  const nxManifest = join(root, 'node_modules/nx/package.json');
  const nxBin = resolve(
    dirname(nxManifest),
    json('node_modules/nx/package.json').bin.nx,
  );
  const nx = (...args) => execute(process.execPath, [nxBin, ...args]);
  nx(
    'g',
    '@megamono/plugin:workspace-init',
    '--only=docs,agents,lint,skills,health',
    '--bootstrap',
    '--yes',
    '--interactive=false',
  );
  put('apps/web/project.json', {
    name: 'web',
    projectType: 'application',
    tags: ['type:app', 'scope:shop', 'platform:web', 'visibility:internal'],
  });
  // A new repository with one product scope starts with flat docs.
  assert.equal(json('megamono.json').docs.layout, 'flat');
  put(
    'docs/specs/web-01-web.md',
    document({
      id: 'spec-web-0001',
      type: 'spec',
      status: 'accepted',
      projects: ['web', 'megamono', 'unused'],
    }),
  );
  put('packages/unused/project.json', {
    name: 'unused',
    projectType: 'library',
    tags: ['type:util', 'scope:shared'],
  });
  // The map was written before these projects were added.
  commit('init');
  const added = megamono('tidy', '--yes', '--json');
  assert.equal(added.status, 0, added.output);
  assert.deepEqual(
    JSON.parse(added.stdout).items.flatMap(({ fix }) => (fix ? [fix] : [])),
    // One item for each of the two indexes.
    ['docs-index', 'docs-index', 'agents-map'],
  );
  assert.match(text('AGENTS.md'), /apps\/web/);
  commit('start');
  nx('run', 'megamono:check');
  assert.equal(megamono('tidy').status, 0, 'tidy plans in a healthy workspace');
  assert.match(
    nx('run', 'megamono:tidy', '--output-style=static'),
    /megamono tidy/,
  );

  // Break each thing that tidy fixes.
  put('apps/web/project.json', {
    name: 'web',
    projectType: 'application',
    tags: ['scope:shop', 'platform:web'],
  });
  put('README.md', 'See [the plan](docs/plans/web-20260105-done.md).\n');
  put(
    'docs/plans/web-20260105-done.md',
    document({
      id: 'plan-web-20260105-done',
      type: 'plan',
      status: 'aborted',
    }),
  );
  put(
    'docs/reports/20260105-old.md',
    document({
      id: 'report-old-20260105T000000Z',
      type: 'report',
      status: 'generated',
      producer: 'fixture',
      generated_at: '2020-01-05T00:00:00.000Z',
    }),
  );
  put(
    'docs/specs/web-02-topic.md',
    document({
      id: 'spec-web-0002',
      type: 'spec',
      status: 'accepted',
      topics: ['checkout'],
    }),
  );
  // The skill and its hashes, as an older plugin would have left them.
  const skill = '.agents/skills/plan-sync';
  const currentSkill = text(`${skill}/SKILL.md`);
  put(`${skill}/SKILL.md`, `${currentSkill}\nOlder text.\n`);
  const registry = json('.megamono/artifacts.json');
  const entry = registry.artifacts.find(({ target }) => target === skill);
  const { hashArtifactFileSet } = createRequire(join(root, 'package.json'))(
    '@megamono/plugin',
  );
  entry.templateHash = entry.installedHash = hashArtifactFileSet(
    Object.fromEntries(
      entry.files.map((file) => [file, readFileSync(join(root, skill, file))]),
    ),
  );
  entry.sourceVersion = '0.0.0';
  put('.megamono/artifacts.json', registry);
  const unsaved = JSON.parse(megamono('tidy', '--json').stdout);
  assert.ok(
    unsaved.items.some(
      ({ safe, next }) => !safe && /uncommitted changes/.test(next),
    ),
    'a file with changes of its own is left for a person',
  );
  commit('break');
  const broken = snapshot();

  // Preview: nothing changes, and stdout has only the plan.
  const preview = megamono('tidy');
  assert.equal(preview.status, 0, preview.output);
  assert.match(preview.stdout, /Will fix with --yes/);
  const plan = megamono('tidy', '--json');
  assert.equal(plan.status, 0, plan.output);
  const planned = JSON.parse(plan.stdout);
  assert.deepEqual(
    [...new Set(planned.items.flatMap(({ fix }) => (fix ? [fix] : [])))].sort(),
    [
      'agents-map',
      'docs-archive-terminal',
      'docs-index',
      'docs-prune-expired',
      'managed-refresh',
      'tags-infer',
      'topics-extend',
    ],
    'every fix is in the plan',
  );
  put('notes.txt', 'Mine\n');
  const refused = megamono('tidy', '--yes');
  assert.equal(refused.status, 3, refused.output);
  assert.match(refused.output, /You have uncommitted changes/);
  rmSync(join(root, 'notes.txt'));
  assert.deepEqual(snapshot(), broken);
  const wrong = megamono('tidy', '--json', '--profile=nope');
  assert.equal(wrong.status, 2, wrong.output);
  assert.equal(JSON.parse(wrong.stdout).error.code, 'invalid-options');
  assert.notEqual(megamono('health').status, 0, 'check fails before tidy');
  healthReport(1);
  assert.deepEqual(snapshot(), broken, 'health changes no files');

  // A write that fails halfway leaves no trace.
  chmodSync(join(root, 'megamono.json'), 0o444);
  if (process.getuid?.() !== 0) {
    const halfway = megamono('tidy', '--yes', '--json');
    assert.equal(halfway.status, 1, halfway.output);
    assert.equal(JSON.parse(halfway.stdout).error.code, 'write-failed');
    assert.deepEqual(snapshot(), broken);
    assert.equal(git('status', '--porcelain'), '');
  }
  chmodSync(join(root, 'megamono.json'), 0o644);

  const applied = megamono('tidy', '--yes', '--json');
  assert.equal(applied.status, 0, applied.output);
  const result = JSON.parse(applied.stdout);
  assert.equal(result.status, 'applied');
  assert.equal(result.remaining.summary.safe, 0);
  assert.ok(result.items.some(({ fix }) => fix === 'docs-prune-expired'));
  const fixed = snapshot();
  assert.deepEqual(
    [...new Set([...Object.keys(broken), ...Object.keys(fixed)])]
      .filter((path) => broken[path] !== fixed[path])
      .sort(),
    [
      ...new Set(
        result.changes.flatMap(({ path, from }) =>
          from ? [path, from] : path,
        ),
      ),
    ].sort(),
    'tidy changes the files in its plan and no others',
  );
  assert.equal(text(`${skill}/SKILL.md`), currentSkill);
  assert.deepEqual(json('apps/web/project.json').tags.sort(), [
    'platform:web',
    'scope:shop',
    'type:app',
    'visibility:internal',
  ]);
  assert.match(
    text('docs/archives/plans/web-20260105-done.md'),
    /Terminal status/,
  );
  assert.equal(
    text('README.md'),
    'See [the plan](docs/archives/plans/web-20260105-done.md).\n',
  );
  nx('run', 'megamono:check');
  nx('run', 'megamono-docs:validate');
  nx('run', 'megamono-docs:index', '--check');

  healthReport(0);

  // Health runs both parts, and names what's left.
  const health = megamono('health');
  assert.equal(health.status, 0, health.output);
  assert.ok(
    json('.megamono/health.json').findings.some(
      ({ state, fingerprint }) =>
        state === 'orphaned' && fingerprint === 'unused',
    ),
    'megamono health reports the orphaned library',
  );
  assert.equal(
    json('.megamono/health.json').tidy.decisions,
    result.remaining.summary.decisions,
  );

  commit('tidy');
  const again = megamono('tidy', '--yes', '--json');
  assert.equal(again.status, 0, again.output);
  assert.deepEqual(JSON.parse(again.stdout).changes, []);
  assert.deepEqual(snapshot(), fixed);

  // A repository with its own project file can cache the check, and Nx then only
  // repeats what it printed.
  const managed = json('.megamono/artifacts.json');
  put('.megamono/artifacts.json', {
    ...managed,
    artifacts: managed.artifacts.filter(({ id }) => id !== 'core.project'),
  });
  const project = json('.megamono/project.json');
  project.targets.check.cache = true;
  put('.megamono/project.json', project);
  healthReport(0);
  console.log(
    'Packed tidy previews, refuses, rolls back, applies its plan once, and leaves megamono:check passing.',
  );
} catch (error) {
  console.error(error.stdout?.toString(), error.stderr?.toString());
  throw error;
} finally {
  if (process.env.MEGAMONO_E2E_KEEP === 'true')
    console.error(`Retained tidy fixture: ${root}`);
  else rmSync(root, { recursive: true, force: true });
}
