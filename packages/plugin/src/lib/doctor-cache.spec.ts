import type { ProjectGraph } from '@nx/devkit';
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { compare } from 'semver';
import { cargoCacheFindings } from './cargo-cache-check';
import { DEFAULT_MEGAMONO_CONFIG, type MegamonoConfig } from './config';
import { worktreeAndCacheFindings } from './doctor-cache';
import type { DoctorContext, DoctorResult } from './doctor-types.js';
import { gitEnvironment } from './git-worktrees.js';
import { RUNTIME_POLICY } from './workspace-runtime';

const WORKSPACE = join(__dirname, '../../../..');
const DAY = 86_400_000;
const NOW = Date.parse('2026-12-20T12:00:00Z');

let base: string;
let root: string;
let home: string;
const realHome = process.env.HOME;

beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'megamono-doctor-cache-')));
  root = join(base, 'repo');
  home = join(base, 'home');
  mkdirSync(home);
  process.env.HOME = home;
  put('nx.json', {});
  git('init', '-q');
  commit('2026-12-01T00:00:00Z');
});

afterEach(() => {
  process.env.HOME = realHome;
  rmSync(base, { recursive: true, force: true });
});

function put(path: string, content: unknown): void {
  const file = join(root, path);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(
    file,
    typeof content === 'string' ? content : JSON.stringify(content),
  );
}

function git(...args: string[]): string {
  return execFileSync(
    'git',
    [
      ...['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.com'],
      ...['-c', 'commit.gpgsign=false', '-c', 'init.defaultBranch=main'],
      ...args,
    ],
    { cwd: root, encoding: 'utf8', env: gitEnvironment(), stdio: 'pipe' },
  );
}

function commit(date: string): void {
  git('add', '-A');
  execFileSync(
    'git',
    [
      ...['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.com'],
      ...['-c', 'commit.gpgsign=false', 'commit', '-qm', 'fixture'],
      '--allow-empty',
    ],
    {
      cwd: root,
      env: {
        ...gitEnvironment(),
        GIT_AUTHOR_DATE: date,
        GIT_COMMITTER_DATE: date,
      },
    },
  );
}

/** Nx, as this repository has it, or a version that's only a number. */
function installNx(version?: string): void {
  if (version) return put('node_modules/nx/package.json', { version });
  mkdirSync(join(root, 'node_modules'), { recursive: true });
  symlinkSync(
    realpathSync(join(WORKSPACE, 'node_modules/nx')),
    join(root, 'node_modules/nx'),
  );
}

async function section(
  options: {
    readonly config?: Partial<MegamonoConfig>;
    readonly manager?: string;
    readonly pnpm?: string;
    readonly tags?: readonly string[];
    readonly env?: NodeJS.ProcessEnv;
  } = {},
): Promise<DoctorResult[]> {
  const context = {
    run: async () => ({ status: 'ok', output: `${options.pnpm}\n` }),
    read: (path: string) => {
      try {
        return readFileSync(join(root, path), 'utf8');
      } catch {
        return undefined;
      }
    },
    compareVersions: compare,
  } as unknown as DoctorContext;
  return (await worktreeAndCacheFindings({
    root,
    context,
    config: { ...DEFAULT_MEGAMONO_CONFIG, ...options.config },
    manager: options.manager ?? 'pnpm',
    projects: [
      { name: 'core', root: 'crates/core', tags: options.tags ?? [] },
    ] as never,
    policy: RUNTIME_POLICY,
    upgradeNx: (version) => `pnpm exec nx migrate ${version}`,
    env: { HOME: home, ...options.env },
    now: NOW,
  })) as DoctorResult[];
}

const only = async (id: string, options?: Parameters<typeof section>[0]) =>
  (await section(options)).filter((result) => result.id === id);

describe('where the cache is', () => {
  it('says that every checkout shares it', async () => {
    installNx();
    const results = await section();
    expect(results).toMatchObject([
      { id: 'nx-cache', status: 'ok', category: 'cache' },
    ]);
    expect(results[0].message).toMatch(/shares Nx's cache in ~\/\.nx\//);
  });

  it('warns about the setting that stops it, with the fix', async () => {
    installNx();
    put('nx.json', { cacheDirectory: '.nx/cache' });
    expect(await section()).toMatchObject([
      {
        id: 'nx-cache-directory-set:nx.json',
        status: 'warning',
        message: expect.stringContaining('That one is in'),
      },
    ]);
  });

  it("reads doctor's own environment from before it changed it", async () => {
    installNx();
    expect(
      await section({ env: { NX_CACHE_DIRECTORY: '/elsewhere' } }),
    ).toMatchObject([{ id: 'nx-cache-env-set', status: 'warning' }]);
  });

  it('says nothing about a folder without Nx', async () => {
    expect(await section()).toEqual([]);
    rmSync(join(root, 'nx.json'));
    installNx();
    expect(await section()).toEqual([]);
  });
});

describe('the version of Nx', () => {
  const minimum = RUNTIME_POLICY.nx?.minimum;

  it('asks for the one whose cache hits have files', async () => {
    installNx('23.2.9');
    expect(await only('nx')).toMatchObject([
      {
        status: 'warning',
        found: '23.2.9',
        needed: minimum,
        message: expect.stringContaining('cleaned the cache that they share'),
        fix: { commands: ['pnpm exec nx migrate 23.3.1'] },
      },
    ]);
    installNx('22.6.5');
    expect((await only('nx'))[0].message).toContain('a cache of its own');
  });

  it('accepts that one and later ones', async () => {
    for (const version of [minimum, '24.2.1']) {
      installNx(version);
      expect(await only('nx')).toEqual([]);
    }
  });
});

describe('the base branch', () => {
  /** `main` here has the first commit, and origin's has two more. */
  function behind(first: string): void {
    git('update-ref', 'refs/remotes/origin/main', 'HEAD');
    git('symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main');
    git('remote', 'add', 'origin', join(base, 'remote.git'));
    git('checkout', '-q', '-b', 'ahead');
    commit(first);
    commit('2026-12-20T11:00:00Z');
    git('update-ref', 'refs/remotes/origin/main', 'HEAD');
    git('checkout', '-q', '-b', 'work', 'main');
  }

  it('warns when the local one has been behind for over a day', async () => {
    behind(new Date(NOW - 3 * DAY).toISOString());
    expect(await only('base-branch')).toMatchObject([
      {
        status: 'warning',
        message: expect.stringContaining(
          'main is 2 commits behind origin/main',
        ),
        fix: { commands: ['git fetch origin main:main'] },
      },
    ]);
  });

  it('pulls where the branch is checked out', async () => {
    behind(new Date(NOW - 3 * DAY).toISOString());
    git('checkout', '-q', 'main');
    const [{ fix }] = await only('base-branch');
    expect(fix?.commands[0]).toMatch(/git (-C \S+ )?pull --ff-only/);
  });

  it('never starts the program that checks signatures', async () => {
    const started = join(base, 'started');
    writeFileSync(
      join(base, 'gpg'),
      `#!/bin/sh\necho started >> '${started}'\nexit 1\n`,
      { mode: 0o755 },
    );
    // Git only starts it for a commit that has a signature.
    writeFileSync(
      join(base, 'signed'),
      git('cat-file', 'commit', 'HEAD').replace(
        '\n\n',
        '\ngpgsig -----BEGIN PGP SIGNATURE-----\n \n x\n -----END PGP SIGNATURE-----\n\n',
      ),
    );
    behind(new Date(NOW - 3 * DAY).toISOString());
    git(
      ...['update-ref', 'refs/remotes/origin/main'],
      git(
        ...['hash-object', '-t', 'commit', '-w', join(base, 'signed')],
      ).trim(),
    );
    git('config', 'gpg.program', join(base, 'gpg'));
    git('config', 'log.showSignature', 'true');
    git('log', '-1', 'origin/main');
    expect(existsSync(started)).toBe(true);
    rmSync(started);
    expect(await only('base-branch')).toHaveLength(1);
    expect(existsSync(started)).toBe(false);
  });

  it('says nothing for less than a day', async () => {
    behind(new Date(NOW - DAY / 2).toISOString());
    expect(await only('base-branch')).toEqual([]);
  });

  it("says nothing when Nx compares with the remote's", async () => {
    behind(new Date(NOW - 3 * DAY).toISOString());
    put('nx.json', { defaultBase: 'origin/main' });
    expect(await only('base-branch')).toEqual([]);
  });
});

describe('shared packages and crates', () => {
  const config = { worktrees: { packages: 'global-store' as const } };

  it('checks the package manager, its version and its setting', async () => {
    const store = async (manager: string, pnpm: string) =>
      (await only('global-store', { config, manager, pnpm }))[0];
    expect(await store('npm', '')).toMatchObject({ status: 'warning' });
    expect(await store('pnpm', '11.22.9')).toMatchObject({
      status: 'warning',
      needed: '11.23.0',
    });
    expect(await store('pnpm', '11.23.0')).toMatchObject({
      status: 'warning',
      fix: { commands: ['megamono tidy'] },
    });
    put('pnpm-workspace.yaml', 'virtualStoreType: global # shared\n');
    expect(await store('pnpm', '11.23.0')).toMatchObject({ status: 'ok' });
    expect(await only('global-store', { pnpm: '11.0.0' })).toEqual([]);
  });

  it('suggests sccache for crates in several worktrees', async () => {
    const tags = ['platform:rust'];
    git('worktree', 'add', '-q', '-b', 'one', join(base, 'one'));
    expect(await only('sccache-suggested', { tags })).toEqual([]);
    git('worktree', 'add', '-q', '-b', 'two', join(base, 'two'));
    expect(await only('sccache-suggested', { tags })).toMatchObject([
      { message: expect.stringContaining('Each of your 3 checkouts') },
    ]);
    expect(await only('sccache-suggested')).toEqual([]);
    for (const rust of ['sccache', 'per-worktree'] as const)
      expect(
        await only('sccache-suggested', {
          tags,
          config: { worktrees: { rust } },
        }),
      ).toEqual([]);
  });
});

describe('cached Cargo tasks', () => {
  const finds = (target: Record<string, unknown>) =>
    cargoCacheFindings(root, {
      nodes: {
        core: {
          name: 'core',
          type: 'lib',
          data: {
            root: 'crates/core',
            targets: {
              test: {
                executor: '@megamono/nx-cargo:run',
                cache: true,
                options: { args: ['test'] },
                ...target,
              },
            },
          },
        },
      },
      dependencies: {},
    } as unknown as ProjectGraph).map(({ code, subject }) => [code, subject]);
  const found = [['cargo-cache-inputs', 'core:test']];

  it("needs the state of Rust in a cached test's inputs", () => {
    expect(finds({ inputs: ['default'] })).toEqual(found);
    expect(finds({})).toEqual(found);
    expect(
      finds({ inputs: ['default'], options: { args: ['clippy'] } }),
    ).toEqual(found);
    const state = { runtime: 'node x/print-rust-state.js' };
    expect(finds({ inputs: ['default', state] })).toEqual([]);
    put('nx.json', { namedInputs: { rust: [state], all: ['rust', 'all'] } });
    expect(finds({ inputs: ['all'] })).toEqual([]);
  });

  it('leaves tasks alone that are never repeated or not from Cargo', () => {
    expect(finds({ cache: false })).toEqual([]);
    expect(finds({ options: { args: ['build'] } })).toEqual([]);
    expect(finds({ executor: 'nx:run-commands' })).toEqual([]);
  });
});
