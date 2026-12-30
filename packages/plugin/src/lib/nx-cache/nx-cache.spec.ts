import Ajv2020 from 'ajv/dist/2020';
import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import Module, { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import * as worktrees from '../git-worktrees.js';
import * as location from './location';
import { cachePrune, cacheStatus, cacheVerify } from './commands';
import {
  cacheLocation,
  committedCacheFindings,
  installedNxVersion,
} from './location';
import { applyRemoval, planRemoval, type Removal } from '../safe-removal.js';
import { cacheExitCode, renderCacheReport, type CacheReport } from './report';

const workspace = join(__dirname, '../../../../..');
const HOUR = 3_600_000;
const now = Date.now();
const validate = new Ajv2020({
  strict: false,
  validateFormats: false,
}).compile(
  JSON.parse(
    readFileSync(
      join(__dirname, '../../../schemas/cache-report.schema.json'),
      'utf8',
    ),
  ),
);

let base: string;
let root: string;
let home: string;
const realHome = process.env.HOME;
/** Nx's own variables would change where its cache is. */
const env = { HOME: '' };

function put(path: string, content: unknown = '', folder = root): string {
  const file = join(folder, path);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(
    file,
    typeof content === 'string' ? content : JSON.stringify(content),
  );
  return file;
}

function git(...args: string[]): string {
  return execFileSync(
    'git',
    [
      ...['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.com'],
      ...['-c', 'commit.gpgsign=false', '-c', 'init.defaultBranch=main'],
      ...args,
    ],
    {
      cwd: root,
      encoding: 'utf8',
      env: worktrees.gitEnvironment(),
      stdio: 'pipe',
    },
  );
}

const locate = (folder = root, extra: NodeJS.ProcessEnv = {}) =>
  cacheLocation(folder, { env: { ...env, ...extra }, nxFrom: workspace });
const options = () => ({ root, env, nxFrom: workspace });

interface Row {
  readonly hash: string;
  readonly task?: readonly [project: string, target: string];
  readonly hoursAgo?: number;
  readonly entry?: boolean;
  readonly pinned?: boolean;
}

/** The tables that Nx 24.2 makes, as far as Megamono reads them. */
function database(
  folder: string,
  rows: readonly Row[],
  name = 'machine-v8.db',
) {
  mkdirSync(folder, { recursive: true });
  const db = new DatabaseSync(join(folder, name));
  db.exec(`PRAGMA journal_mode = WAL;
    CREATE TABLE task_details (hash TEXT PRIMARY KEY, project TEXT, target TEXT, configuration TEXT);
    CREATE TABLE cache_outputs (hash TEXT PRIMARY KEY, code INTEGER, size INTEGER,
      is_cache_entry BOOLEAN NOT NULL DEFAULT TRUE, created_at TIMESTAMP, accessed_at TIMESTAMP);
    CREATE TABLE cache_pins (hash TEXT, holder TEXT, pinned_at TIMESTAMP);`);
  for (const { hash, task, hoursAgo = 48, entry = true, pinned } of rows) {
    if (task)
      db.prepare('INSERT INTO task_details VALUES (?, ?, ?, NULL)').run(
        hash,
        ...task,
      );
    db.prepare(
      "INSERT INTO cache_outputs VALUES (?, 0, 1000, ?, datetime('now'), datetime('now', ?))",
    ).run(hash, entry ? 1 : 0, `-${hoursAgo} hours`);
    if (pinned)
      db.prepare(
        "INSERT INTO cache_pins VALUES (?, 'run', datetime('now', '-1 hour'))",
      ).run(hash);
  }
  db.close();
}

/** Every path below a folder, with its size and when it changed. */
function snapshot(folder: string): string[] {
  return readdirSync(folder, { recursive: true })
    .map(String)
    .sort()
    .map((path) => {
      const { size, mtimeMs } = statSync(join(folder, path));
      return `${path} ${size} ${mtimeMs}`;
    });
}

function expectValid(report: CacheReport): void {
  validate(JSON.parse(JSON.stringify(report)));
  expect(validate.errors).toBeNull();
}

// As cache.ts does. Nx makes folders in ~/.nx when its files load, without them.
beforeAll(() => {
  const unused = join(tmpdir(), 'megamono-cache-unused');
  vi.stubEnv('NX_CACHE_DIRECTORY', unused);
  vi.stubEnv('NX_WORKSPACE_DATA_DIRECTORY', unused);
});
afterAll(() => vi.unstubAllEnvs());

beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'megamono-nx-cache-')));
  root = join(base, 'repo');
  home = join(base, 'home');
  mkdirSync(root);
  mkdirSync(home);
  process.env.HOME = home;
  env.HOME = home;
  put('package.json', { name: 'fixture' });
  put('nx.json', { defaultBase: 'main' });
  put('.gitignore', '.nx\n');
  git('init', '-q');
  git('add', '-A');
  git('commit', '-qm', 'init');
});

afterEach(() => {
  process.env.HOME = realHome;
  chmodSync(home, 0o700);
  rmSync(base, { recursive: true, force: true });
});

describe('where the cache is', () => {
  it('is one folder for a repository and its worktrees, and makes none', () => {
    git('worktree', 'add', '-q', '../tree');
    const main = locate();
    const tree = locate(join(base, 'tree'));
    expect(main).toMatchObject({ shared: true, findings: [] });
    expect(main.cache).toMatch(
      new RegExp(`^${join(home, '.nx')}/[0-9a-f]{16}/cache$`),
    );
    expect(tree.cache).toBe(main.cache);
    expect(tree.databases).toBe(main.databases);
    expect(tree.workspaceData).toBe(join(base, 'tree/.nx/workspace-data'));
    expect(readdirSync(home)).toEqual([]);
  });

  it('reports cacheDirectory, and only points to tidy for the old default', () => {
    put('nx.json', { cacheDirectory: '.nx/cache' });
    const legacy = locate();
    expect(legacy).toMatchObject({
      shared: false,
      cache: join(root, '.nx/cache'),
      findings: [
        {
          id: 'nx-cache-directory-set',
          source: 'nx.json',
          committed: true,
          blocks: true,
          fix: { commands: ['megamono tidy'] },
        },
      ],
    });
    put('nx.json', { cacheDirectory: '/var/cache/nx' });
    expect(locate()).toMatchObject({
      cache: '/var/cache/nx',
      findings: [{ id: 'nx-cache-directory-set', fix: { commands: [] } }],
    });
    put('preset.json', { cacheDirectory: 'elsewhere' });
    put('nx.json', { extends: './preset.json' });
    expect(locate()).toMatchObject({
      cache: join(root, 'elsewhere'),
      findings: [{ source: './preset.json' }],
    });
  });

  it.each([
    'NX_CACHE_DIRECTORY',
    'NX_WORKSPACE_DATA_DIRECTORY',
    'NX_PROJECT_GRAPH_CACHE_DIRECTORY',
  ])('reports %s with the file that sets it', (name) => {
    expect(locate(root, { [name]: 'x' })).toMatchObject({
      shared: false,
      findings: [{ id: 'nx-cache-env-set', committed: false }],
    });
    expect(locate(root, { [name]: 'x' }).findings[0]).not.toHaveProperty(
      'source',
    );

    put('.env', `# ${name}=comment\nexport ${name}="x" # here\n`);
    expect(locate()).toMatchObject({
      shared: false,
      findings: [{ id: 'nx-cache-env-set', source: '.env', committed: false }],
    });
    expect(committedCacheFindings(root)).toEqual([]);
    git('add', '.env');
    expect(locate().findings).toMatchObject([
      { source: '.env', committed: true },
    ]);
    expect(committedCacheFindings(root)).toMatchObject([
      { id: 'nx-cache-env-set', source: '.env' },
    ]);
    // An empty value in the shell wins over the file, and Nx ignores it.
    expect(locate(root, { [name]: '' })).toMatchObject({
      shared: true,
      findings: [{ source: '.env', blocks: false }],
    });
  });

  it('reports .envrc and a target, which only matter where they apply', () => {
    put('.envrc', 'export NX_CACHE_DIRECTORY=$PWD/.cache\n');
    put('apps/web/project.json', {
      targets: {
        build: { options: { env: { NX_CACHE_DIRECTORY: 'x' } } },
        serve: { options: { env: { PORT: '1' } } },
      },
    });
    put('apps/api/.env', 'NX_CACHE_DIRECTORY=x\n');
    put('apps/api/.env.example', 'NX_CACHE_DIRECTORY=x\n');
    git('add', '-A');
    const { shared, findings } = locate();
    expect(shared).toBe(true);
    expect(findings.map(({ source, blocks }) => [source, blocks])).toEqual([
      ['.envrc', false],
      ['apps/api/.env', false],
      ['apps/web/project.json', false],
    ]);
    expect(findings[2].message).toContain('for the build target');
    // direnv has loaded it, so this shell has it.
    expect(
      locate(root, { NX_CACHE_DIRECTORY: `${root}/.cache` }),
    ).toMatchObject({
      shared: false,
      cache: `${root}/.cache`,
      findings: [{ source: '.envrc', blocks: true }, {}, {}],
    });
  });

  it('reports a home folder that Nx cannot use, and names the tool', () => {
    chmodSync(home, 0o500);
    const { shared, findings, cache } = locate(root, {
      CODEX_SANDBOX: 'seatbelt',
    });
    expect({ shared, cache }).toEqual({
      shared: false,
      cache: join(root, '.nx/cache'),
    });
    expect(findings).toMatchObject([
      { id: 'nx-cache-fallback', committed: false, blocks: true },
    ]);
    expect(findings[0].fix.note).toBe('Let Codex write to ~/.nx.');
    // Agents are told to look for this name, without --json.
    expect(renderCacheReport(cacheStatus(options()))).toContain(
      '(nx-cache-fallback).\n',
    );
    expect(committedCacheFindings(root)).toEqual([]);
    chmodSync(home, 0o700);
    symlinkSync(base, join(home, '.nx'));
    expect(locate().findings[0].message).toContain('is a link');
  });

  it('reports a folder that Nx cannot tell apart from others', () => {
    rmSync(join(root, '.git'), { recursive: true });
    expect(locate()).toMatchObject({
      shared: false,
      findings: [{ id: 'nx-cache-no-identity' }],
    });
  });

  it("does not resolve another checkout's preset for an older Nx", () => {
    git('worktree', 'add', '-q', '../linked');
    const linked = join(base, 'linked');
    put(
      'node_modules/nx/package.json',
      { name: 'nx', version: '23.1.1' },
      linked,
    );
    put(
      'node_modules/nx/src/native.js',
      `exports.getMainWorktreeRoot = () => ${JSON.stringify(root)};`,
      linked,
    );
    const preset = './other-worktree-preset.json';
    put(preset, { cacheDirectory: 'not-used' });
    put('nx.json', { extends: preset, cacheDirectory: 'main-cache' });
    // Resolving a package can enter a different Plug'n'Play loader even
    // when nobody requires the package or uses the resolved filename.
    const resolve = vi.spyOn(
      Module as unknown as { _resolveFilename(request: string): string },
      '_resolveFilename',
    );
    try {
      const usedPreset = () =>
        resolve.mock.calls.some(([name]) => name === preset);
      expect(cacheLocation(linked, { env }).cache).toBe(
        join(root, 'main-cache'),
      );
      expect(usedPreset()).toBe(false);
      expect(location.readNxSettings(root).preset).toBe(preset);
      expect(usedPreset()).toBe(true);
    } finally {
      resolve.mockRestore();
    }
  });

  it.each(['22.7.0', '22.7.10', '23.1.1'])(
    'reads the main cache and database but keeps workspace data local on Nx %s',
    (version) => {
      git('worktree', 'add', '-q', '../linked');
      const linked = join(base, 'linked');
      put('node_modules/nx/package.json', { name: 'nx', version }, linked);
      put(
        'node_modules/nx/src/native.js',
        `exports.getMainWorktreeRoot = root => root === ${JSON.stringify(linked)} ? ${JSON.stringify(root)} : null;`,
        linked,
      );
      const options = { root: linked, env };
      const databases = join(root, '.nx/workspace-data');
      const local = join(linked, '.nx/workspace-data');
      database(databases, [{ hash: '11' }], 'machine-v3.db');
      database(local, [{ hash: '22' }], 'machine-v3.db');
      put('.nx/cache/11/terminal', 'a result');
      const before = snapshot(root);
      const status = cacheStatus(options);
      expect(status).toMatchObject({
        status: 'problems',
        findings: [{ id: 'nx-version-too-old' }],
        location: {
          root: linked,
          shared: false,
          cache: join(root, '.nx/cache'),
          databases,
          workspaceData: local,
        },
        size: { entries: 1, bytes: 1000 },
        check: { databases: [join(databases, 'machine-v3.db')], missing: [] },
      });
      expectValid(status);
      expect(cacheVerify(options).status).toBe('ok');
      expect(renderCacheReport(cacheVerify(options))).not.toContain(
        'only this checkout',
      );
      expect(snapshot(root)).toEqual(before);
      rmSync(join(root, '.nx/cache/11'), { recursive: true });
      expect(cacheVerify(options)).toMatchObject({
        status: 'problems',
        check: { missing: [{ hash: '11', runsAgain: false }] },
      });
      put('nx.json', { cacheDirectory: 'main-cache' });
      put('nx.json', { cacheDirectory: 'other' }, linked);
      expect(cacheLocation(linked, { env }).cache).toBe(
        join(root, 'main-cache'),
      );
      expect(
        cacheLocation(linked, {
          env: {
            ...env,
            NX_CACHE_DIRECTORY: 'tasks',
            NX_WORKSPACE_DATA_DIRECTORY: 'state',
          },
        }),
      ).toMatchObject({
        cache: join(root, 'tasks'),
        databases: join(root, 'state'),
        workspaceData: join(linked, 'state'),
      });
      const atRoot = {
        cache: join(root, 'main-cache'),
        databases: root,
        workspaceData: linked,
      };
      expect(
        cacheLocation(linked, {
          env: {
            ...env,
            NX_CACHE_DIRECTORY: '',
            NX_WORKSPACE_DATA_DIRECTORY: '',
            NX_PROJECT_GRAPH_CACHE_DIRECTORY: 'ignored',
          },
        }),
      ).toMatchObject(atRoot);
      put(
        '.env',
        'NX_WORKSPACE_DATA_DIRECTORY=\nNX_PROJECT_GRAPH_CACHE_DIRECTORY=other\n',
        linked,
      );
      expect(cacheLocation(linked, { env })).toMatchObject(atRoot);
      put('.env', 'NX_PROJECT_GRAPH_CACHE_DIRECTORY=\n', linked);
      expect(cacheLocation(linked, { env })).toMatchObject(atRoot);
    },
  );

  it('uses the local paths before 22.7 or when Nx cannot find the main checkout', () => {
    const linked = join(base, 'linked');
    git('worktree', 'add', '-q', '../linked');
    put(
      'node_modules/nx/package.json',
      { name: 'nx', version: '22.6.5' },
      linked,
    );
    put(
      'node_modules/nx/src/native.js',
      `exports.getMainWorktreeRoot = () => ${JSON.stringify(root)};`,
      linked,
    );
    const own = {
      cache: join(linked, '.nx/cache'),
      databases: join(linked, '.nx/workspace-data'),
    };
    expect(cacheLocation(linked, { env })).toMatchObject(own);
    put(
      'node_modules/nx/package.json',
      { name: 'nx', version: '23.1.1' },
      linked,
    );
    put(
      'node_modules/nx/src/native.js',
      "exports.getMainWorktreeRoot = () => { throw Error('not found'); };",
      linked,
    );
    expect(cacheLocation(linked, { env })).toMatchObject(own);
    put('nx.json', { cacheDirectory: 'fallback' }, linked);
    const fallback = cacheLocation(linked, { env });
    expect(fallback.cache).toBe(join(linked, 'fallback'));
    expect(fallback.findings[0].message).not.toContain('main checkout');
    expect(fallback.findings[0].fix.note).not.toContain('main checkout');
  });

  it('says when Nx is too old for a shared cache, or not installed', () => {
    put('node_modules/nx/package.json', { name: 'nx', version: '22.7.0' });
    expect(cacheLocation(root, { env })).toMatchObject({
      shared: false,
      findings: [{ id: 'nx-version-too-old' }],
    });
    // From 22.7 to 23.1, worktrees do share a cache: the main checkout's.
    const old = renderCacheReport(cacheStatus({ root, env }));
    expect(old).toContain('  Not in the shared folder in ~/.nx (Nx 22.7.0)\n');
    expect(old).not.toContain('only this checkout');
    put('node_modules/nx/package.json', { name: 'nx', version: '99.0.0' });
    expect(cacheLocation(root, { env })).toMatchObject({
      findings: [{ id: 'nx-cache-unknown' }],
    });
    expect(renderCacheReport(cacheStatus({ root, env }))).toContain(
      '  Not shared: only this checkout uses it (Nx 99.0.0)\n',
    );
    rmSync(join(root, 'node_modules'), { recursive: true });
    const report = cacheStatus({ root, env });
    expect(report).toMatchObject({
      status: 'failed',
      error: { code: 'preflight' },
    });
    expect(cacheExitCode(report)).toBe(3);
    expectValid(report);
  });
});

describe('an Nx from NODE_PATH', () => {
  const search = process.env.NODE_PATH;
  const { _initPaths: readSearch } = Module as unknown as {
    _initPaths(): void;
  };
  afterEach(() => {
    if (search === undefined) delete process.env.NODE_PATH;
    else process.env.NODE_PATH = search;
    readSearch();
  });

  it("isn't this checkout's", () => {
    // pnpm sets this for whatever it starts, such as a test in CI.
    process.env.NODE_PATH = dirname(
      realpathSync(join(workspace, 'node_modules/nx')),
    );
    readSearch();
    const require = createRequire(join(root, 'package.json'));
    expect(require.resolve('nx/package.json')).toContain('nx');
    expect(installedNxVersion(root)).toBeUndefined();
    expect(() => cacheLocation(root, { env })).toThrow("isn't installed");
    // This one is, without the file that Megamono needs from it.
    put('node_modules/nx/package.json', { name: 'nx', version: '99.0.0' });
    expect(installedNxVersion(root)).toBe('99.0.0');
    expect(cacheLocation(root, { env })).toMatchObject({
      findings: [{ id: 'nx-cache-unknown' }],
    });
  });
});

describe('status and verify', () => {
  it('compares the database with the folders, and changes nothing', () => {
    const { cache, databases } = locate();
    database(databases, [
      { hash: '11', task: ['web', 'build'] },
      { hash: '22', task: ['api', 'test'] },
      // Nx keeps a row for a task that it ran without storing the result.
      { hash: '33', task: ['api', 'lint'], entry: false },
    ]);
    put('11/terminal', 'x', cache);
    put('44/terminal', 'x', cache);
    put('terminalOutputs/22', 'x', cache);
    put('run.json', '{}', cache);
    const before = snapshot(home);
    const verify = cacheVerify(options());
    expect(verify).toMatchObject({
      status: 'ok',
      check: {
        checked: true,
        entries: 2,
        databases: [join(databases, 'machine-v8.db')],
        missing: [
          { hash: '22', project: 'api', target: 'test', runsAgain: true },
        ],
        unlisted: [{ path: join(cache, '44') }],
      },
    });
    // Every Nx that lists it runs the task again, so nothing is wrong.
    expect(cacheExitCode(verify)).toBe(0);
    expectValid(verify);
    const status = cacheStatus(options());
    expect(status).toMatchObject({
      status: 'ok',
      size: { entries: 2, bytes: 2000, maxCacheSize: null },
      check: { missing: [{ hash: '22' }] },
    });
    expectValid(status);
    expect(snapshot(home)).toEqual(before);

    expect(renderCacheReport(verify)).toContain(
      'notices, and runs that task again',
    );
  });

  it('looks at the database of every Nx that shares the results', () => {
    const { cache, databases } = locate();
    database(databases, [{ hash: '11' }, { hash: '22' }], 'machine-v3.db');
    database(databases, [{ hash: '11' }, { hash: '33' }], 'machine-v4.db');
    put('11/terminal', 'x', cache);
    const verify = cacheVerify(options());
    expect(verify).toMatchObject({
      status: 'problems',
      check: {
        entries: 3,
        unlisted: [],
        missing: [
          { hash: '22', runsAgain: false },
          { hash: '33', runsAgain: true },
        ],
      },
    });
    expect(verify.check?.databases).toHaveLength(2);
    expect(cacheExitCode(verify)).toBe(1);
    expectValid(verify);
    expect(renderCacheReport(verify)).toContain(
      'can report that task as passed without running it',
    );
    // Only the older one lists this, and that's a use too.
    put('22/terminal', 'x', cache);
    expect(cacheVerify(options()).check?.unlisted).toEqual([]);
    // One that can't be read could list anything.
    put('44/terminal', 'x', cache);
    writeFileSync(join(databases, 'other-v4.db'), 'not a database');
    const unread = cacheVerify(options());
    expect(unread.check).toMatchObject({ checked: false, unlisted: [] });
    expect(renderCacheReport(unread)).not.toContain('nothing uses');
  });

  it('reads a new database without results as empty', () => {
    const { databases } = locate();
    mkdirSync(databases, { recursive: true });
    const db = new DatabaseSync(join(databases, 'machine-v8.db'));
    db.exec('CREATE TABLE metadata (key TEXT, value TEXT)');
    db.close();
    expect(cacheVerify(options())).toMatchObject({
      status: 'ok',
      check: { checked: true, entries: 0 },
    });
  });

  it('says where the limit comes from', () => {
    put('nx.json', { maxCacheSize: '5GB' });
    expect(cacheStatus(options()).size).toMatchObject({
      maxCacheSize: '5GB',
      maxCacheSizeFrom: 'nx.json',
    });
    expect(
      cacheStatus({
        ...options(),
        env: { ...env, NX_MAX_CACHE_SIZE: '0' },
      }).size,
    ).toMatchObject({
      maxCacheSize: '0',
      maxCacheSizeFrom: 'NX_MAX_CACHE_SIZE',
    });
  });

  it('says so when it does not know the layout, and checks nothing', () => {
    const { cache, databases } = locate();
    put('11/terminal', 'x', cache);
    mkdirSync(databases, { recursive: true });
    const db = new DatabaseSync(join(databases, 'machine-v99.db'));
    db.exec('CREATE TABLE results (id TEXT)');
    db.close();
    const report = cacheVerify(options());
    expect(report.check).toMatchObject({ checked: false, missing: [] });
    expect(report.check?.reason).toContain("doesn't know");
    writeFileSync(join(databases, 'machine-v99.db'), 'not a database');
    expect(cacheVerify(options()).check).toMatchObject({ checked: false });
    expect(cacheStatus(options()).size).toMatchObject({ entries: null });
  });
});

describe('prune', () => {
  const appleBuild = (cache: string, hash: string) => {
    put(
      `${hash}/.nx/apple/app/Build/Intermediates.noindex/x.o`,
      'x'.repeat(9000),
      cache,
    );
    put(`${hash}/.nx/apple/app/Build/Products/Debug/App.app/App`, 'x', cache);
  };

  it('plans old Apple results, and deletes only with --yes', () => {
    const { cache, databases } = locate();
    database(databases, [
      { hash: '1', task: ['app', 'build'] },
      { hash: '2', task: ['package', 'build'] },
      { hash: '3', task: ['app', 'build'], hoursAgo: 0 },
      { hash: '4', task: ['app', 'build'], pinned: true },
      { hash: '5', task: ['app', 'build'] },
      { hash: '6', task: ['web', 'build'] },
    ]);
    for (const hash of ['1', '3', '4', '7']) appleBuild(cache, hash);
    put('2/.nx/apple/package/workspace-state.json', '{}', cache);
    put('5/.nx/apple/app/Build/Products/Debug/App.app/App', 'x', cache);
    put('6/dist/App.app/Intermediates.noindex/looks-like-one', 'x', cache);
    const before = snapshot(home);
    const planned = cachePrune({ ...options(), kinds: ['stale-outputs'] });
    expect(planned.status).toBe('planned');
    expect(planned.plan.map(({ path, why }) => [path, why])).toEqual([
      [join(cache, '1'), 'app:build'],
      [join(cache, '2'), 'package:build'],
    ]);
    expect(planned.kept.map(({ path }) => path)).toEqual([
      join(cache, '3'),
      join(cache, '4'),
    ]);
    expectValid(planned);
    expect(snapshot(home)).toEqual(before);

    let shown: CacheReport | undefined;
    const applied = cachePrune({
      ...options(),
      kinds: ['stale-outputs'],
      yes: true,
      beforeDeleting: (plan) => {
        shown = plan;
        expect(snapshot(home)).toEqual(before);
      },
    });
    expect(shown?.plan).toEqual(planned.plan);
    expect(applied).toMatchObject({
      status: 'applied',
      deleted: [join(cache, '1'), join(cache, '2')],
    });
    expectValid(applied);
    // 7 isn't in the database, so nothing proves that it's a result.
    expect(readdirSync(cache)).toEqual(['3', '4', '5', '6', '7']);
  });

  it('keeps a result that another Nx lists and would trust', () => {
    const { cache, databases } = locate();
    const task = ['app', 'build'] as const;
    database(
      databases,
      ['1', '2', '3', '4'].map((hash) => ({ hash, task })),
    );
    database(databases, [{ hash: '2', task }], 'workspace-x-v3.db');
    database(
      databases,
      [
        { hash: '3', task, hoursAgo: 0 },
        { hash: '4', task, pinned: true },
      ],
      'machine-v4.db',
    );
    for (const hash of ['1', '2', '3', '4']) appleBuild(cache, hash);
    const prune = () =>
      cachePrune({ ...options(), kinds: ['stale-outputs'], yes: true });
    const report = prune();
    expect(report.deleted).toEqual([join(cache, '1')]);
    expect(report.kept.map(({ why }) => why)).toEqual([
      expect.stringContaining('an Nx before 23.3 lists it too'),
      expect.stringContaining('in the past hour'),
      expect.stringContaining('in the past hour'),
    ]);
    // What it deleted is no problem afterwards.
    expect(cacheExitCode(cacheVerify(options()))).toBe(0);

    writeFileSync(join(databases, 'other-v4.db'), 'not a database');
    appleBuild(cache, '1');
    expect(prune()).toMatchObject({
      deleted: [],
      kept: [{ path: cache, why: expect.stringContaining('other-v4.db') }],
    });
    rmSync(join(databases, 'other-v4.db'));
    // A run that starts after the plan needs it.
    const late = cachePrune({
      ...options(),
      kinds: ['stale-outputs'],
      yes: true,
      beforeDeleting: () =>
        database(databases, [{ hash: '1', task }], 'late-v3.db'),
    });
    expect(late.deleted).toEqual([]);
    expect(readdirSync(cache)).toEqual(['1', '2', '3', '4']);
  });

  it('keeps every result of an Nx that would report it as passed', () => {
    const nx = join(base, 'old');
    put('node_modules/nx/package.json', { version: '23.2.0' }, nx);
    put(
      'node_modules/nx/src/utils/workspace-id.js',
      "exports.generateWorkspaceId = () => 'id';",
      nx,
    );
    put('package.json', '{}', nx);
    const old = { root, env, nxFrom: nx };
    const { cache, databases } = cacheLocation(root, old);
    database(databases, [{ hash: '1', task: ['app', 'build'] }]);
    appleBuild(cache, '1');
    const report = cachePrune({ ...old, yes: true });
    expect(report.deleted).toEqual([]);
    expect(report.kept[0].why).toContain('Upgrade to Nx 23.3');
    expect(existsSync(join(cache, '1'))).toBe(true);
  });

  it('plans the own caches of checkouts that use the shared one', () => {
    git('worktree', 'add', '-q', '../tree');
    git('worktree', 'add', '-q', '../own');
    git('worktree', 'add', '-q', '../mixed');
    git('worktree', 'add', '-q', '../linked');
    for (const folder of ['repo', 'tree', 'own', 'mixed'])
      put('.nx/cache/11/terminal', 'x', join(base, folder));
    put('nx.json', { cacheDirectory: '.nx/cache' }, join(base, 'own'));
    put('.nx/cache/notes.txt', 'mine', join(base, 'mixed'));
    put('real/cache/11/terminal', 'x', join(base, 'linked'));
    symlinkSync('real', join(base, 'linked/.nx'));
    const recent = cachePrune({ ...options(), kinds: ['fallbacks'] });
    expect(recent.plan).toEqual([]);

    const later = {
      ...options(),
      kinds: ['fallbacks'] as const,
      now: now + 3 * HOUR,
    };
    const report = cachePrune({ ...later, yes: true });
    expect([...report.deleted].sort()).toEqual([
      join(root, '.nx/cache'),
      join(base, 'tree/.nx/cache'),
    ]);
    expect(
      Object.fromEntries(report.kept.map(({ path, why }) => [path, why])),
    ).toEqual({
      [join(base, 'own/.nx/cache')]:
        'this checkout still uses it (nx-cache-directory-set)',
      [join(base, 'mixed/.nx/cache')]: "it has files that Nx didn't put there",
      [join(base, 'linked/.nx/cache')]: "it's behind a link",
    });
    expect(existsSync(join(base, 'linked/real/cache/11/terminal'))).toBe(true);
    expect(existsSync(join(root, '.nx'))).toBe(true);
  });

  it.each(['22.7.0', '22.7.10', '23.1.1'])(
    'keeps the main cache for a linked Nx %s with a separate database',
    (version) => {
      git('worktree', 'add', '-q', '../linked');
      const linked = join(base, 'linked');
      put('node_modules/nx/package.json', { name: 'nx', version }, linked);
      put('.env', 'NX_WORKSPACE_DATA_DIRECTORY=state\n', linked);
      const marker = join(base, 'native-loaded');
      put(
        'node_modules/nx/src/native.js',
        `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'loaded');`,
        linked,
      );
      database(join(root, 'state'), [{ hash: '11' }], 'machine-v3.db');
      const result = put('.nx/cache/11/terminal', 'cached output');
      const prune = {
        ...options(),
        kinds: ['fallbacks'] as const,
        now: now + 3 * HOUR,
      };
      expect(existsSync(join(linked, '.nx/cache'))).toBe(false);
      expect(cachePrune(prune)).toMatchObject({
        plan: [],
        kept: [
          {
            path: join(root, '.nx/cache'),
            why: expect.stringContaining(version),
          },
        ],
      });
      expect(cachePrune({ ...prune, yes: true }).deleted).toEqual([]);
      expect(readFileSync(result, 'utf8')).toBe('cached output');
      expect(existsSync(marker)).toBe(false);
    },
  );

  it('protects a nested workspace from a third checkout without loading the older Nx', () => {
    git('worktree', 'add', '-q', '../old');
    git('worktree', 'add', '-q', '../current');
    const main = join(root, 'project');
    const old = join(base, 'old/project');
    const current = join(base, 'current/project');
    for (const checkout of [main, old, current]) {
      put('nx.json', {}, checkout);
      put('.nx/cache/11/terminal', 'cached output', checkout);
    }
    put('node_modules/nx/package.json', { name: 'nx', version: '23.1.1' }, old);
    const marker = join(base, 'loaded');
    put(
      'node_modules/nx/src/native.js',
      `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'loaded');`,
      old,
    );
    const report = cachePrune({
      ...options(),
      root: current,
      kinds: ['fallbacks'],
      now: now + 3 * HOUR,
      yes: true,
    });
    expect(report.deleted).toEqual([join(current, '.nx/cache')]);
    for (const checkout of [main, old])
      expect(existsSync(join(checkout, '.nx/cache/11/terminal'))).toBe(true);
    expect(existsSync(marker)).toBe(false);
  });

  it.each(['project with spaces', '.nx/installation', 'apps'])(
    'finds a linked Nx installed only under %s',
    (folder) => {
      git('worktree', 'add', '-q', '../linked');
      const linked = join(base, 'linked');
      put(
        'node_modules/nx/package.json',
        { name: 'nx', version: '23.3.1' },
        linked,
      );
      put(
        folder === 'apps' ? 'apps/web/package.json' : `${folder}/package.json`,
        { name: 'tools' },
        linked,
      );
      put(
        `${folder}/node_modules/nx/package.json`,
        { name: 'nx', version: '23.1.1' },
        linked,
      );
      const result = put('.nx/cache/11/terminal', 'cached output');
      const report = cachePrune({
        ...options(),
        kinds: ['fallbacks'],
        now: now + 3 * HOUR,
        yes: true,
      });
      expect(report.deleted).toEqual([]);
      expect(report.kept[0]?.why).toContain('23.1.1');
      expect(readFileSync(result, 'utf8')).toBe('cached output');
    },
  );

  it.each([
    'ignored manifest',
    'project.json only',
    'ignored project directory',
    'only node_modules',
    'literal pathspecs',
    'unreadable install',
  ])('checks linked projects with %s before removal', (layout) => {
    git('worktree', 'add', '-q', '../linked');
    const linked = join(base, 'linked');
    const project = join(linked, 'apps/web');
    put(
      'node_modules/nx/package.json',
      { name: 'nx', version: '23.3.1' },
      linked,
    );
    put(
      'node_modules/nx/package.json',
      { name: 'nx', version: '23.1.1' },
      project,
    );
    if (layout !== 'only node_modules') {
      put('project.json', { name: 'web' }, project);
      if (layout !== 'project.json only')
        put('package.json', { name: 'web' }, project);
    }
    const ignored =
      layout === 'ignored manifest'
        ? '/apps/web/package.json'
        : layout === 'ignored project directory'
          ? '/apps/'
          : '';
    put('.gitignore', `.nx\nnode_modules/\n${ignored}\n`, linked);
    const result = put('.nx/cache/11/terminal', 'cached output');
    const literal = process.env.GIT_LITERAL_PATHSPECS;
    if (layout === 'literal pathspecs') process.env.GIT_LITERAL_PATHSPECS = '1';
    const install = join(project, 'node_modules/nx');
    if (layout === 'unreadable install') chmodSync(install, 0);
    try {
      const prune = {
        ...options(),
        kinds: ['fallbacks'] as const,
        now: now + 3 * HOUR,
      };
      const planned = cachePrune(prune);
      expect(planned.plan).toEqual([]);
      const report = cachePrune({ ...prune, yes: true });
      expect(report.deleted).toEqual([]);
      expect(report.kept[0]?.why).toMatch(/23\.1\.1|can't read/);
      expect(readFileSync(result, 'utf8')).toBe('cached output');
    } finally {
      if (literal === undefined) delete process.env.GIT_LITERAL_PATHSPECS;
      else process.env.GIT_LITERAL_PATHSPECS = literal;
      chmodSync(install, 0o755);
    }
  });

  it.each(['untracked', 'gitlink', 'searchable only'])(
    'keeps a cache if Git cannot list a nested install (%s)',
    (layout) => {
      git('worktree', 'add', '-q', '../linked');
      const linked = join(base, 'linked');
      const project = join(linked, 'services/api');
      const manifest = put(
        'node_modules/nx/package.json',
        { name: 'nx', version: '23.1.1' },
        project,
      );
      const parent = join(linked, 'services');
      if (layout === 'searchable only') chmodSync(parent, 0o111);
      else {
        git('-C', project, 'init', '-q');
        put('project.json', { name: 'api' }, project);
        git('-C', project, 'add', 'project.json');
        git('-C', project, 'commit', '-qm', 'First project');
        if (layout === 'gitlink') git('-C', linked, 'add', 'services/api');
      }
      try {
        expect(readFileSync(manifest, 'utf8')).toContain('23.1.1');
        const result = put('.nx/cache/11/terminal', 'cached output');
        const prune = {
          ...options(),
          kinds: ['fallbacks'] as const,
          now: now + 3 * HOUR,
        };
        expect(cachePrune(prune).plan).toEqual([]);
        const report = cachePrune({ ...prune, yes: true });
        expect(report.deleted).toEqual([]);
        expect(report.kept[0]?.why).toMatch(/23\.1\.1|Git|can't read/);
        expect(readFileSync(result, 'utf8')).toBe('cached output');
      } finally {
        chmodSync(parent, 0o755);
      }
    },
  );

  it('never prunes through a symlink in the workspace prefix', () => {
    git('worktree', 'add', '-q', '../old');
    git('worktree', 'add', '-q', '../current');
    const old = join(base, 'old');
    const current = join(base, 'current/project');
    put('nx.json', {}, current);
    put('node_modules/nx/package.json', {
      name: 'nx',
      version: installedNxVersion(workspace),
    });
    put('node_modules/nx/package.json', { name: 'nx', version: '23.1.1' }, old);
    const result = put('.nx/cache/11/terminal', 'cached output');
    symlinkSync(root, join(old, 'project'), 'dir');
    const prune = {
      ...options(),
      root: current,
      kinds: ['fallbacks'] as const,
      now: now + 3 * HOUR,
    };
    expect(cachePrune(prune).plan).toEqual([]);
    const report = cachePrune({ ...prune, yes: true });
    expect(report.deleted).toEqual([]);
    expect(report.kept[0]?.why).toContain('link');
    expect(readFileSync(result, 'utf8')).toBe('cached output');
  });

  it('does not trust a partial worktree list even when Git exits silently', () => {
    git('worktree', 'add', '-q', '../old');
    const old = join(base, 'old');
    put('node_modules/nx/package.json', { name: 'nx', version: '23.1.1' }, old);
    const result = put('.nx/cache/11/terminal', 'cached output');
    const admin = join(root, '.git/worktrees');
    const prune = {
      ...options(),
      kinds: ['fallbacks'] as const,
      now: now + 3 * HOUR,
    };
    chmodSync(admin, 0o111);
    try {
      expect(readFileSync(join(admin, 'old/gitdir'), 'utf8').trim()).toBe(
        join(old, '.git'),
      );
      expect(cachePrune(prune).plan).toEqual([]);
      expect(cachePrune({ ...prune, yes: true }).deleted).toEqual([]);
      expect(readFileSync(result, 'utf8')).toBe('cached output');
    } finally {
      chmodSync(admin, 0o755);
    }
  });

  it('never removes the main cache through a symlinked worktree root', () => {
    git('worktree', 'add', '-q', '../old');
    git('worktree', 'add', '-q', '../alias');
    const old = join(base, 'old');
    const alias = join(base, 'alias');
    put('node_modules/nx/package.json', { name: 'nx', version: '23.1.1' }, old);
    const result = put('.nx/cache/11/terminal', 'cached output');
    rmSync(alias, { force: true, recursive: true });
    symlinkSync(root, alias, 'dir');
    expect(worktrees.listWorktrees(root)?.map(({ path }) => path)).toContain(
      alias,
    );
    const prune = {
      ...options(),
      kinds: ['fallbacks'] as const,
      now: now + 3 * HOUR,
    };
    expect(cachePrune(prune).plan).toEqual([]);
    const report = cachePrune({ ...prune, yes: true });
    expect(report.deleted).toEqual([]);
    expect(report.kept).toContainEqual(
      expect.objectContaining({
        path: join(alias, '.nx/cache'),
        why: expect.stringContaining('link'),
      }),
    );
    expect(readFileSync(result, 'utf8')).toBe('cached output');
  });

  it.each([
    ['all', 'plain'],
    ['stale-outputs', 'plain'],
    ['all', 'linked cache'],
    ['stale-outputs', 'linked .nx'],
    ['all', 'absolute path'],
  ])(
    'keeps an Apple result in a main fallback still in use (%s, %s)',
    (selection, layout) => {
      git('worktree', 'add', '-q', '../old');
      const old = join(base, 'old');
      put(
        'node_modules/nx/package.json',
        { name: 'nx', version: '23.1.1' },
        old,
      );
      put('.env', 'NX_WORKSPACE_DATA_DIRECTORY=state\n', old);
      const outside = join(base, 'other');
      mkdirSync(outside);
      if (layout === 'linked .nx')
        symlinkSync(outside, join(root, '.nx'), 'dir');
      if (layout === 'linked cache') {
        mkdirSync(join(root, '.nx'), { recursive: true });
        symlinkSync(outside, join(root, '.nx/cache'), 'dir');
      }
      const directory = layout === 'absolute path' ? outside : '.nx/cache';
      put('nx.json', { cacheDirectory: directory });
      const { cache, databases } = locate();
      expect(cache).toBe(
        layout === 'absolute path' ? outside : join(root, '.nx/cache'),
      );
      const row = { hash: '11', task: ['app', 'build'] as const };
      database(databases, [row]);
      database(join(root, 'state'), [row], 'machine-v3.db');
      appleBuild(cache, '11');
      const prune = {
        ...options(),
        now: now + 3 * HOUR,
        ...(selection === 'all' ? {} : { kinds: ['stale-outputs'] as const }),
      };
      expect(cachePrune(prune).plan).toEqual([]);
      const report = cachePrune({ ...prune, yes: true });
      expect(report.deleted).toEqual([]);
      expect(report.kept).toContainEqual(
        expect.objectContaining({
          kind: 'stale-outputs',
          why: expect.stringContaining('23.1.1'),
        }),
      );
      expect(existsSync(join(cache, '11'))).toBe(true);
    },
  );

  it.each([
    'cache link',
    'directory link',
    'nx.json',
    'peer environment',
    'direnv',
    'alternate spelling',
    'late',
  ])('keeps a live main result stored in a third checkout via %s', (layout) => {
    git('worktree', 'add', '-q', '../old');
    git('worktree', 'add', '-q', '../modern');
    const old = join(base, 'old');
    const modern = join(base, 'modern');
    put('node_modules/nx/package.json', { name: 'nx', version: '23.1.1' }, old);
    put(
      'node_modules/nx/package.json',
      { name: 'nx', version: installedNxVersion(workspace) },
      modern,
    );
    const cache = join(modern, '.nx/cache');
    const result = put('11/terminal', 'cached output', cache);
    const redirect = () => {
      if (layout === 'nx.json') put('nx.json', { cacheDirectory: cache });
      else if (layout === 'alternate spelling') {
        const alias = join(base, 'MODERN');
        // Case-insensitive volumes already give this folder two spellings.
        if (!existsSync(alias)) symlinkSync(modern, alias, 'dir');
        const directory = join(alias, '.nx/cache');
        expect(statSync(directory).ino).toBe(statSync(cache).ino);
        put('nx.json', { cacheDirectory: directory });
      } else if (layout === 'direnv')
        put(
          '.envrc',
          `export NX_CACHE_DIRECTORY="${cache}"\ntouch ran-direnv\n`,
          old,
        );
      else if (layout === 'peer environment')
        put(
          '.env',
          `NX_CACHE_DIRECTORY=${cache}\nNX_WORKSPACE_DATA_DIRECTORY=state\n`,
          old,
        );
      else if (layout === 'directory link')
        symlinkSync(join(modern, '.nx'), join(root, '.nx'), 'dir');
      else {
        mkdirSync(join(root, '.nx'), { recursive: true });
        symlinkSync(cache, join(root, '.nx/cache'), 'dir');
      }
    };
    put('.env', 'NX_WORKSPACE_DATA_DIRECTORY=state\n', old);
    database(join(root, 'state'), [{ hash: '11' }], 'machine-v3.db');
    if (layout !== 'late') redirect();
    const prune = {
      ...options(),
      kinds: ['fallbacks'] as const,
      now: now + 3 * HOUR,
    };
    expect(cachePrune(prune).plan.map(({ path }) => path)).toEqual(
      layout === 'late' ? [cache] : [],
    );
    const report = cachePrune({
      ...prune,
      yes: true,
      ...(layout === 'late' ? { beforeDeleting: redirect } : {}),
    });
    expect(existsSync(join(old, 'ran-direnv'))).toBe(false);
    expect(report.deleted).toEqual([]);
    expect(report.kept).toContainEqual(
      expect.objectContaining({
        path: cache,
        why: expect.stringContaining('23.1.1'),
      }),
    );
    expect(readFileSync(result, 'utf8')).toBe('cached output');
  });

  it.each(['shared', 'orphan'])(
    'keeps a live main result stored under the %s cache',
    (kind) => {
      git('worktree', 'add', '-q', '../old');
      const old = join(base, 'old');
      put(
        'node_modules/nx/package.json',
        { name: 'nx', version: '23.1.1' },
        old,
      );
      put('.env', 'NX_WORKSPACE_DATA_DIRECTORY=state\n', old);
      const location = locate();
      expect(location.shared).toBe(true);
      const folder = join(home, '.nx', 'b'.repeat(16));
      const cache = kind === 'orphan' ? join(folder, 'cache') : location.cache;
      mkdirSync(cache, { recursive: true });
      mkdirSync(join(root, '.nx'), { recursive: true });
      symlinkSync(cache, join(root, '.nx/cache'), 'dir');
      const row = { hash: '11', task: ['app', 'build'] as const };
      database(join(root, 'state'), [row], 'machine-v3.db');
      appleBuild(cache, '11');
      if (kind === 'orphan') {
        put('roots/record', join(base, 'gone'), folder);
        const time = new Date(now - 30 * 24 * HOUR);
        utimesSync(cache, time, time);
      } else database(location.databases, [row]);
      const prune = { ...options(), now: now + 3 * HOUR };
      expect(cachePrune(prune).plan).toEqual([]);
      const report = cachePrune({ ...prune, yes: true });
      expect(report.deleted).toEqual([]);
      expect(report.kept).toContainEqual(
        expect.objectContaining({
          kind: kind === 'orphan' ? 'orphans' : 'stale-outputs',
          why: expect.stringContaining('23.1.1'),
        }),
      );
      expect(existsSync(join(cache, '11'))).toBe(true);
    },
  );

  it.each(['.pnp.cjs', '.pnp.js'])(
    'keeps the main and linked caches without evaluating a linked %s',
    (loader) => {
      git('worktree', 'add', '-q', '../linked');
      const linked = join(base, 'linked');
      const marker = join(base, 'loaded');
      put(
        loader,
        `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'loaded');`,
        linked,
      );
      put('.gitignore', '.nx\n.pnp.*\n', linked);
      const files = [root, linked].map((dir) =>
        put('.nx/cache/11/terminal', 'cached output', dir),
      );
      const report = cachePrune({
        ...options(),
        kinds: ['fallbacks'],
        now: now + 3 * HOUR,
        yes: true,
      });
      expect(report.deleted).toEqual([]);
      expect(report.kept).toHaveLength(2);
      for (const file of files) expect(existsSync(file)).toBe(true);
      expect(existsSync(marker)).toBe(false);
    },
  );

  it('does not resolve a peer through the current Plug’n’Play loader', () => {
    put('.nx/cache/11/terminal', 'cached output');
    const original = Object.getOwnPropertyDescriptor(process.versions, 'pnp');
    const resolve = vi.spyOn(location, 'installedNxVersion');
    try {
      Object.defineProperty(process.versions, 'pnp', {
        value: '3',
        configurable: true,
      });
      const prune = {
        ...options(),
        kinds: ['fallbacks'] as const,
        now: now + 3 * HOUR,
      };
      cachePrune(prune);
      expect(resolve).toHaveBeenCalledWith(root);
      git('worktree', 'add', '-q', '../linked');
      const linked = join(base, 'linked');
      put('.nx/cache/11/terminal', 'cached output', linked);
      const report = cachePrune({ ...prune, yes: true });
      expect(report.deleted).toEqual([]);
      expect(report.kept).toHaveLength(2);
      expect(resolve).not.toHaveBeenCalledWith(linked);
    } finally {
      resolve.mockRestore();
      if (original) Object.defineProperty(process.versions, 'pnp', original);
      else Reflect.deleteProperty(process.versions, 'pnp');
    }
  });

  it.each(['unreadable', 'different', 'same'])(
    'never loads the linked Nx when its version is %s',
    (state) => {
      git('worktree', 'add', '-q', '../linked');
      const linked = join(base, 'linked');
      const marker = join(base, 'loaded');
      const version =
        state === 'same' ? installedNxVersion(workspace) : '23.2.0';
      put(
        'node_modules/nx/package.json',
        state === 'unreadable' ? '{' : { name: 'nx', version },
        linked,
      );
      put(
        'node_modules/nx/src/native.js',
        `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'loaded');`,
        linked,
      );
      const mainFile = put('.nx/cache/11/terminal', 'cached output');
      const linkedFile = put('.nx/cache/11/terminal', 'cached output', linked);
      const report = cachePrune({
        ...options(),
        kinds: ['fallbacks'],
        now: now + 3 * HOUR,
        yes: true,
      });
      expect(existsSync(marker)).toBe(false);
      expect(existsSync(mainFile)).toBe(state === 'unreadable');
      expect(existsSync(linkedFile)).toBe(state !== 'same');
      expect(report.kept).toHaveLength(
        state === 'same' ? 0 : state === 'different' ? 1 : 2,
      );
    },
  );

  it.each(['.nx/cache', '--others'])(
    'keeps a fallback if git ls-files fails for %s',
    (argument) => {
      git('worktree', 'add', '-q', '../linked');
      const result = put('.nx/cache/11/terminal', 'cached output');
      const gitRead = worktrees.readGit;
      const read = vi
        .spyOn(worktrees, 'readGit')
        .mockImplementation((cwd, args) =>
          args[0] === 'ls-files' && args.includes(argument)
            ? undefined
            : gitRead(cwd, args),
        );
      try {
        const report = cachePrune({
          ...options(),
          kinds: ['fallbacks'],
          now: now + 3 * HOUR,
          yes: true,
        });
        expect(report.deleted).toEqual([]);
        expect(report.kept[0]?.why).toContain('Git');
        expect(readFileSync(result, 'utf8')).toBe('cached output');
      } finally {
        read.mockRestore();
      }
    },
  );

  it('rechecks linked Nx versions just before removing a fallback', () => {
    const result = put('.nx/cache/11/terminal', 'cached output');
    const report = cachePrune({
      ...options(),
      kinds: ['fallbacks'],
      now: now + 3 * HOUR,
      yes: true,
      beforeDeleting: () => {
        git('worktree', 'add', '-q', '../late');
        put(
          'node_modules/nx/package.json',
          { name: 'nx', version: '23.1.1' },
          join(base, 'late'),
        );
      },
    });
    expect(report.plan.map(({ path }) => path)).toEqual([
      join(root, '.nx/cache'),
    ]);
    expect(report.deleted).toEqual([]);
    expect(report.kept[0]?.why).toContain('23.1.1');
    expect(readFileSync(result, 'utf8')).toBe('cached output');
  });

  it('keeps the cache if Git cannot list the linked checkouts a second time', () => {
    const result = put('.nx/cache/11/terminal', 'cached output');
    const list = vi.spyOn(worktrees, 'listWorktrees');
    try {
      const report = cachePrune({
        ...options(),
        kinds: ['fallbacks'],
        now: now + 3 * HOUR,
        yes: true,
        beforeDeleting: () => {
          list.mockReturnValue(undefined);
        },
      });
      expect(report.plan.map(({ path }) => path)).toEqual([
        join(root, '.nx/cache'),
      ]);
      expect(report.deleted).toEqual([]);
      expect(report.kept[0]?.why).toContain('Git');
      expect(readFileSync(result, 'utf8')).toBe('cached output');
    } finally {
      list.mockRestore();
    }
  });

  it.each(['22.6.5', '23.2.0'])(
    'can remove an unused main fallback with a linked Nx %s',
    (version) => {
      git('worktree', 'add', '-q', '../linked');
      put(
        'node_modules/nx/package.json',
        { name: 'nx', version },
        join(base, 'linked'),
      );
      const result = put('.nx/cache/11/terminal', 'cached output');
      const report = cachePrune({
        ...options(),
        kinds: ['fallbacks'],
        now: now + 3 * HOUR,
        yes: true,
      });
      expect(report.deleted).toEqual([join(root, '.nx/cache')]);
      expect(existsSync(result)).toBe(false);
    },
  );

  it("keeps a checkout's own cache that an older Nx would trust", () => {
    put('.nx/cache/11/terminal', 'x');
    const run = () =>
      cachePrune({
        ...options(),
        kinds: ['fallbacks'],
        now: now + 3 * HOUR,
        yes: true,
      });
    database(join(root, '.nx/workspace-data'), [{ hash: '11' }], 'm-v2.db');
    expect(run()).toMatchObject({
      deleted: [],
      kept: [{ why: expect.stringContaining('an Nx before 23.3') }],
    });
    rmSync(join(root, '.nx/workspace-data/m-v2.db'));
    expect(run().deleted).toEqual([join(root, '.nx/cache')]);
  });

  it('never suggests what this repository uses, or a disk that is away', () => {
    const nx = join(home, '.nx');
    const folder = (name: string, checkout: string) => {
      put(`${name}/roots/record`, checkout, nx);
      mkdirSync(join(nx, name, 'cache'));
      const time = new Date(now - 30 * 24 * HOUR);
      utimesSync(join(nx, name, 'cache'), time, time);
    };
    const own = basename(dirname(locate().cache));
    folder(own, join(base, 'gone'));
    symlinkSync('/nowhere/disk', join(base, 'disk'));
    mkdirSync(join(base, 'mount'));
    folder('a'.repeat(16), '/run/media/me/disk/repo');
    folder('b'.repeat(16), join(base, 'disk/repo'));
    folder('c'.repeat(16), join(base, 'mount/repo'));
    folder('d'.repeat(16), '/no-such-top-folder/repo');
    folder('e'.repeat(16), join(base, 'gone/repo'));
    const report = cachePrune({
      ...options(),
      env: { ...env, NX_CACHE_DIRECTORY: join(base, 'elsewhere') },
      kinds: ['orphans'],
      yes: true,
    });
    expect(report.deleted).toEqual([join(nx, 'e'.repeat(16))]);
    expect(report.kept.map(({ path }) => basename(path)[0])).toEqual([
      ...['a', 'b', 'c', 'd'],
    ]);
    expect(existsSync(join(nx, own))).toBe(true);
  });

  it('only calls a folder an orphan when Nx noted whose it was', () => {
    const { cache } = locate();
    put('11/terminal', 'x', cache);
    const nx = join(home, '.nx');
    const folder = (id: string, checkouts?: string[], daysAgo = 30) => {
      for (const name of ['cache', 'databases'])
        mkdirSync(join(nx, id, name), { recursive: true });
      checkouts?.forEach((path, index) =>
        put(`${id}/roots/record-${index}`, path, nx),
      );
      const time = new Date(now - daysAgo * 24 * HOUR);
      for (const name of ['cache', 'databases'])
        utimesSync(join(nx, id, name), time, time);
    };
    const gone = join(base, 'gone');
    folder('a'.repeat(16), [gone]);
    folder('b'.repeat(16), [gone, root]);
    folder('c'.repeat(16));
    folder('d'.repeat(16), [gone], 2);
    folder('e'.repeat(16), ['/Volumes/Backup/repo']);
    folder('not-one-of-nx', [gone]);
    const report = cachePrune({ ...options(), kinds: ['orphans'], yes: true });
    expect(report.deleted).toEqual([join(nx, 'a'.repeat(16))]);
    expect(report.kept.map(({ path }) => path)).toEqual(
      ['c', 'd', 'e'].map((letter) => join(nx, letter.repeat(16))),
    );
    expect(existsSync(join(nx, 'b'.repeat(16)))).toBe(true);
    expect(existsSync(join(cache, '11'))).toBe(true);
  });
});

describe('deleting a folder', () => {
  it('stays inside its folder, and does not follow links', () => {
    const inside = join(base, 'inside');
    put('keep.txt', 'mine', join(base, 'outside'));
    put('entry/file', 'x', inside);
    symlinkSync(join(base, 'outside'), join(inside, 'entry/link'));
    symlinkSync(join(base, 'outside'), join(inside, 'link'));
    put('sub/keep.txt', 'mine', join(base, 'outside'));
    expect(planRemoval(inside, inside)).toContain("isn't inside");
    expect(planRemoval(inside, join(base, 'outside'))).toContain(
      "isn't inside",
    );
    expect(planRemoval(inside, join(inside, '../outside'))).toContain(
      "isn't inside",
    );
    expect(planRemoval(inside, join(inside, 'link'))).toBe("it's a link");
    expect(planRemoval(inside, join(inside, 'link/sub'))).toBe(
      "it's behind a link",
    );
    const removal = planRemoval(inside, join(inside, 'entry')) as Removal;
    expect(applyRemoval(removal)).toBeUndefined();
    expect(existsSync(join(inside, 'entry'))).toBe(false);
    expect(existsSync(join(base, 'outside/keep.txt'))).toBe(true);
    expect(existsSync(join(base, 'outside/sub/keep.txt'))).toBe(true);
  });

  it('stops when something else is there by then', () => {
    const inside = join(base, 'inside');
    put('entry/file', 'x', inside);
    const removal = planRemoval(inside, join(inside, 'entry')) as Removal;
    mkdirSync(join(inside, 'other'));
    rmSync(join(inside, 'entry'), { recursive: true });
    symlinkSync(root, join(inside, 'entry'));
    expect(applyRemoval(removal)).toBe("it's a link");
    expect(existsSync(join(root, 'nx.json'))).toBe(true);
    expect(applyRemoval({ ...removal, path: join(inside, 'other') })).toContain(
      'replaced it',
    );
  });
});
