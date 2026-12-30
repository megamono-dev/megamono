import { execFileSync, spawn, spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  expect,
  it,
  vi,
  describe,
} from 'vitest';
import { gitEnvironment, listWorktrees } from './git-worktrees.js';
import { packageManagerAdapter } from './package-manager.js';
import {
  addWorktree,
  listAll,
  pruneWorktrees,
  removeWorktree,
  setupWorktree,
  type WorktreeResult,
} from './worktree.js';
import { daemonLeftovers, readDaemon, stopDaemon } from './worktree-daemon.js';
import * as daemon from './worktree-daemon.js';
import * as disk from './worktree-disk.js';
import * as change from './worktree-git.js';
import {
  applyRemovals,
  planRemovals,
  type RemovalContext,
} from './worktree-removal.js';
import { renderWorktreeReport, worktreeExitCode } from './worktree-report.js';
import { SettingsError, worktreeSettings } from './worktree-settings.js';
import type { SetupIo } from './worktree-setup.js';
import { baseBranch, mergedState, staleWorktrees } from './worktree-state.js';

// The plugin has Ajv, and this package doesn't need it to run.
const { default: Ajv2020 } = createRequire(
  join(__dirname, '../../../plugin/package.json'),
)('ajv/dist/2020');
const validate = new Ajv2020({ strict: false }).compile(
  JSON.parse(
    readFileSync(
      join(__dirname, '../../schemas/worktree-report.schema.json'),
      'utf8',
    ),
  ),
);
// Each test runs Git dozens of times.
vi.setConfig({ testTimeout: 60_000 });

const DAY = 24 * 60 * 60 * 1000;
const kept = {
  HOME: process.env.HOME,
  GIT_CONFIG_GLOBAL: process.env.GIT_CONFIG_GLOBAL,
  GIT_CONFIG_NOSYSTEM: process.env.GIT_CONFIG_NOSYSTEM,
};

let base: string;
let root: string;
let worktrees: string;
let ran: string[];
let exitCode: number;

const io: SetupIo = {
  say: () => undefined,
  run: async (command, args, cwd) => {
    ran.push(`${command} ${args.join(' ')} in ${cwd}`);
    return { exitCode };
  },
  read: async () => ({ exitCode: 1 }),
  packageManager: async () => 'pnpm',
};
const plan = { yes: false, deleteBranch: false };
const go = { yes: true, deleteBranch: false };

const git = (args: readonly string[], cwd = root) =>
  execFileSync('git', [...args], {
    cwd,
    encoding: 'utf8',
    env: gitEnvironment(),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
function put(path: string, content: string, folder = root) {
  const file = join(folder, path);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, content);
}
const commitEmpty = (cwd: string) =>
  git(['commit', '-q', '--allow-empty', '-m', 'Empty'], cwd);
function commit(message: string, cwd = root) {
  git(['add', '-A'], cwd);
  git(['commit', '-q', '-m', message], cwd);
}
async function add(branch: string) {
  const { report } = checked(await addWorktree(root, branch, {}, io));
  return report.setup?.path as string;
}
/** Every report has to be what the schema says, and has to print. */
function checked(result: WorktreeResult): WorktreeResult {
  expect(validate(result.report), JSON.stringify(validate.errors)).toBe(true);
  expect(renderWorktreeReport(result.report)).toContain('megamono worktree');
  return result;
}
const reasons = ({ report }: WorktreeResult) =>
  report.refused.flatMap((entry) => entry.reasons.map(({ code }) => code));
const remove = async (target: string, options = plan, cwd = root) =>
  checked(await removeWorktree(cwd, target, options));

beforeAll(() => {
  process.env.GIT_CONFIG_NOSYSTEM = '1';
});
beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'megamono-worktrees-')));
  root = join(base, 'shop');
  worktrees = join(base, 'shop.worktrees');
  ran = [];
  exitCode = 0;
  mkdirSync(join(base, 'home'));
  process.env.HOME = join(base, 'home');
  process.env.GIT_CONFIG_GLOBAL = join(base, 'gitconfig');
  writeFileSync(
    join(base, 'gitconfig'),
    '[user]\n\tname = Fixture\n\temail = f@example.com\n',
  );
  put('package.json', '{ "scripts": { "dev": "vite" } }');
  put('nx.json', '{ "defaultBase": "main" }');
  put('.gitignore', 'node_modules\n.nx\n.env.local\n/inside\n');
  put('src/index.ts', 'one\n');
  git(['init', '-q', '-b', 'main']);
  commit('Start');
  git(['init', '-q', '--bare', '-b', 'main', join(base, 'remote.git')]);
  git(['remote', 'add', 'origin', join(base, 'remote.git')]);
  git(['push', '-q', '-u', 'origin', 'main']);
});
afterEach(() => rmSync(base, { recursive: true, force: true }));
afterAll(() => {
  for (const [name, value] of Object.entries(kept))
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
});

describe('worktree add', () => {
  it('starts a new branch from the latest commit on the remote', async () => {
    const other = join(base, 'other');
    git(['clone', '-q', join(base, 'remote.git'), other]);
    put('src/new.ts', 'new\n', other);
    commit('Newer', other);
    git(['push', '-q'], other);

    const { report } = checked(await addWorktree(root, 'feat/a', {}, io));
    expect(report).toMatchObject({
      status: 'ok',
      setup: {
        path: join(worktrees, 'feat/a'),
        branch: 'feat/a',
        base: 'origin/main',
        created: 'new-branch',
        next: [`cd ${join(worktrees, 'feat/a')}`, 'pnpm run dev'],
      },
    });
    expect(existsSync(join(worktrees, 'feat/a/src/new.ts'))).toBe(true);
    expect(ran).toEqual([
      `pnpm install --frozen-lockfile in ${join(worktrees, 'feat/a')}`,
    ]);
    // Without this, a plain `git push` would go to main.
    expect(() =>
      git(['rev-parse', '--abbrev-ref', 'feat/a@{upstream}']),
    ).toThrow();
  });

  it('checks out a branch that exists, here or on the remote', async () => {
    git(['branch', 'local']);
    git(['push', '-q', 'origin', 'main:remote-only']);
    const local = checked(await addWorktree(root, 'local', {}, io));
    expect(local.report.setup?.created).toBe('local-branch');
    const remote = checked(await addWorktree(root, 'remote-only', {}, io));
    expect(remote.report.setup?.created).toBe('remote-branch');
    await expect(
      addWorktree(root, 'local', { path: join(base, 'x') }, io),
    ).rejects.toThrow(/checked out already, in .*local\. To prepare it/);
  });

  it('starts from another ref, but not for a branch that exists', async () => {
    git(['branch', 'old']);
    put('src/index.ts', 'two\n');
    commit('Two');
    const { report } = await addWorktree(root, 'fix', { from: 'old' }, io);
    expect(git(['rev-parse', 'HEAD'], report.setup?.path)).toBe(
      git(['rev-parse', 'old']),
    );
    await expect(
      addWorktree(root, 'old', { from: 'main' }, io),
    ).rejects.toThrow(/exists already, so --from/);
    await expect(
      addWorktree(root, 'new', { from: 'nowhere' }, io),
    ).rejects.toThrow("Git doesn't know nowhere");
    expect(existsSync(join(worktrees, 'new'))).toBe(false);
  });

  it.each(['-b', 'a..b', 'a b', '@{-1}', '../up'])(
    'refuses %j as a branch',
    async (branch) => {
      await expect(addWorktree(root, branch, {}, io)).rejects.toThrow(
        "isn't a name that a branch can have",
      );
    },
  );

  it('keeps out of folders with files, and out of checkouts', async () => {
    put('taken/file', '', base);
    await expect(
      addWorktree(root, 'a', { path: join(base, 'taken') }, io),
    ).rejects.toThrow("isn't an empty folder");
    await expect(
      addWorktree(root, 'a', { path: 'packages/a' }, io),
    ).rejects.toThrow("Git doesn't ignore it there");
    symlinkSync(root, join(base, 'link'));
    await expect(
      addWorktree(root, 'a', { path: join(base, 'link/packages/a') }, io),
    ).rejects.toThrow("Git doesn't ignore it there");
    expect(git(['branch', '--list', 'a'])).toBe('');
    // A folder that Git ignores is fine.
    const { report } = await addWorktree(root, 'a', { path: 'inside/a' }, io);
    expect(report.status).toBe('ok');
  });

  it('goes on when the remote is away, and says so', async () => {
    git(['remote', 'set-url', 'origin', join(base, 'gone.git')]);
    const { report } = checked(await addWorktree(root, 'a', {}, io));
    expect(report.status).toBe('ok');
    expect(report.setup?.warnings[0]).toMatch(
      /^Fetching origin failed, so main can be out of date here\. Git says: fatal/,
    );
  });

  it('never prints the password in a remote address', async () => {
    git(['remote', 'set-url', 'origin', 'nope://me:hunter2@example.com/a.git']);
    const { report } = checked(await addWorktree(root, 'a', {}, io));
    expect(JSON.stringify(report)).not.toContain('hunter2');
  });

  it('uses the worktrees folder in megamono.json', async () => {
    put(
      'megamono.json',
      '{ "worktrees": { "directory": "../all/{repo}/trees" } }',
    );
    expect(await add('a')).toBe(join(base, 'all/shop/trees/a'));
    put('megamono.json', '{ "worktrees": { "directory": "../{branch}" } }');
    await expect(addWorktree(root, 'b', {}, io)).rejects.toThrow('{repo}');
  });

  it('works from a bare repository', async () => {
    const bare = join(base, 'remote.git');
    const { report } = checked(await addWorktree(bare, 'a', {}, io));
    expect(report.setup?.path).toBe(join(base, 'remote.worktrees/a'));
    expect(
      checked(listAll(bare)).report.worktrees.map(({ bare }) => bare),
    ).toEqual([true, false]);
  });
});

describe('worktree setup', () => {
  const settings = (copy: readonly string[]) =>
    put('megamono.json', JSON.stringify({ worktrees: { copy } }));

  it('distinguishes an absent copy list from a malformed settings object', () => {
    for (const source of [
      '[]',
      'null',
      '42',
      '{"worktrees":null}',
      '{"worktrees":false}',
      '{"worktrees":[]}',
    ]) {
      put('megamono.json', source);
      expect(() => worktreeSettings(root), source).toThrow(SettingsError);
    }
    for (const source of ['{}', '{"worktrees":{}}']) {
      put('megamono.json', source);
      expect(worktreeSettings(root).copy).toEqual([]);
    }
  });

  it('copies local files, and never overwrites one', async () => {
    settings(['.env.local', 'apps/api/.env.local', 'nope', 'src']);
    commit('Settings');
    git(['push', '-q']);
    put('.env.local', 'A=1');
    chmodSync(join(root, '.env.local'), 0o600);
    put('apps/api/.env.local', 'B=1');
    const { report } = checked(await addWorktree(root, 'a', {}, io));
    const path = report.setup?.path as string;
    expect(report.setup).toMatchObject({
      copied: ['.env.local', 'apps/api/.env.local'],
      notCopied: [
        { path: 'nope', why: "it isn't in the main checkout" },
        { path: 'src', why: "it isn't a file" },
      ],
    });
    expect(lstatSync(join(path, '.env.local')).mode & 0o777).toBe(0o600);
    put('.env.local', 'A=mine', path);
    const again = checked(await setupWorktree(path, undefined, io));
    expect(again.report.setup?.copied).toEqual([]);
    expect(readFileSync(join(path, '.env.local'), 'utf8')).toBe('A=mine');
  });

  it("also copies what only the main checkout's settings list", async () => {
    settings(['.env.local']);
    commit('Settings');
    git(['push', '-q']);
    // Nobody has committed this list yet.
    settings(['.env.local', 'certs/dev.pem']);
    put('.env.local', 'A=1');
    put('certs/dev.pem', 'B');
    const { report } = checked(await addWorktree(root, 'a', {}, io));
    expect(report.setup).toMatchObject({
      copied: ['.env.local', 'certs/dev.pem'],
      notCopied: [],
    });
    const path = report.setup?.path as string;
    expect(readFileSync(join(path, 'certs/dev.pem'), 'utf8')).toBe('B');
    // One that was made some other way gets them too.
    rmSync(join(path, 'certs'), { recursive: true });
    const again = checked(await setupWorktree(path, undefined, io));
    expect(again.report.setup?.copied).toEqual(['certs/dev.pem']);
  });

  it("goes on when the main checkout's settings are broken, and says so", async () => {
    settings(['.env.local']);
    commit('Settings');
    git(['push', '-q']);
    git(['worktree', 'add', '-q', '-b', 'a', join(base, 'a')]);
    put('.env.local', 'A=1');
    put('megamono.json', '{');
    const { report } = checked(await setupWorktree(join(base, 'a'), '.', io));
    expect(report).toMatchObject({
      status: 'ok',
      setup: { copied: ['.env.local'] },
    });
    expect(report.setup?.warnings).toContain(
      `The main checkout's list of files to copy wasn't used. ${join(root, 'megamono.json')} isn't valid JSON, so its worktree settings can't be read.`,
    );
  });

  it("warns when it can't open the main checkout's copy list", async () => {
    if (process.getuid?.() === 0) return;
    settings(['.env.local']);
    commit('Settings');
    git(['push', '-q']);
    const path = join(base, 'a');
    git(['worktree', 'add', '-q', '-b', 'a', path]);
    put('.env.local', 'A=1');
    const file = join(root, 'megamono.json');
    chmodSync(file, 0);
    try {
      const { report } = checked(await setupWorktree(path, '.', io));
      expect(report.setup?.copied).toEqual(['.env.local']);
      expect(report.setup?.warnings).toContain(
        `The main checkout's list of files to copy wasn't used. Can't read ${file}. Check the file and its permissions.`,
      );
    } finally {
      chmodSync(file, 0o600);
    }
  });

  it('never copies through a link', async () => {
    settings(['.env.local', 'linked/.env.local', 'out/.env.local']);
    commit('Settings');
    git(['push', '-q']);
    put('secret', 'S', base);
    put('there/.env.local', 'S', base);
    symlinkSync(join(base, 'secret'), join(root, '.env.local'));
    symlinkSync(join(base, 'there'), join(root, 'linked'));
    put('out/.env.local', 'O');
    git(['worktree', 'add', '-q', '-b', 'a', join(base, 'a')]);
    symlinkSync(join(base, 'home'), join(base, 'a/out'));
    const { report } = checked(await setupWorktree(join(base, 'a'), '.', io));
    expect(report.setup?.notCopied.map(({ why }) => why)).toEqual([
      "it's a link",
      "it's behind a link",
      'its folder here is behind a link',
    ]);
    expect(readdirSync(join(base, 'home'))).toEqual([]);
  });

  it('refuses a path outside of the workspace', async () => {
    settings(['../secret']);
    const { report } = checked(await setupWorktree(root, undefined, io));
    expect(report).toMatchObject({ status: 'failed' });
    expect(report.error?.message).toContain('worktrees.copy');
  });

  it('warns about a copied file that Git would add', async () => {
    settings(['local.txt']);
    commit('Settings');
    git(['push', '-q']);
    put('local.txt', '');
    const { report } = await addWorktree(root, 'a', {}, io);
    expect(report.setup?.warnings).toContain(
      "Git doesn't ignore local.txt, so it shows up as a new file. Add it to .gitignore.",
    );
  });

  it('fails when the install does', async () => {
    exitCode = 1;
    const result = checked(await setupWorktree(root, undefined, io));
    expect(worktreeExitCode(result.report)).toBe(1);
    expect(result.report.error?.message).toContain(
      'pnpm install --frozen-lockfile failed',
    );
  });

  it("fails when the worktree wouldn't share Nx's cache", async () => {
    put('node_modules/@megamono/plugin/package.json', '{}');
    put('node_modules/@megamono/plugin/dist/setup.js', '');
    const answer = (shared: boolean) =>
      setupWorktree(root, undefined, {
        ...io,
        read: async () => ({
          exitCode: 0,
          stdout: JSON.stringify({
            cache: { location: { shared }, findings: [] },
            cacheText: 'megamono cache status',
            env: [],
          }),
        }),
      });
    expect(checked(await answer(true)).report.status).toBe('ok');
    const { report, cacheText } = checked(await answer(false));
    expect(report.status).toBe('failed');
    expect(renderWorktreeReport(report, { cacheText })).toContain(
      '\nmegamono cache status\n',
    );
  });

  it('prepares the workspace in a folder of the repository', async () => {
    put('web/package.json', '{}');
    put('web/nx.json', '{ "defaultBase": "main" }');
    put('web/megamono.json', '{ "worktrees": { "copy": [".env.local"] } }');
    commit('Web');
    git(['push', '-q']);
    put('web/.env.local', 'A=1');
    const { report } = await addWorktree(join(root, 'web'), 'a', {}, io);
    expect(ran).toEqual([
      `pnpm install --frozen-lockfile in ${join(worktrees, 'a/web')}`,
    ]);
    expect(report.setup?.copied).toEqual(['.env.local']);
    expect(existsSync(join(worktrees, 'a/web/.env.local'))).toBe(true);
  });
});

describe('merged', () => {
  const state = (path: string) =>
    mergedState(
      path,
      git(['rev-parse', 'HEAD'], path).trim(),
      baseBranch(root),
    );
  const change = (path: string, name: string) => {
    put(`src/${name}.ts`, `${name}\n`, path);
    commit(name, path);
  };

  it('knows a merge, a rebase and a squash', async () => {
    const [merge, rebase, squash, open, fresh] = [
      await add('merge'),
      await add('rebase'),
      await add('squash'),
      await add('open'),
      await add('fresh'),
    ];
    for (const [path, name] of [
      [merge, 'merge'],
      [rebase, 'rebase'],
      [squash, 'squash'],
      [open, 'open'],
    ])
      change(path, name);
    change(squash, 'squash-two');
    git(['merge', '-q', '--no-ff', '-m', 'Merge', 'merge']);
    git(['cherry-pick', 'rebase']);
    git(['merge', '-q', '--squash', 'squash']);
    git(['commit', '-q', '-m', 'Squash (#3)']);
    git(['push', '-q']);
    expect([merge, rebase, squash, open, fresh].map(state)).toEqual([
      'yes',
      'yes',
      'yes',
      'no',
      'no-commits',
    ]);
    // One more commit, and it isn't finished any more.
    change(squash, 'squash-three');
    expect(state(squash)).toBe('no');
  });

  it('counts what a merge commit changed by hand', async () => {
    const path = await add('a');
    change(path, 'feature');
    const feature = git(['rev-parse', 'HEAD'], path).trim();
    change(root, 'other');
    git(['push', '-q']);
    git(['merge', '-q', '--no-commit', '--no-ff', 'origin/main'], path);
    put('src/index.ts', 'by hand\n', path);
    commit('Merge main', path);
    git(['cherry-pick', feature]);
    git(['push', '-q']);
    expect(state(path)).toBe('no');
    const result = checked(
      await pruneWorktrees(root, { ...go, deleteBranch: true, merged: true }),
    );
    expect(result.report.plan).toEqual([]);
    expect(existsSync(path)).toBe(true);
    // The whole of it is on main now, so it's finished.
    git(['merge', '-q', '--squash', 'a']);
    git(['commit', '-q', '-m', 'A (#1)']);
    expect(state(path)).toBe('yes');
  });

  it('counts spaces, and where a line is', async () => {
    const start = 'function run() {\n  if (x) {\n    a();\n  }\n}\n';
    put('src/index.ts', start);
    commit('Run');
    git(['push', '-q']);
    const inside = await add('inside');
    const tabs = await add('tabs');
    put('src/index.ts', start.replace('a();\n', 'a();\n    b();\n'), inside);
    commit('B', inside);
    put('src/index.ts', start.replace('    a();', '\ta();'), tabs);
    commit('Tabs', tabs);
    put('src/index.ts', start.replace('  }\n', '  }\n  b();\n'));
    commit('B');
    put('src/index.ts', start.replace('    a();', '  a();'));
    commit('Spaces');
    git(['push', '-q']);
    expect([inside, tabs].map(state)).toEqual(['no', 'no']);
  });

  it('needs every commit, and every kind of change', async () => {
    const path = await add('a');
    change(path, 'one');
    const first = git(['rev-parse', 'HEAD'], path).trim();
    change(path, 'two');
    git(['cherry-pick', first]);
    expect(state(path)).toBe('no');
    git(['cherry-pick', 'a']);
    expect(state(path)).toBe('yes');

    const mode = await add('mode');
    change(mode, 'three');
    chmodSync(join(mode, 'src/index.ts'), 0o755);
    commit('Run it', mode);
    git(['cherry-pick', 'mode~1']);
    expect(state(mode)).toBe('no');
    git(['cherry-pick', 'mode']);
    expect(state(mode)).toBe('yes');

    git(['push', '-q']);
    const less = await add('less');
    change(less, 'four');
    rmSync(join(less, 'src/index.ts'));
    commit('Less', less);
    git(['cherry-pick', 'less~1']);
    expect(state(less)).toBe('no');
    git(['cherry-pick', 'less']);
    expect(state(less)).toBe('yes');
  });

  it('knows a squash into a file that main changed too', async () => {
    const lines = Array.from({ length: 30 }, (_, line) => `line ${line}`);
    const text = (changes: Record<number, string>) =>
      `${lines.map((line, index) => changes[index] ?? line).join('\n')}\n`;
    put('src/index.ts', text({}));
    commit('Lines');
    git(['push', '-q']);
    const path = await add('a');
    put('src/index.ts', text({ 2: 'branch' }), path);
    commit('Branch', path);
    // The same words as elsewhere in the file, so only the place is new.
    const place = await add('place');
    put('src/index.ts', text({ 2: 'line 20' }), place);
    commit('Place', place);
    put('src/index.ts', text({ 25: 'main' }));
    commit('Main');
    expect(state(path)).toBe('no');
    expect(state(place)).toBe('no');
    git(['merge', '-q', '--squash', 'a']);
    git(['commit', '-q', '-m', 'A (#1)']);
    // What comes later on main doesn't take it back.
    put('src/index.ts', 'something else\n');
    commit('Later');
    expect(state(path)).toBe('yes');
  });

  it('is never finished for the base branch itself', async () => {
    git(['switch', '-q', '-c', 'elsewhere']);
    git(['worktree', 'add', '-q', join(base, 'main'), 'main']);
    change(join(base, 'main'), 'on-main');
    git(['push', '-q', 'origin', 'main']);
    expect(checked(listAll(root)).report.worktrees[1].merged).toBe(
      'no-commits',
    );
    expect(staleWorktrees(root, listWorktrees(root) ?? [])).toEqual([]);
    expect(
      reasons(await remove('main', { yes: true, deleteBranch: true })),
    ).toEqual(['branch-not-merged']);
  });
});

describe('worktree remove', () => {
  it('shows a plan, and only removes with --yes', async () => {
    const path = await add('feat/deep/a');
    const { report } = await remove('feat/deep/a');
    expect(report.status).toBe('planned');
    expect(report.plan[0].paths.map(({ path }) => path)).toEqual([
      path,
      join(root, '.git/worktrees/a'),
      join(worktrees, 'feat/deep'),
      join(worktrees, 'feat'),
    ]);
    expect(existsSync(path)).toBe(true);
    const done = await remove(path, go);
    expect(done.report.status).toBe('applied');
    expect(done.report.removed).toEqual(
      report.plan[0].paths.map(({ path }) => path),
    );
    expect(readdirSync(worktrees)).toEqual([]);
    expect(git(['branch', '--list', 'feat/deep/a'])).toContain('feat/deep/a');
  });

  it('refuses a worktree with work in it', async () => {
    const path = await add('a');
    put('new.txt', '', path);
    expect(reasons(await remove('a', go))).toEqual(['uncommitted-changes']);
    commit('New', path);
    expect(reasons(await remove('a', go))).toEqual(['unpushed-commits']);
    git(['push', '-q', 'origin', 'a'], path);
    expect(reasons(await remove('a'))).toEqual([]);
    expect(
      reasons(await remove('a', { yes: true, deleteBranch: true })),
    ).toEqual(['branch-not-merged']);
    // Git can be told to say nothing about a file.
    git(['update-index', '--assume-unchanged', 'src/index.ts'], path);
    put('src/index.ts', 'hidden\n', path);
    expect(reasons(await remove('a', go))).toEqual(['uncommitted-changes']);
    expect(existsSync(path)).toBe(true);
  });

  it('refuses when only untracked files are hidden by a setting', async () => {
    const path = await add('a');
    git(['config', 'status.showUntrackedFiles', 'no']);
    put('new.txt', '', path);
    expect(reasons(await remove('a', go))).toEqual(['uncommitted-changes']);
  });

  it('refuses the main checkout, and the one it runs in', async () => {
    const path = await add('a');
    expect(reasons(await remove('main', go))).toEqual(['main-checkout']);
    expect(reasons(await remove(root, go))).toEqual(['main-checkout']);
    expect(reasons(await remove('a', go, join(path, 'src')))).toEqual([
      'current-folder',
    ]);
  });

  it('refuses a locked one, and one in the middle of a merge', async () => {
    const path = await add('a');
    git(['worktree', 'lock', '--reason', 'on a USB drive', path]);
    const locked = await remove('a', go);
    expect(reasons(locked)).toEqual(['locked']);
    expect(renderWorktreeReport(locked.report)).toContain('on a USB drive');
    git(['worktree', 'unlock', path]);
    writeFileSync(join(root, '.git/worktrees/a/MERGE_HEAD'), '');
    expect(reasons(await remove('a', go))).toContain('git-operation');
  });

  it('refuses one with another checkout or repository in it', async () => {
    const path = await add('a');
    git(['worktree', 'add', '-q', '-b', 'b', join(path, 'inside/b')]);
    expect(reasons(await remove('a', go))).toEqual(['contains-repository']);
    git(['worktree', 'remove', join(path, 'inside/b')]);
    git(['init', '-q', join(path, 'inside/deep/repository')]);
    expect(reasons(await remove('a', go))).toEqual(['contains-repository']);
  });

  it('finds a repository in every kind of folder', async () => {
    const path = await add('a');
    const nested = async (folder: string) => {
      const repository = join(path, 'node_modules', folder);
      git(['clone', '-q', join(base, 'remote.git'), repository]);
      put('work.txt', 'mine', repository);
      commit('Work', repository);
      const { report } = await remove('a', go);
      expect(report.refused[0].reasons[0]).toMatchObject({
        code: 'contains-repository',
        message: expect.stringContaining(`node_modules/${folder}`),
      });
      rmSync(repository, { recursive: true });
    };
    await nested('repositories');
    await nested('checkouts/one');
    await nested('.hidden/deep/two');
    // A worktree of another repository has a file there.
    put('.git', 'gitdir: /nowhere', join(path, 'node_modules/linked'));
    expect(reasons(await remove('a', go))).toEqual(['contains-repository']);
    rmSync(join(path, 'node_modules/linked'), { recursive: true });
    git(['init', '-q', '--bare', join(path, 'node_modules/backup')]);
    expect(reasons(await remove('a', go))).toEqual(['contains-repository']);
    rmSync(join(path, 'node_modules/backup'), { recursive: true });
    expect(reasons(await remove('a'))).toEqual([]);
  });

  it('only passes a downloaded repository that nobody worked in', async () => {
    const path = await add('a');
    const checkouts = '.nx/apple/app/checkouts/dependency';
    const repository = join(path, checkouts);
    git(['clone', '-q', join(base, 'remote.git'), repository]);
    expect(reasons(await remove('a'))).toEqual(['contains-repository']);
    // Swift writes this next to what it downloads.
    put('.nx/apple/app/workspace-state.json', '{}', path);
    expect(reasons(await remove('a'))).toEqual([]);
    put('src/index.ts', 'patched\n', repository);
    expect(reasons(await remove('a'))).toEqual(['contains-repository']);
    git(['stash', '-q'], repository);
    expect(reasons(await remove('a'))).toEqual(['contains-repository']);
    git(['stash', 'drop', '-q'], repository);
    expect(reasons(await remove('a'))).toEqual([]);
    commitEmpty(repository);
    git(['reset', '-q', '--hard', 'origin/main'], repository);
    // Only its reflog knows about that commit now.
    expect(reasons(await remove('a'))).toEqual(['contains-repository']);
  });

  it('refuses folders that a delete would stop at', async () => {
    if (process.getuid?.() === 0) return;
    const path = await add('a');
    put('node_modules/mod/file.txt', '', path);
    const folder = join(path, 'node_modules/mod');
    try {
      chmodSync(folder, 0o500);
      const result = await remove('a', go);
      expect(reasons(result)).toEqual(['read-only-folder']);
      expect(renderWorktreeReport(result.report)).toContain('chmod -R u+w');
      chmodSync(folder, 0);
      expect(reasons(await remove('a', go))).toEqual(['unreadable']);
    } finally {
      chmodSync(folder, 0o700);
    }
    expect(existsSync(join(folder, 'file.txt'))).toBe(true);
  });

  it('says what is gone when Git stops halfway', async () => {
    if (process.getuid?.() === 0) return;
    const path = await add('a');
    put('node_modules/mod/file.txt', '', path);
    const repository = listWorktrees(root) ?? [];
    const context: RemovalContext = {
      worktrees: repository,
      base: baseBranch(root),
      prefix: '',
      cwd: root,
      directory: worktrees,
      copy: [],
      deleteBranch: false,
      deleted: [],
    };
    const plans = planRemovals(
      [{ worktree: repository[1], merged: 'no-commits' }],
      context,
    );
    const folder = join(path, 'node_modules/mod');
    // It becomes read-only between the last check and Git's delete.
    const access = vi.spyOn(disk, 'folderProblems').mockReturnValue({
      repositories: [],
      unreadable: [],
      readOnly: [],
    });
    try {
      chmodSync(folder, 0o500);
      const { removed, problems } = await applyRemovals(plans, context);
      expect(removed).toEqual([join(root, '.git/worktrees/a')]);
      expect(problems[0]).toContain('only partly removed');
      expect(problems[0]).toContain('node_modules');
      expect(problems[0]).toContain(repository[1].head);
      for (const name of readdirSync(path)) expect(problems[0]).toContain(name);
    } finally {
      access.mockRestore();
      chmodSync(folder, 0o700);
    }
  });

  it('says what to do about a folder that is gone', async () => {
    rmSync(await add('a'), { recursive: true });
    const result = await remove('a', go);
    expect(reasons(result)).toEqual(['gone']);
    expect(renderWorktreeReport(result.report)).toContain('git worktree prune');
  });

  it("refuses a folder that isn't that worktree any more", async () => {
    const path = await add('a');
    rmSync(path, { recursive: true });
    symlinkSync(root, path);
    expect(reasons(await remove('a', go))).toContain('behind-a-link');
    rmSync(path);
    mkdirSync(path);
    put('mine.txt', 'mine', path);
    expect(reasons(await remove('a', go))).toEqual(['unreadable']);
    expect(existsSync(join(path, 'mine.txt'))).toBe(true);
    expect(existsSync(join(root, 'src/index.ts'))).toBe(true);
  });

  it('deletes links in a worktree, and not what they lead to', async () => {
    const path = await add('a');
    put('outside/file.txt', 'mine', base);
    mkdirSync(join(path, 'node_modules'));
    symlinkSync(join(base, 'outside'), join(path, 'node_modules/linked'));
    expect((await remove('a', go)).report.status).toBe('applied');
    expect(readFileSync(join(base, 'outside/file.txt'), 'utf8')).toBe('mine');
  });

  it('says so when another command removes the same one', async () => {
    const path = await add('a');
    const { changeGit } = change;
    const both = vi
      .spyOn(change, 'changeGit')
      .mockImplementation((folder, args) => {
        changeGit(folder, args);
        return changeGit(folder, args);
      });
    const gone = `a is gone already. Something else removed it.`;
    try {
      const { report } = await remove('a', go);
      expect(both).toHaveBeenCalledOnce();
      expect(report.error?.message).toBe(gone);
      expect(existsSync(path)).toBe(false);
    } finally {
      both.mockRestore();
    }
    await add('b');
    const { report } = await remove('b', {
      ...go,
      beforeRemoving: () => {
        git(['worktree', 'remove', join(worktrees, 'b')]);
      },
    } as typeof go);
    expect(report.error?.message).toBe(gone.replace('a', 'b'));
  });

  it('refuses one with commits that someone left behind', async () => {
    const path = join(base, 'loose');
    git(['worktree', 'add', '-q', '--detach', path]);
    put('work.txt', 'work\n', path);
    commit('Work', path);
    const hash = git(['rev-parse', 'HEAD'], path).trim();
    git(['switch', '-q', '-c', 'other', 'main'], path);
    for (const options of [plan, go]) {
      const { report } = await remove(path, options);
      expect(report.refused[0].reasons).toEqual([
        {
          code: 'left-behind-commits',
          message: `No branch, tag, remote or stash has these commits, so they could be lost: ${hash}. To keep one with those before it, run: git branch <name> <commit>. If they can go, use git worktree remove yourself.`,
        },
      ]);
    }
    const pruned = checked(
      await pruneWorktrees(root, { ...go, merged: false, olderThan: 0 }),
    );
    expect(reasons(pruned)).toEqual(['left-behind-commits']);
    git(['update-ref', 'refs/worktree/mine', hash], path);
    expect((await remove(path)).report.refused[0].reasons[1].message).toContain(
      `${hash} (refs/worktree/mine)`,
    );
    git(['branch', 'kept', hash]);
    const { report } = await remove(path, go);
    expect(report.status).toBe('applied');
    expect(report.plan[0].replacedCommits).toEqual([]);
  });

  it('names the commits that an amend replaced', async () => {
    const path = await add('a');
    put('work.txt', 'work\n', path);
    commit('Work', path);
    const hash = git(['rev-parse', 'HEAD'], path).trim();
    git(['commit', '-q', '--amend', '-m', 'Better'], path);
    git(['push', '-q', 'origin', 'a'], path);
    const result = await remove('a');
    expect(result.report.plan[0].replacedCommits).toEqual([hash]);
    expect(renderWorktreeReport(result.report)).toContain(
      `No branch has these older commits any more: ${hash}`,
    );
    expect((await remove('a', go)).report.status).toBe('applied');
  });

  describe('with --delete-branch', () => {
    const both = { yes: true, deleteBranch: true };
    let made: string;
    let lost: string;
    /** `a` is merged, and someone reset a commit away in `made`. */
    beforeEach(async () => {
      made = await add('a');
      put('wrong.txt', 'wrong\n', made);
      commit('Lost', made);
      lost = git(['rev-parse', 'HEAD'], made).trim();
      git(['reset', '-q', '--hard', 'HEAD~1'], made);
      put('work.txt', 'work\n', made);
      commit('Work', made);
      git(['push', '-q', 'origin', 'a:main'], made);
      git(['fetch', '-q']);
    });

    it('counts a commit that only the history of the branch has', async () => {
      const { report } = await remove('a', both);
      expect(report.refused[0].reasons).toEqual([
        {
          code: 'left-behind-commits',
          message: `Only the history of a branch that would be deleted has these commits: ${lost}. Leave out --delete-branch to keep that branch and its history. Or keep one with those before it, with: git branch <name> <commit>.`,
        },
      ]);
      // Both ways forward from the message work.
      expect((await remove('a')).report.plan[0].replacedCommits).toEqual([
        lost,
      ]);
      git(['branch', 'keep', lost]);
      expect((await remove('a', both)).report.status).toBe('applied');
    });

    it('does so in another worktree than the one it was made in', async () => {
      git(['switch', '-q', '-c', 'next'], made);
      const other = join(base, 'other');
      git(['worktree', 'add', '-q', other, 'a']);
      expect(reasons(await remove(other, both))).toEqual([
        'left-behind-commits',
      ]);
      const pruned = checked(
        await pruneWorktrees(root, { ...both, merged: true }),
      );
      expect(reasons(pruned)).toEqual([
        'left-behind-commits',
        'left-behind-commits',
      ]);
      expect(pruned.report.removed).toEqual([]);
      git(['branch', 'keep', lost]);
      const again = checked(
        await pruneWorktrees(root, { ...both, merged: true }),
      );
      expect(again.report.status).toBe('applied');
      expect(again.report.plan.map(({ branch }) => branch).sort()).toEqual([
        'a',
        'next',
      ]);
      expect(git(['branch', '--format=%(refname:short)'])).toBe('keep\nmain\n');
    });
  });

  describe('with local settings', () => {
    const secret = 'sk-do-not-print';
    const changed = `TOKEN=${secret}-changed\n`;
    /** The reasons for one worktree. No output may hold a value. */
    const why = (result: WorktreeResult) => {
      expect(JSON.stringify(result.report)).not.toContain(secret);
      expect(renderWorktreeReport(result.report)).not.toContain(secret);
      return result.report.refused.flatMap((entry) =>
        entry.reasons.map(({ code, message }) => `${code}: ${message}`),
      );
    };
    const lost = (files: string) =>
      `local-settings: It has local settings that would be lost: ${files}. Copy what you need to the main checkout, or keep it somewhere else and delete it here. Then run the command again.`;

    beforeEach(() => {
      put('megamono.json', '{ "worktrees": { "copy": ["certs/dev.pem"] } }');
      put(
        '.gitignore',
        'node_modules\n.nx\n.env*\n!.env.example\ncerts\n/inside\n',
      );
      put('.env.example', 'TOKEN=\n');
      commit('Settings');
      git(['push', '-q']);
      put('.env.local', `TOKEN=${secret}\n`);
      put('certs/dev.pem', secret);
    });

    it("removes it when they're the same in the main checkout", async () => {
      const path = await add('a');
      put('.env.local', `TOKEN=${secret}\n`, path);
      put('node_modules/x/.env', changed, path);
      expect(existsSync(join(path, 'certs/dev.pem'))).toBe(true);
      const result = await remove('a', go);
      expect(why(result)).toEqual([]);
      // A folder that's ignored as a whole is named as one.
      expect(result.report.plan[0].onlyHere).toEqual(['certs/']);
      expect(result.report.status).toBe('applied');
    });

    it('refuses ones that are different, or only there', async () => {
      const path = await add('a');
      put('.env.local', changed, path);
      put('certs/dev.pem', changed, path);
      put('apps/api/.env.test', changed, path);
      const all =
        ".env.local (differs from the one in the main checkout), apps/api/.env.test (isn't in the main checkout), certs/dev.pem (differs from the one in the main checkout)";
      for (const options of [plan, go]) {
        const result = await remove('a', options);
        expect(why(result)).toEqual([lost(all)]);
        expect(worktreeExitCode(result.report)).toBe(3);
        expect(readFileSync(join(path, '.env.local'), 'utf8')).toBe(changed);
      }
      // Each way forward from the message works.
      put('.env.local', changed);
      put('certs/dev.pem', changed);
      rmSync(join(path, 'apps/api/.env.test'));
      const result = await remove('a', go);
      expect(why(result)).toEqual([]);
      expect(result.report.status).toBe('applied');
    });

    it('goes by what a link leads to', async () => {
      const path = await add('a');
      put('outside.env', changed, base);
      symlinkSync(join(base, 'outside.env'), join(path, '.env.local'));
      expect(why(await remove('a'))).toEqual([]);
      rmSync(join(path, '.env.local'));
      put('.env.shared', changed, path);
      symlinkSync('.env.shared', join(path, '.env.local'));
      const shared = ".env.shared (isn't in the main checkout)";
      expect(why(await remove('a'))).toEqual([
        lost(
          `.env.local (differs from the one in the main checkout), ${shared}`,
        ),
      ]);
      // The main checkout's one is gone too, when it leads here.
      rmSync(join(root, '.env.local'));
      symlinkSync(join(path, '.env.shared'), join(root, '.env.local'));
      expect(why(await remove('a'))).toEqual([
        lost(
          `.env.local (the one in the main checkout is a link to it), ${shared}`,
        ),
      ]);
    });

    it('knows the local secrets of Cloudflare', async () => {
      const path = await add('a');
      put('.gitignore', '*\n', join(path, 'api'));
      for (const name of ['.dev.vars', '.dev.vars.staging', '.dev.varsity'])
        put(`api/${name}`, changed, path);
      put('api/prod.env', changed, path);
      const result = await remove('a');
      expect(result.report.refused[0].reasons[0].message).toContain(
        "api/.dev.vars (isn't in the main checkout), api/.dev.vars.staging (isn't in the main checkout). Copy",
      );
      expect(why(result)[0]).toContain('local-settings');
      for (const name of ['.dev.vars', '.dev.vars.staging'])
        put(`api/${name}`, changed);
      expect(
        (await remove('a')).report.refused.flatMap((entry) =>
          entry.reasons.filter(({ code }) => code === 'local-settings'),
        ),
      ).toEqual([]);
    });

    it("counts one that can't be read as different", async () => {
      if (process.getuid?.() === 0) return;
      const path = await add('a');
      put('.env.local', `TOKEN=${secret}\n`, path);
      chmodSync(join(path, '.env.local'), 0);
      expect(why(await remove('a', go))).toEqual([
        lost(".env.local (can't be read, so it counts as different)"),
      ]);
      expect(existsSync(join(path, '.env.local'))).toBe(true);
    });

    it("refuses an edited file that only the main checkout's settings listed", async () => {
      put('.git/info/exclude', 'local.json\n');
      const list = (copy: readonly string[]) =>
        put('megamono.json', JSON.stringify({ worktrees: { copy } }));
      list(['local.json']);
      put('local.json', secret);
      const path = await add('a');
      // Neither this checkout nor the worktree lists it.
      const third = await add('third');
      const from = () => remove('a', plan, third);
      expect(why(await from())).toEqual([]);
      put('local.json', changed, path);
      const refused = [
        lost('local.json (differs from the one in the main checkout)'),
      ];
      expect(why(await from())).toEqual(refused);
      // It was copied, so it still counts when the list is gone.
      list([]);
      expect(why(await from())).toEqual(refused);
    });

    it('keeps manually created settings when the main list cannot be read from a third checkout', async () => {
      const path = await add('a');
      const third = await add('third');
      put('.git/info/exclude', 'local.json\n');
      put('megamono.json', '{ "worktrees": { "copy": ["local.json"] } }');
      put('local.json', changed, path);
      expect(why(await remove('a', plan, third))).toEqual([
        lost("local.json (isn't in the main checkout)"),
      ]);
      const file = join(root, 'megamono.json');
      for (const [source, message] of [
        [
          '{',
          `${file} isn't valid JSON, so its worktree settings can't be read.`,
        ],
        [
          '{"worktrees":[{"copy":["local.json"]}]}',
          `worktrees in ${file} must be a JSON object.`,
        ],
      ]) {
        put('megamono.json', source);
        const refused = [`unreadable: ${message}`];
        expect(why(await remove('a', plan, third))).toEqual(refused);
        expect(why(await remove('a', go, third))).toEqual(refused);
        const pruned = checked(
          await pruneWorktrees(third, { ...go, merged: false, olderThan: 0 }),
        );
        expect(
          pruned.report.refused.some(
            (item) =>
              item.path === path &&
              item.reasons.some(({ code }) => code === 'unreadable'),
          ),
        ).toBe(true);
        expect(readFileSync(join(path, 'local.json'), 'utf8')).toBe(changed);
      }
    });

    it('lets go of a copy that nobody edited', async () => {
      const path = await add('a');
      put('certs/dev.pem', changed);
      expect(why(await remove('a'))).toEqual([]);
      const record = readFileSync(
        join(root, '.git/worktrees/a/megamono-copied.json'),
        'utf8',
      );
      expect(record).toContain('certs/dev.pem');
      expect(record).not.toContain(secret);
      put('certs/dev.pem', `${secret}-edited`, path);
      expect(reasons(await remove('a'))).toEqual(['local-settings']);
      put('certs/dev.pem', secret, path);
      expect(reasons(await remove('a'))).toEqual([]);
      // Now this copy is the only one.
      rmSync(join(root, 'certs/dev.pem'));
      expect(reasons(await remove('a'))).toEqual(['local-settings']);
    });

    it.each(['before', 'while'])(
      'checks again %s it stops the daemon',
      async (when) => {
        const path = await add('a');
        put('.env.local', `TOKEN=${secret}\n`, path);
        const edit = () => put('.env.local', changed, path);
        const stop = vi
          .spyOn(daemon, 'stopDaemon')
          .mockImplementation(async () => {
            if (when === 'while') edit();
            return true;
          });
        try {
          const { report } = checked(
            await removeWorktree(root, 'a', {
              ...go,
              beforeRemoving: () => {
                if (when === 'before') edit();
              },
            }),
          );
          expect(report.status).toBe('failed');
          expect(report.error?.message).toContain('.env.local (differs');
          expect(report.removed).toEqual([]);
          expect(JSON.stringify(report)).not.toContain(secret);
          expect(readFileSync(join(path, '.env.local'), 'utf8')).toBe(changed);
        } finally {
          stop.mockRestore();
        }
      },
    );

    it('is skipped by prune, which goes on with the others', async () => {
      const [first, kept, last] = [
        await add('first'),
        await add('kept'),
        await add('last'),
      ];
      put('.env.local', changed, kept);
      const result = checked(
        await pruneWorktrees(root, { ...go, merged: false, olderThan: 0 }),
      );
      expect(result.report.status).toBe('applied');
      expect(why(result)).toEqual([
        lost('.env.local (differs from the one in the main checkout)'),
      ]);
      expect([first, kept, last].map((path) => existsSync(path))).toEqual([
        false,
        true,
        false,
      ]);
    });
  });

  it('names every ignored path, except what tools make again', async () => {
    put(
      '.gitignore',
      [
        ...['node_modules', '.nx', '.env*.local', '.wrangler', '.vercel'],
        ...['tmp', 'dist', 'target', 'vendor', '.venv', '*.log', '.next'],
        '.cache',
      ].join('\n'),
    );
    put('crates/a/Cargo.toml', '');
    commit('Ignore');
    git(['push', '-q']);
    const path = await add('a');
    const mine = [
      '.wrangler/state/v3/d1/db.sqlite',
      '.vercel/project.json',
      'tmp/notes.md',
      'dist/index.js',
      'server.log',
      '.cache/x',
      '.nx/notes.md',
      // Without the file that says which tool made it, it could be anything.
      'target/plan.md',
      'vendor/ours.php',
    ];
    const rebuilt = [
      'node_modules/a/index.js',
      '.nx/cache/1/terminal',
      '.nx/workspace-data/x.db',
      '.next/build',
      'crates/a/target/debug/a',
      'crates/a/target/.rustc_info.json',
      '.venv/pyvenv.cfg',
    ];
    for (const file of [...mine, ...rebuilt]) put(file, 'x', path);
    const { report } = await remove('a');
    const named = [
      '.cache/',
      '.nx/notes.md',
      '.vercel/',
      '.wrangler/',
      'dist/',
      'server.log',
      'target/',
      'tmp/',
      'vendor/',
    ];
    expect([...report.plan[0].onlyHere].sort()).toEqual(named);
    const text = renderWorktreeReport(report);
    for (const name of named) expect(text).toContain(name);
    // A new one after the plan is something nobody has seen.
    const late = await remove('a', {
      ...go,
      beforeRemoving: () => put('late.log', 'x', path),
    } as typeof go);
    expect(late.report.error?.message).toContain('late.log is new');
    expect(existsSync(join(path, 'late.log'))).toBe(true);
  });

  it("names a file that the main checkout's one is a link to", async () => {
    const path = await add('a');
    // Otherwise Git names the folder as a whole.
    put('inside/tracked.txt', '', path);
    put('inside/data.db', 'data', path);
    put('inside/same.db', 'data', path);
    put('inside/same.db', 'data');
    symlinkSync(join(path, 'inside/data.db'), join(root, 'inside/data.db'));
    put('.gitignore', 'node_modules\n.nx\n/inside/*.db\n', path);
    put('.gitignore', 'node_modules\n.nx\n/inside/*.db\n');
    commit('Ignore', path);
    git(['push', '-q', 'origin', 'a'], path);
    const { report } = await remove('a');
    expect(report.plan[0].onlyHere).toEqual(['inside/data.db']);
  });

  it('gives the commit of what it removes, also without a branch', async () => {
    const path = await add('a');
    put('a.txt', 'a\n', path);
    commit('A', path);
    git(['switch', '-q', '--detach'], path);
    git(['cherry-pick', 'a']);
    const hash = git(['rev-parse', 'HEAD'], path).trim();
    const { report } = await remove(path, go);
    expect(report.status).toBe('applied');
    expect(report.plan[0]).toMatchObject({ branch: null, commit: hash });
    expect(renderWorktreeReport({ ...report, status: 'planned' })).toContain(
      `commit  ${hash}`,
    );
  });

  it('deletes a merged branch when asked, and says where it was', async () => {
    const path = await add('a');
    put('a.txt', '', path);
    commit('A', path);
    git(['merge', '-q', '--squash', 'a']);
    git(['commit', '-q', '-m', 'A (#1)']);
    const commitHash = git(['rev-parse', 'a']).trim();
    const { report } = await remove('a', { yes: true, deleteBranch: true });
    expect(report.status).toBe('applied');
    expect(report.plan[0].deleteBranch).toEqual({
      name: 'a',
      commit: commitHash,
    });
    expect(git(['branch', '--list', 'a'])).toBe('');
  });

  it('leaves alone what changed after the plan', async () => {
    const path = await add('a');
    const { report } = await remove('a', {
      ...go,
      beforeRemoving: () => put('late.txt', '', path),
    } as typeof go);
    expect(report.status).toBe('failed');
    expect(report.error?.message).toContain('late.txt');
    expect(report.removed).toEqual([]);
    expect(existsSync(join(path, 'late.txt'))).toBe(true);
  });

  it('leaves alone a commit made after the plan, also a pushed one', async () => {
    const path = await add('a');
    const { report } = await remove('a', {
      ...go,
      beforeRemoving: () => {
        put('late.txt', 'late', path);
        commit('Late', path);
        git(['push', '-q', 'origin', 'a'], path);
      },
    } as typeof go);
    expect(report.error?.message).toContain('It changed after the plan');
    expect(report.removed).toEqual([]);
    expect(existsSync(join(path, 'late.txt'))).toBe(true);
  });

  it('keeps a branch that is not at the commit in the plan', async () => {
    await add('a');
    const all = listWorktrees(root) ?? [];
    const context: RemovalContext = {
      worktrees: all,
      base: baseBranch(root),
      prefix: '',
      cwd: root,
      directory: worktrees,
      copy: [],
      deleteBranch: false,
      deleted: [],
    };
    const [removal] = planRemovals(
      [{ worktree: all[1], merged: 'yes' }],
      context,
    );
    const { problems } = await applyRemovals(
      [{ ...removal, deleteBranch: { name: 'a', commit: '0'.repeat(40) } }],
      context,
    );
    expect(problems).toEqual(["The branch a wasn't deleted. It has changed."]);
    expect(git(['branch', '--list', 'a'])).toContain('a');
  });

  it('asks which one, when a name is a branch and a folder', async () => {
    await add('a');
    git(['worktree', 'add', '-q', '-b', 'b', join(root, 'inside/a')]);
    await expect(
      removeWorktree(join(root, 'inside'), 'a', plan),
    ).rejects.toThrow('Give the full path');
    await expect(removeWorktree(root, 'nope', plan)).rejects.toThrow(
      'No worktree has the branch or the path nope',
    );
  });
});

describe('worktree prune', () => {
  const prune = async (
    options: { merged?: boolean; olderThan?: number; yes?: boolean },
    now?: number,
  ) =>
    checked(
      await pruneWorktrees(
        root,
        { merged: false, yes: false, deleteBranch: false, ...options },
        now,
      ),
    );
  const paths = ({ report }: WorktreeResult) =>
    report.plan.map(({ branch }) => branch);

  it('takes merged ones, old ones, or those that are both', async () => {
    const done = await add('done');
    const open = await add('open');
    for (const [path, name] of [
      [done, 'done'],
      [open, 'open'],
    ]) {
      put(`${name}.txt`, '', path);
      commit(name, path);
      git(['push', '-q', 'origin', name], path);
    }
    git(['merge', '-q', 'done']);
    await add('fresh');
    expect(paths(await prune({ merged: true }))).toEqual(['done']);
    expect(paths(await prune({ olderThan: 3 }))).toEqual([]);
    const later = Date.now() + 4 * DAY;
    expect(paths(await prune({ olderThan: 3 }, later))).toEqual([
      'done',
      'fresh',
      'open',
    ]);
    expect(paths(await prune({ merged: true, olderThan: 3 }, later))).toEqual([
      'done',
    ]);
  });

  it('removes the clean ones, and names the others', async () => {
    const first = await add('group/a');
    const second = await add('group/b');
    const busy = await add('busy');
    put('new.txt', '', busy);
    const result = await prune({ olderThan: 0, yes: true });
    expect(result.report.status).toBe('applied');
    expect([first, second, busy].map((path) => existsSync(path))).toEqual([
      false,
      false,
      true,
    ]);
    expect(reasons(result)).toEqual(['uncommitted-changes']);
    // Empty only once both are gone.
    expect(existsSync(join(worktrees, 'group'))).toBe(false);
  });
});

describe('while the Nx daemon stops', () => {
  /** Both commands, for a worktree without a branch. */
  const commands = {
    remove: () => remove(join(base, 'loose'), go),
    prune: async () =>
      checked(
        await pruneWorktrees(root, { ...go, merged: false, olderThan: 0 }),
      ),
  };
  const names = ['remove', 'prune'] as const;
  let path: string;
  beforeEach(() => {
    path = join(base, 'loose');
    git(['worktree', 'add', '-q', '--detach', path]);
  });

  /** What someone can do in the seconds that this takes, and what it says. */
  const changes: Record<string, readonly [() => void, string]> = {
    'a commit': [() => commitEmpty(path), 'It changed after the plan'],
    'a commit that was left again': [
      () => {
        commitEmpty(path);
        git(['reset', '-q', '--hard', 'main'], path);
      },
      'No branch, tag, remote or stash has',
    ],
    'a commit that was amended and then left': [
      () => {
        commitEmpty(path);
        git(['commit', '-q', '--amend', '--allow-empty', '-m', 'B'], path);
        git(['branch', 'keep'], path);
        git(['switch', '-q', '--detach', 'main'], path);
      },
      'It changed after the plan',
    ],
    'another branch': [
      () => git(['switch', '-q', '-c', 'late'], path),
      'It changed after the plan',
    ],
    'an ignored file': [() => put('.nx/new.db', '', path), '.nx/new.db is new'],
    'an unsaved change': [() => put('src/index.ts', 'x', path), 'uncommitted'],
    'local settings': [() => put('.env.local', 'x', path), '.env.local'],
    'a lock': [() => git(['worktree', 'lock', path]), "It's locked"],
    'an unfinished merge': [
      () => put('.git/worktrees/loose/MERGE_HEAD', ''),
      "merge isn't finished",
    ],
    'another daemon': [
      () => {
        put(
          '.nx/workspace-data/d/server-process.json',
          JSON.stringify({ processId: process.pid }),
          path,
        );
        vi.spyOn(daemon, 'readDaemon').mockReturnValue({
          pid: process.pid,
          running: true,
        });
      },
      'An Nx daemon has started in it',
    ],
  };

  it.each(names.flatMap((name) => Object.keys(changes).map((c) => [name, c])))(
    '%s sees %s',
    async (name, change) => {
      const [make, message] = changes[change];
      const stop = vi
        .spyOn(daemon, 'stopDaemon')
        .mockImplementation(async () => {
          make();
          return true;
        });
      try {
        const { report } = await commands[name as 'remove' | 'prune']();
        expect(stop).toHaveBeenCalledOnce();
        expect(report.status).toBe('failed');
        expect(report.error?.message).toContain('was left alone');
        expect(report.error?.message).toContain(message);
        expect(report.removed).toEqual([]);
        expect(existsSync(join(path, 'src/index.ts'))).toBe(true);
      } finally {
        vi.restoreAllMocks();
      }
    },
  );

  it.each(names)(
    '%s sees a commit made during the last check',
    async (name) => {
      const { onlyHere } = disk;
      let stopped = false;
      vi.spyOn(daemon, 'stopDaemon').mockImplementation(async () => {
        stopped = true;
        return true;
      });
      vi.spyOn(disk, 'onlyHere').mockImplementation((folder, main) => {
        // The one that compares with the main checkout comes last.
        if (stopped && main !== undefined) commitEmpty(path);
        return onlyHere(folder, main);
      });
      try {
        const { report } = await commands[name]();
        expect(report.error?.message).toContain('It changed after the plan');
        expect(report.removed).toEqual([]);
        expect(existsSync(path)).toBe(true);
      } finally {
        vi.restoreAllMocks();
      }
    },
  );

  it.each(names)('%s waits for a slow one, and looks again', async (name) => {
    // Like Nx's, it ends when its file is gone. This one is slow, and commits.
    put(
      'daemon/server/start.js',
      `const { execFileSync } = require('node:child_process');
const { existsSync, writeFileSync } = require('node:fs');
const git = (...args) => execFileSync('git', args, { stdio: 'ignore' });
setInterval(() => {
  if (existsSync('.nx/workspace-data/d/server-process.json')) return;
  git('commit', '-q', '--allow-empty', '-m', 'Late');
  writeFileSync('.nx/new.db', 'work');
  setTimeout(() => process.exit(), 300);
}, 50);`,
      base,
    );
    const slow = spawn(
      process.execPath,
      [join(base, 'daemon/server/start.js')],
      { cwd: path, stdio: 'ignore' },
    );
    const ended = new Promise((done) => slow.once('exit', done));
    try {
      const file = '.nx/workspace-data/d/server-process.json';
      put(file, JSON.stringify({ processId: slow.pid }), path);
      const { report } = await commands[name]();
      expect(report.plan[0].daemon).toBe(slow.pid);
      expect(report.removed).toEqual([]);
      expect(report.error?.message).toContain('It changed after the plan');
      expect(readFileSync(join(path, '.nx/new.db'), 'utf8')).toBe('work');
      expect(git(['log', '-1', '--format=%s'], path)).toBe('Late\n');
      await ended;
    } finally {
      slow.kill();
    }
  });
});

describe('the Nx daemon', () => {
  const daemonFile = (folder: string) =>
    join(folder, '.nx/workspace-data/d/server-process.json');

  it('never stops a process that only has the same number', async () => {
    // What a daemon left behind, with a number that is another program now.
    const other = spawn(process.execPath, ['-e', 'setTimeout(()=>{},60000)'], {
      cwd: base,
      stdio: 'ignore',
    });
    try {
      put(
        '.nx/workspace-data/d/server-process.json',
        JSON.stringify({ processId: other.pid }),
      );
      expect(readDaemon(root)).toEqual({ pid: other.pid, running: false });
      expect(await stopDaemon(root, null)).toBe(true);
      expect(other.exitCode).toBeNull();
      expect(() => process.kill(other.pid as number, 0)).not.toThrow();
    } finally {
      other.kill();
    }
  });

  it("leaves another checkout's daemon alone, behind a link", async () => {
    const path = await add('a');
    const script = join(base, 'daemon/server/start.js');
    put('daemon/server/start.js', 'setTimeout(()=>{},60000)', base);
    const other = spawn(process.execPath, [script], {
      cwd: root,
      stdio: 'ignore',
    });
    try {
      put(
        '.nx/workspace-data/d/server-process.json',
        JSON.stringify({ processId: other.pid }),
      );
      expect(readDaemon(root)).toEqual({ pid: other.pid, running: true });
      symlinkSync(join(root, '.nx'), join(path, '.nx'));
      expect(readDaemon(path)).toBeUndefined();
      const { report } = await remove('a', go);
      expect(report.plan[0].daemon).toBeNull();
      expect(report.status).toBe('applied');
      expect(existsSync(daemonFile(root))).toBe(true);
      expect(other.exitCode).toBeNull();
      // Its own one isn't stopped either, when the plan didn't name it.
      expect(await stopDaemon(root, null)).toBe(false);
      expect(existsSync(daemonFile(root))).toBe(true);
      // It doesn't look at its file, so it has to be stopped. That only happens
      // when this system says what the process is, which a sandbox can prevent.
      const known =
        process.platform === 'linux' ||
        spawnSync('ps', ['-p', String(other.pid)]).status === 0;
      expect(await stopDaemon(root, other.pid as number)).toBe(known);
      expect(existsSync(daemonFile(root))).toBe(!known);
    } finally {
      other.kill();
    }
  });

  it("doesn't stop or forget one that it can't be sure about", async () => {
    // Without ps and lsof, nothing says what the process is.
    const { platform } = process;
    const { PATH } = process.env;
    const other = spawn(process.execPath, ['-e', 'setTimeout(()=>{},60000)'], {
      cwd: base,
      stdio: 'ignore',
    });
    const record = JSON.stringify({ processId: other.pid });
    const path = await add('a');
    put('.nx/workspace-data/d/server-process.json', record, path);
    try {
      Object.defineProperty(process, 'platform', { value: 'darwin' });
      process.env.PATH = join(base, 'nowhere');
      const daemon = { pid: other.pid, running: true };
      expect(readDaemon(path)).toEqual(daemon);
      expect(await stopDaemon(path, other.pid as number)).toBe(false);
      expect(other.exitCode ?? other.signalCode).toBeNull();
      // The next command has to see it too.
      expect(readFileSync(daemonFile(path), 'utf8')).toBe(record);
      expect(readDaemon(path)).toEqual(daemon);
    } finally {
      Object.defineProperty(process, 'platform', { value: platform });
      process.env.PATH = PATH;
      other.kill();
    }
  });

  it.each(['', '{}', '{ "processId": "1" }', '{ "processId": -1 }'])(
    'reads %j as no daemon',
    (content) => {
      put('.nx/workspace-data/d/server-process.json', content);
      expect(existsSync(daemonFile(root))).toBe(true);
      expect(readDaemon(root)).toBeUndefined();
    },
  );

  it('only finds the socket folders of this workspace', () => {
    const sockets = join(base, 'sockets');
    mkdirSync(join(sockets, 'another'), { recursive: true });
    expect(daemonLeftovers(root, [sockets])).toEqual([]);
    expect(daemonLeftovers(root, [join(base, 'nowhere')])).toEqual([]);
  });
});

it('finds worktrees that nobody used for a month', async () => {
  await add('a');
  const gone = await add('gone');
  rmSync(gone, { recursive: true });
  const later = Date.now() + 40 * DAY;
  expect(
    staleWorktrees(root, listWorktrees(root) ?? [], later).map(
      ({ worktree, reason, days }) => [worktree.branch, reason, days],
    ),
  ).toEqual([
    ['a', 'unused', 40],
    ['gone', 'gone', undefined],
  ]);
});

it('installs what the lockfile says with every package manager', () => {
  const args = (manager: 'npm' | 'pnpm' | 'yarn' | 'bun') =>
    packageManagerAdapter(manager).frozenInstallArgs(root).join(' ');
  expect(args('npm')).toBe('ci');
  expect(args('pnpm')).toBe('install --frozen-lockfile');
  expect(args('bun')).toBe('install --frozen-lockfile');
  expect(args('yarn')).toBe('install --immutable');
  put('package.json', '{ "packageManager": "yarn@1.22.22" }');
  expect(args('yarn')).toBe('install --frozen-lockfile');
});

it.each(['npm', 'pnpm', 'yarn', 'bun'] as const)(
  'never installs through a link to another checkout with %s',
  async (manager) => {
    const setup = async () =>
      checked(
        await setupWorktree(path, undefined, {
          ...io,
          packageManager: async () => manager,
        }),
      ).report;
    put('packages/a/package.json', '{}');
    put('node_modules/x/index.js', 'mine');
    put('packages/a/node_modules/y/index.js', 'mine');
    commit('Package');
    git(['push', '-q']);
    const path = await add('a');
    ran = [];
    symlinkSync(join(root, 'node_modules'), join(path, 'node_modules'));
    const report = await setup();
    expect(worktreeExitCode(report)).toBe(1);
    expect(report.error?.message).toContain('there: node_modules.');
    rmSync(join(path, 'node_modules'));
    symlinkSync(
      join(root, 'packages/a/node_modules'),
      join(path, 'packages/a/node_modules'),
    );
    expect((await setup()).error?.message).toContain(
      'there: packages/a/node_modules.',
    );
    rmSync(join(path, 'packages/a/node_modules'));
    mkdirSync(join(path, 'node_modules'));
    symlinkSync(join(root, 'node_modules'), join(path, 'node_modules/@acme'));
    expect((await setup()).error?.message).toContain('node_modules/@acme');
    expect(ran).toEqual([]);
    rmSync(join(path, 'node_modules/@acme'));
    // Links to packages are how some package managers install.
    symlinkSync(join(root, 'node_modules/x'), join(path, 'node_modules/x'));
    await setup();
    expect(ran).toHaveLength(1);
  },
);

it("copies nothing from Git's own files, and says so", async () => {
  put('nx.json', '{ "defaultBase": "main" }');
  put(
    'megamono.json',
    '{ "worktrees": { "copy": [".git/config", "src/index.ts/x"] } }',
  );
  commit('Copy');
  git(['push', '-q']);
  const { report } = checked(await addWorktree(root, 'a', {}, io));
  expect(report.setup?.notCopied).toEqual([
    { path: '.git/config', why: "it's one of Git's own files" },
    { path: 'src/index.ts/x', why: 'copying it failed (ENOTDIR)' },
  ]);
});

it("starts at the HEAD of the checkout you're in", async () => {
  const path = await add('a');
  put('a.txt', 'a', path);
  commit('A', path);
  const head = git(['rev-parse', 'HEAD'], path);
  const { report } = checked(
    await addWorktree(join(path, 'src'), 'b', { from: 'HEAD' }, io),
  );
  expect(git(['rev-parse', 'HEAD'], report.setup?.path)).toBe(head);
  expect(git(['rev-parse', 'HEAD'])).not.toBe(head);
});

it('starts no program from the Git settings while it reads', async () => {
  const path = await add('a');
  put(
    'gpg',
    `#!/bin/sh\necho started >> '${join(base, 'started')}'\nexit 1\n`,
    base,
  );
  chmodSync(join(base, 'gpg'), 0o755);
  // Git only starts it for a commit that has a signature.
  const signed = git(['cat-file', 'commit', 'HEAD'], path).replace(
    '\n\n',
    '\ngpgsig -----BEGIN PGP SIGNATURE-----\n \n x\n -----END PGP SIGNATURE-----\n\n',
  );
  put('signed', signed, base);
  const hash = git([
    ...['hash-object', '-t', 'commit', '-w', join(base, 'signed')],
  ]).trim();
  git(['reset', '-q', '--hard', hash], path);
  for (const [name, value] of [
    ['gpg.program', join(base, 'gpg')],
    ['log.showSignature', 'true'],
    ['core.fsmonitor', join(base, 'gpg')],
  ])
    git(['config', name, value]);
  git(['log', '-1'], path);
  expect(existsSync(join(base, 'started'))).toBe(true);
  rmSync(join(base, 'started'));
  checked(listAll(root));
  staleWorktrees(root, listWorktrees(root) ?? []);
  await remove('a');
  expect(existsSync(join(base, 'started'))).toBe(false);
});

it('skips npm ci when everything is installed', async () => {
  const npm = { ...io, packageManager: async () => 'npm' as const };
  const entry = { version: '1.0.0', integrity: 'x' };
  put(
    'package-lock.json',
    JSON.stringify({
      packages: {
        '': {},
        'node_modules/a': entry,
        'node_modules/b': { ...entry, optional: true },
      },
    }),
  );
  put(
    'node_modules/.package-lock.json',
    JSON.stringify({ packages: { 'node_modules/a': entry } }),
  );
  await setupWorktree(root, undefined, npm);
  expect(ran).toHaveLength(1);
  mkdirSync(join(root, 'node_modules/a'));
  utimesSync(join(root, 'node_modules/a'), 1, 1);
  const { report } = await setupWorktree(root, undefined, npm);
  expect(ran).toHaveLength(1);
  expect(report.setup?.install?.status).toBe('up-to-date');
});
