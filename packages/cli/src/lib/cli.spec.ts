import { execFileSync } from 'node:child_process';
import {
  chmod,
  mkdtemp,
  mkdir,
  readFile,
  realpath,
  rm,
  writeFile,
} from 'node:fs/promises';
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  runMegamonoCli,
  type CommandResult,
  type MegamonoCliIo,
  type PackageManager,
  type WorkspaceMutationState,
  type PlaystackSurfaceKind,
  type PlaystackSurfaceChoice,
} from './cli.js';
import { COMMANDS } from './commands.js';
import { gitEnvironment } from './git-worktrees.js';
import type { HostedAuthOperations, HostedProfile } from './hosted-auth.js';

describe('optional Springbar handoff', () => {
  function setupResult(root: string) {
    return {
      exitCode: 0 as const,
      configured: false,
      message: 'Springbar plan',
      plan: {
        workspace_root: root,
        candidate_names: ['api'],
        services: [] as [],
      },
    };
  }

  it('respects NX_DRY_RUN for initialization and handoffs', async () => {
    const root = await workspace('npm');
    const harness = io(root);
    const configureSpringbar = vi.fn(async () => setupResult(root));
    vi.stubEnv('NX_DRY_RUN', 'true');
    try {
      const result = await runMegamonoCli(
        ['init', '--yes', '--dryRun=false', '--springbar', '--playstack'],
        { ...harness.value, configureSpringbar },
      );
      expect(result.exitCode).toBe(0);
      expect(configureSpringbar).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ dryRun: true }),
      );
      expect(harness.invocations).toHaveLength(1);
      expect(harness.invocations[0].env).toMatchObject({ NX_DRY_RUN: 'true' });
      expect(harness.invocations[0].args).not.toContain('--dry-run=false');
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it.each(['-d', '--d', '--dryRun', '--dry-run'])(
    'keeps the whole adoption handoff in preview with %s',
    async (flag) => {
      const root = await workspace('npm');
      const harness = io(root);
      const configureSpringbar = vi.fn(async () => setupResult(root));
      const result = await runMegamonoCli(
        ['adopt', flag, '--springbar', '--playstack'],
        { ...harness.value, configureSpringbar },
      );
      expect(result.exitCode).toBe(0);
      expect(configureSpringbar).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ dryRun: true }),
      );
      expect(harness.invocations).toHaveLength(1);
      expect(harness.invocations[0]).toMatchObject({
        command: process.execPath,
        env: { NX_DRY_RUN: 'true' },
      });
      expect(harness.stdout.join('')).toContain('Playstack');
    },
  );

  it.each([['--dry-run'], ['--dryRun=true'], ['--survey', '--format=json']])(
    'does not apply during init inspection: %j',
    async (...flags) => {
      const root = await workspace('npm');
      const harness = io(root, () => ({
        exitCode: 0,
        stdout: JSON.stringify({
          schemaVersion: 1,
          projects: [],
          baseline: {},
          inventory: {},
          recommendations: [],
        }),
      }));
      const configureSpringbar = vi.fn(async () => setupResult(root));
      expect(
        await runMegamonoCli(
          ['init', '--springbar', '--springbar-candidates=api', ...flags],
          { ...harness.value, configureSpringbar },
        ),
      ).toEqual({ exitCode: 0 });
      expect(configureSpringbar).toHaveBeenCalledExactlyOnceWith({
        workspaceRoot: root,
        candidateNames: ['api'],
        dryRun: true,
      });
      expect(
        harness.invocations
          .flatMap((call) => call.args)
          .some((arg) => arg.startsWith('--springbar')),
      ).toBe(false);
      expect(
        harness.stdout.some((line) => line.includes('Springbar plan')),
      ).toBe(false);
    },
  );

  it('applies only after core init succeeds and reuses reviewed candidate names', async () => {
    const root = await workspace('npm');
    const harness = io(root);
    const configureSpringbar = vi.fn(async ({ dryRun }) => {
      if (!dryRun) expect(harness.invocations.length).toBeGreaterThan(0);
      return setupResult(root);
    });
    expect(
      await runMegamonoCli(['init', '--springbar'], {
        ...harness.value,
        configureSpringbar,
      }),
    ).toEqual({ exitCode: 0 });
    expect(configureSpringbar).toHaveBeenNthCalledWith(2, {
      workspaceRoot: root,
      candidateNames: ['api'],
      dryRun: false,
    });
  });

  it('does not apply Springbar after a failed core initialization', async () => {
    const root = await workspace('npm');
    const harness = io(root, () => ({ exitCode: 9 }));
    const configureSpringbar = vi.fn(async () => setupResult(root));
    expect(
      await runMegamonoCli(['init', '--springbar'], {
        ...harness.value,
        configureSpringbar,
      }),
    ).toEqual({ exitCode: 9 });
    expect(configureSpringbar).toHaveBeenCalledTimes(1);
  });

  it('reports Springbar failure after successful init without claiming rollback', async () => {
    const root = await workspace('npm');
    const harness = io(root);
    const configureSpringbar = vi
      .fn()
      .mockResolvedValueOnce(setupResult(root))
      .mockResolvedValueOnce({
        exitCode: 3,
        configured: false,
        message: 'unavailable',
      });
    expect(
      await runMegamonoCli(['init', '--springbar'], {
        ...harness.value,
        configureSpringbar,
      }),
    ).toEqual({ exitCode: 3 });
    expect(harness.stderr.join('\n')).toContain(
      'Megamono initialization completed',
    );
  });

  it('refuses ambiguous selection before mutating the workspace', async () => {
    const root = await workspace('npm');
    const harness = io(root);
    const configureSpringbar = vi.fn(async () => ({
      exitCode: 4 as const,
      configured: false,
      message: 'select candidates',
    }));
    expect(
      await runMegamonoCli(['init', '--springbar'], {
        ...harness.value,
        configureSpringbar,
      }),
    ).toEqual({ exitCode: 4 });
    expect(harness.invocations).toEqual([]);
  });

  it.each([
    { flags: [], dryRun: true },
    { flags: ['--yes'], dryRun: false },
    { flags: ['--yes', '--dry-run'], dryRun: true },
  ])(
    'add springbar respects explicit write intent: $flags',
    async ({ flags, dryRun }) => {
      const root = await workspace('npm');
      const harness = io(root);
      const configureSpringbar = vi.fn(async () => setupResult(root));
      expect(
        await runMegamonoCli(
          ['add', 'springbar', '--springbar-candidates=api', ...flags],
          { ...harness.value, configureSpringbar },
        ),
      ).toEqual({ exitCode: 0 });
      expect(configureSpringbar).toHaveBeenCalledExactlyOnceWith({
        workspaceRoot: root,
        candidateNames: ['api'],
        dryRun,
      });
      expect(harness.invocations).toEqual([]);
    },
  );

  it('help never contacts Springbar or requires a workspace', async () => {
    const harness = io('/missing');
    const configureSpringbar = vi.fn();
    for (const args of [
      ['add', 'springbar', '--help'],
      ['init', '--springbar', '--help'],
      ['adopt', '--springbar', '--write', '--help'],
    ]) {
      expect(
        await runMegamonoCli(args, { ...harness.value, configureSpringbar }),
      ).toEqual({ exitCode: 0 });
    }
    expect(configureSpringbar).not.toHaveBeenCalled();
  });
});

interface Invocation {
  readonly command: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly capture: boolean;
  readonly env?: Readonly<Record<string, string>>;
}

const fixtures: string[] = [];

async function json(path: string, value: unknown): Promise<void> {
  await mkdir(join(path, '..'), { recursive: true });
  await writeFile(path, `${JSON.stringify(value, null, 2)}\n`);
}

async function workspace(
  manager: PackageManager,
  packages: readonly string[] = ['nx', '@megamono/plugin'],
): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'megamono-cli-'));
  fixtures.push(root);
  await json(join(root, 'package.json'), {
    name: 'fixture',
    private: true,
    devDependencies: Object.fromEntries(
      packages.map((name) => [name, '0.0.1']),
    ),
  });
  await json(join(root, 'nx.json'), {});
  await json(join(root, 'megamono.json'), {
    version: 1,
    conventions: {
      nestFeatureLibraries: true,
      docsLocation: 'centralized',
      packageManager: manager,
      rules: {},
    },
  });
  const lockfiles: Record<PackageManager, readonly [string, string]> = {
    npm: ['package-lock.json', '{"lockfileVersion":3}\n'],
    pnpm: ['pnpm-lock.yaml', 'lockfileVersion: 9\n'],
    yarn: ['yarn.lock', '# yarn lockfile v1\n'],
    bun: ['bun.lock', '{}\n'],
  };
  await writeFile(join(root, lockfiles[manager][0]), lockfiles[manager][1]);
  // A Yarn repo lists the plugin's peers itself.
  const installed =
    manager === 'yarn' && packages.includes('@megamono/plugin')
      ? [...packages, '@nx/devkit', 'typescript']
      : packages;
  for (const packageName of installed) {
    await json(
      join(root, 'node_modules', ...packageName.split('/'), 'package.json'),
      {
        name: packageName,
        version: '0.0.1',
        ...(['nx', '@playstack/cli'].includes(packageName)
          ? {
              bin: {
                [packageName === 'nx' ? 'nx' : 'playstack']: './bin/cli.js',
              },
            }
          : {}),
      },
    );
    if (['nx', '@playstack/cli'].includes(packageName)) {
      await mkdir(join(root, 'node_modules', packageName, 'bin'), {
        recursive: true,
      });
      await writeFile(
        join(root, 'node_modules', packageName, 'bin/cli.js'),
        '// fixture executable',
      );
    }
  }
  if (packages.includes('@megamono/plugin')) {
    await json(
      join(root, 'node_modules', '@megamono', 'plugin', 'compatibility.json'),
      {
        playstackIntegration: { eslint: '^9.0.0' },
        scaffoldPackages: {},
      },
    );
    await json(
      join(root, 'node_modules', '@megamono', 'plugin', 'availability.json'),
      {
        version: 1,
        generators: {
          app: { status: 'available' },
          'docs-spec': { status: 'available' },
          'integration-sentry': {
            status: 'gated',
            gate: 'The Sentry integration fixture contract has not passed.',
          },
          'integration-postmark': {
            status: 'reserved',
            gate: 'Postmark integration generation is reserved for a later wave.',
          },
        },
      },
    );
  }
  return root;
}

function io(
  cwd: string,
  responder?: (invocation: Invocation) => CommandResult,
  selectedPlaystackPackages?: readonly string[],
  selectedAppType?: string,
  confirmedAddPlan?: boolean,
  databaseSelection?: {
    readonly name: string;
    readonly adapter: string;
  },
  mutationState: WorkspaceMutationState = {
    available: true,
    clean: true,
    branch: 'feat/add-capability',
    defaultBranch: 'main',
  },
  selectedPlaystackSurfaces?: Readonly<Partial<Record<'web' | 'api', string>>>,
  selectedWebStyling?: string,
): {
  readonly value: MegamonoCliIo;
  readonly invocations: Invocation[];
  readonly stdout: string[];
  readonly stderr: string[];
} {
  const invocations: Invocation[] = [];
  const stdout: string[] = [];
  const stderr: string[] = [];
  return {
    invocations,
    stdout,
    stderr,
    value: {
      cwd,
      version: '0.0.1-test',
      stdout: (message) => stdout.push(message),
      stderr: (message) => stderr.push(message),
      workspaceMutationState: async () => mutationState,
      activeToolchainState: async () => ({
        node: 'v26.15.1',
        npm: '11.5.2',
        pnpm: '11.24.0',
        yarn: '4.9.4',
        bun: '1.1.26',
      }),
      ...(selectedPlaystackPackages
        ? {
            selectPlaystackPackages: async () => selectedPlaystackPackages,
          }
        : {}),
      ...(selectedPlaystackSurfaces
        ? {
            selectPlaystackSurface: async (kind: 'web' | 'api') =>
              selectedPlaystackSurfaces[kind] ?? '',
          }
        : {}),
      ...(selectedAppType
        ? { selectAppType: async () => selectedAppType }
        : {}),
      ...(selectedWebStyling
        ? { selectWebStyling: async () => selectedWebStyling }
        : {}),
      ...(databaseSelection
        ? {
            inputDatabaseName: async () => databaseSelection.name,
            selectDatabaseAdapter: async () => databaseSelection.adapter,
          }
        : {}),
      ...(confirmedAddPlan !== undefined
        ? { confirmAddPlan: async () => confirmedAddPlan }
        : {}),
      runCommand: async (command, args, options) => {
        const invocation = {
          ...(options.env ? { env: options.env } : {}),
          command,
          args: [...args],
          cwd: options.cwd,
          capture: options.capture ?? false,
        };
        invocations.push(invocation);
        return responder?.(invocation) ?? { exitCode: 0 };
      },
    },
  };
}

function surfaceGraphResult(
  invocation: Invocation,
  projects: Readonly<
    Record<
      string,
      {
        readonly root: string;
        readonly projectType?: string;
        readonly tags?: readonly string[];
        readonly targets?: Readonly<Record<string, unknown>>;
      }
    >
  >,
): CommandResult | undefined {
  const showIndex = invocation.args.indexOf('show');
  if (showIndex === -1) return undefined;
  if (invocation.args[showIndex + 1] === 'projects') {
    return { exitCode: 0, stdout: JSON.stringify(Object.keys(projects)) };
  }
  if (invocation.args[showIndex + 1] === 'project') {
    const project = projects[invocation.args[showIndex + 2] ?? ''];
    return project
      ? { exitCode: 0, stdout: JSON.stringify(project) }
      : { exitCode: 1 };
  }
  return undefined;
}

afterEach(async () => {
  await Promise.all(
    fixtures
      .splice(0)
      .map((fixture) => rm(fixture, { recursive: true, force: true })),
  );
});

describe('@megamono/cli', () => {
  it.each([
    ['add', 'app', 'android', '--help'],
    ['add', 'app', 'extension', '--help'],
    ['add', 'app', 'extension', '-h'],
    ['add', 'app', '--help'],
  ])(
    'shows app help without workspace discovery or preflight: %j',
    async (...args) => {
      const root = await mkdtemp(join(tmpdir(), 'megamono-help-'));
      fixtures.push(root);
      // Invalid repository metadata would fail discovery if help reached it.
      await writeFile(join(root, 'package.json'), '{invalid');
      const harness = io(root);
      expect((await runMegamonoCli(args, harness.value)).exitCode).toBe(0);
      expect(harness.invocations).toEqual([]);
      expect(harness.stdout.join('')).toContain('--display-name');
      expect(harness.stdout.join('')).toContain('--application-id');
      expect(harness.stderr).toEqual([]);
      expect(await readFile(join(root, 'package.json'), 'utf8')).toBe(
        '{invalid',
      );
    },
  );
  it('prints redacted feedback without delegating and sanitizes inspection failures', async () => {
    const root = await workspace('pnpm');
    const harness = io(root);
    const secret = 'credential-that-must-not-leak';
    const store = join(root, secret);
    const args = [
      'feedback',
      '--json',
      '--packages=@megamono/plugin',
      `--yalc-store=${store}`,
    ];
    expect((await runMegamonoCli(args, harness.value)).exitCode).toBe(0);
    expect(harness.invocations).toEqual([]);
    const output = harness.stdout.join('');
    expect(output).not.toContain(root);
    expect(output).not.toContain(secret);
    expect(JSON.parse(output).kind).toBe('megamono-feedback');
    expect(JSON.parse(output).packages[0].findingCount).toBeGreaterThan(0);
    await writeFile(join(root, 'package.json'), `invalid JSON with ${secret}`);
    const failed = io(root);
    expect((await runMegamonoCli(args, failed.value)).exitCode).toBe(1);
    expect(failed.invocations).toEqual([]);
    expect(failed.stdout).toEqual([]);
    expect(failed.stderr.join('')).not.toContain(secret);
    expect(failed.stderr.join('')).not.toContain(root);
  });

  it('includes sanitized error context and can explicitly submit feedback', async () => {
    const root = await workspace('pnpm');
    const harness = io(root);
    const submitFeedback = vi.fn<HostedAuthOperations['submitFeedback']>(
      async () => ({
        id: 'feedback-123',
        url: 'https://app.megamono.com/feedback/feedback-123',
      }),
    );
    const auth: HostedAuthOperations = {
      login: vi.fn(),
      profile: vi.fn(),
      logout: vi.fn(),
      switchAccount: vi.fn(),
      submitFeedback,
    };
    const result = await runMegamonoCli(
      [
        'feedback',
        '--submit',
        '--json',
        '--description=The command failed unexpectedly',
        '--from-error',
        '--command=megamono verify runtime api',
        '--error=Bearer secret-token failed',
        '--exit-code=7',
      ],
      {
        ...harness.value,
        hostedAuth: auth,
        hostedServiceUrl: 'https://app.megamono.test',
        hostedApiUrl: 'https://api.megamono.test',
      },
    );

    expect(result).toEqual({ exitCode: 0 });
    expect(submitFeedback).toHaveBeenCalledExactlyOnceWith(
      'https://api.megamono.test',
      expect.objectContaining({
        type: 'megamono.cli.feedback',
        context: expect.objectContaining({
          error: 'Bearer <redacted> failed',
          exitCode: 7,
        }),
      }),
    );
    const payload = submitFeedback.mock.calls[0]?.[1] as Record<
      string,
      unknown
    >;
    expect(JSON.stringify(payload)).not.toContain('secret-token');
    expect(harness.stdout.join('')).toContain('feedback-123');
  });

  it('suggests a pre-populated feedback command after an action failure', async () => {
    const root = await workspace('pnpm');
    const harness = io(root, () => ({
      exitCode: 9,
      stderr: 'provider failed with Bearer secret-token',
    }));
    const result = await runMegamonoCli(['health'], harness.value);

    expect(result).toEqual({ exitCode: 9 });
    const output = harness.stderr.join('\n');
    expect(output).toContain('megamono feedback --from-error');
    expect(output).toContain('Bearer <redacted>');
    expect(output).not.toContain('secret-token');
  });

  it('runs artifact diagnostics locally without invoking a package manager or another CLI', async () => {
    const root = await workspace('pnpm');
    const store = join(root, 'store');
    await json(join(store, 'packages/@megamono/plugin/0.0.1/package.json'), {
      name: '@megamono/plugin',
      version: '0.0.1',
    });
    await mkdir(join(store, 'packages/@megamono/plugin/0.0.1/dist'), {
      recursive: true,
    });
    await writeFile(
      join(store, 'packages/@megamono/plugin/0.0.1/dist/index.js'),
      'export {};',
    );
    const runCommand = vi.fn();
    const output: string[] = [];
    const result = await runMegamonoCli(
      [
        'diagnostics',
        'packages',
        '--packages=@megamono/plugin',
        `--yalc-store=${store}`,
        '--json',
      ],
      {
        cwd: root,
        version: '0.0.1',
        stdout: (message) => output.push(message),
        stderr: () => undefined,
        runCommand,
      },
    );
    expect(result.exitCode).toBe(1); // Fixture installation has no emitted files.
    expect(JSON.parse(output[0]).packages[0].locations[0].status).toBe(
      'unreadable',
    );
    expect(runCommand).not.toHaveBeenCalled();
  });

  it.each([
    ['feedback', 'Usage: megamono feedback'],
    ['adopt', 'Usage: megamono adopt'],
    ['health', 'Usage: megamono health'],
    ['tidy', 'Usage: megamono tidy'],
    ['doctor', 'Usage: megamono doctor'],
    ['explain', 'Usage: megamono explain'],
    ['worktree', 'Usage: megamono worktree add'],
    ['cache', 'Usage: megamono cache status'],
    ['verify', 'Usage: megamono verify runtime'],
  ])('renders command-specific help for %s', async (topic, usage) => {
    const root = await workspace('npm');
    const harness = io(root);

    const result = await runMegamonoCli(['help', topic], harness.value);

    expect(result.exitCode).toBe(0);
    expect(harness.stdout).toEqual([expect.stringContaining(usage)]);
    expect(harness.invocations).toEqual([]);
  });

  it('logs in through hosted auth and selects a personal or organization account', async () => {
    const harness = io('/not-a-workspace');
    const initial: HostedProfile = {
      user: { id: 'user-1', email: 'developer@megamono.test' },
      account: null,
      accounts: [
        { id: 'personal-1', name: 'Personal', slug: 'personal', role: 'owner' },
        { id: 'commune-1', name: 'Commune', slug: 'commune', role: 'member' },
      ],
    };
    const selected: HostedProfile = {
      ...initial,
      account: { id: 'commune-1', role: 'member' },
    };
    const auth: HostedAuthOperations = {
      login: vi.fn(async () => initial),
      profile: vi.fn(async () => selected),
      logout: vi.fn(async () => undefined),
      switchAccount: vi.fn(async () => selected),
      submitFeedback: vi.fn(async () => ({})),
    };

    const result = await runMegamonoCli(
      ['auth', 'login', '--service-url=https://app.megamono.test'],
      {
        ...harness.value,
        hostedAuth: auth,
        selectHostedAccount: async () => 'commune-1',
      },
    );

    expect(result).toEqual({ exitCode: 0 });
    expect(auth.login).toHaveBeenCalledWith('https://app.megamono.test');
    expect(auth.switchAccount).toHaveBeenCalledWith(
      'https://app.megamono.test',
      'commune-1',
    );
    expect(harness.stdout.join('\n')).toContain(
      'Active account: Commune (commune, member).',
    );
    expect(harness.invocations).toEqual([]);
  });

  it('lists accounts and switches by slug without requiring an Nx workspace', async () => {
    const harness = io('/not-a-workspace');
    const initial: HostedProfile = {
      user: { id: 'user-1', email: 'developer@megamono.test' },
      account: { id: 'personal-1', role: 'owner' },
      accounts: [
        { id: 'personal-1', name: 'Personal', slug: 'personal', role: 'owner' },
        { id: 'commune-1', name: 'Commune', slug: 'commune', role: 'member' },
      ],
    };
    const auth: HostedAuthOperations = {
      login: vi.fn(async () => initial),
      profile: vi.fn(async () => initial),
      logout: vi.fn(async () => undefined),
      switchAccount: vi.fn(async () => ({
        ...initial,
        account: { id: 'commune-1', role: 'member' },
      })),
      submitFeedback: vi.fn(async () => ({})),
    };
    const value = { ...harness.value, hostedAuth: auth };

    await expect(runMegamonoCli(['account', 'list'], value)).resolves.toEqual({
      exitCode: 0,
    });
    await expect(
      runMegamonoCli(['account', 'use', 'commune'], value),
    ).resolves.toEqual({ exitCode: 0 });

    expect(harness.stdout.join('\n')).toContain(
      '* Personal (personal) — owner',
    );
    expect(auth.switchAccount).toHaveBeenCalledWith(
      'https://app.megamono.com',
      'commune-1',
    );
  });

  it('reports hosted status cleanly when no credentials are stored', async () => {
    const harness = io('/not-a-workspace');
    const auth: HostedAuthOperations = {
      login: vi.fn(),
      profile: vi.fn(async () => null),
      logout: vi.fn(async () => undefined),
      switchAccount: vi.fn(),
      submitFeedback: vi.fn(),
    };

    await expect(
      runMegamonoCli(['auth', 'status'], {
        ...harness.value,
        hostedAuth: auth,
      }),
    ).resolves.toEqual({ exitCode: 0 });
    expect(harness.stdout).toEqual([
      'Not signed in to https://app.megamono.com.',
    ]);
  });

  it('shows database help without resolving a name, adapter, or workspace', async () => {
    const harness = io('/missing-workspace');

    await expect(
      runMegamonoCli(['add', 'database', '--help'], harness.value),
    ).resolves.toEqual({ exitCode: 0 });
    expect(harness.stdout.join('\n')).toContain(
      'Usage: megamono add database [name] [options]',
    );
    expect(harness.stdout.join('\n')).toContain('--adapter=prisma|drizzle');
    expect(harness.invocations).toEqual([]);
    expect(harness.stderr).toEqual([]);
  });

  it('rejects the active runtime and package manager before invoking Nx', async () => {
    const root = await workspace('pnpm');
    await json(join(root, 'package.json'), {
      name: 'fixture',
      private: true,
      packageManager: 'pnpm@11.24.0',
      devDependencies: { nx: '0.0.1', '@megamono/plugin': '0.0.1' },
    });
    const harness = io(root);
    const nodeResult = await runMegamonoCli(['init', '--only=agents'], {
      ...harness.value,
      activeToolchainState: async () => ({
        node: 'v18.17.0',
        pnpm: '11.24.0',
      }),
    });
    expect(nodeResult.exitCode).toBe(3);
    expect(harness.stderr.join('\n')).toContain("Node 18.17.0 can't be used");
    expect(harness.invocations).toEqual([]);

    const managerResult = await runMegamonoCli(['init', '--only=agents'], {
      ...harness.value,
      activeToolchainState: async () => ({
        node: 'v26.15.1',
        pnpm: '6.18.0',
      }),
    });
    expect(managerResult.exitCode).toBe(3);
    expect(harness.stderr.join('\n')).toContain('pnpm 6.18.0');
    expect(harness.invocations).toEqual([]);
  });

  it('delegates adoption to Nx under Node 26', async () => {
    const root = await workspace('pnpm');
    const harness = io(root);
    const result = await runMegamonoCli(['init', '--only=agents'], {
      ...harness.value,
      activeToolchainState: async () => ({ node: 'v26.15.1', pnpm: '11.24.0' }),
    });
    expect(result.exitCode).toBe(0);
    expect(harness.stderr).toEqual([]);
    expect(harness.invocations).toEqual([
      expect.objectContaining({
        args: expect.arrayContaining([
          '@megamono/plugin:workspace-init',
          '--only=agents',
        ]),
      }),
    ]);
  });

  it.each([
    ['v20.20.2', 'reached end of life'],
    ['v24.22.0', 'has known security problems'],
  ])('stops init on Node %s only with --ci', async (node, message) => {
    const root = await workspace('pnpm');
    const harness = io(root);
    const active = {
      ...harness.value,
      activeToolchainState: async () => ({ node, pnpm: '11.24.0' }),
    };
    // The plugin's own preflight reports the warning, so it appears once.
    const local = await runMegamonoCli(['init', '--only=agents'], active);
    expect(local.exitCode).toBe(0);
    expect(harness.stderr).toEqual([]);
    expect(harness.invocations).toHaveLength(1);
    const ci = await runMegamonoCli(['init', '--only=agents', '--ci'], active);
    expect(ci.exitCode).toBe(3);
    expect(harness.stderr.join('\n')).toContain(message);
    expect(harness.invocations).toHaveLength(1);
  });

  it('says what to run when npm is another major than the repository uses', async () => {
    const root = await workspace('npm');
    const manifestPath = join(root, 'package.json');
    const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
    await json(manifestPath, { ...manifest, packageManager: 'npm@11.21.1' });
    const harness = io(root);
    const result = await runMegamonoCli(
      ['generate', 'docs-spec', '--title=Example'],
      {
        ...harness.value,
        activeToolchainState: async () => ({
          node: 'v26.15.1',
          npm: '10.9.9',
        }),
      },
    );
    expect(result.exitCode).toBe(3);
    expect(harness.stderr.join('\n')).toContain(
      'Active npm 10.9.9 does not match the workspace-declared npm@11.21.1 major. Run: npm install --global npm@11.21.1',
    );
  });

  it('runs on a newer Node and package manager, with a line for each', async () => {
    const root = await workspace('pnpm');
    const harness = io(root);
    const result = await runMegamonoCli(
      ['generate', 'docs-spec', '--title=Example'],
      {
        ...harness.value,
        activeToolchainState: async () => ({
          node: 'v27.0.0',
          pnpm: '12.30.1',
        }),
      },
    );
    expect(result.exitCode).toBe(0);
    expect(harness.stderr).toEqual([
      expect.stringContaining('Node 27.0.0 is newer than Megamono has tested'),
      expect.stringContaining('pnpm 12.30.1 is newer than Megamono has tested'),
    ]);
  });

  it('rejects an active package-manager major that differs from the workspace pin', async () => {
    const root = await workspace('pnpm');
    const manifest = JSON.parse(
      await readFile(join(root, 'package.json'), 'utf8'),
    );
    await json(join(root, 'package.json'), {
      ...manifest,
      packageManager: 'pnpm@11.24.0',
    });
    const harness = io(root);
    const result = await runMegamonoCli(['init', '--only=agents'], {
      ...harness.value,
      activeToolchainState: async () => ({ node: 'v26.15.1', pnpm: '10.9.0' }),
    });
    expect(result.exitCode).toBe(3);
    expect(harness.stderr.join('\n')).toContain(
      'does not match the workspace-declared pnpm@11.24.0 major',
    );
    expect(harness.invocations).toEqual([]);
  });

  it('routes module additions through workspace-init', async () => {
    const root = await workspace('pnpm');
    const harness = io(root);

    expect(
      (await runMegamonoCli(['add', 'docs', '--dry-run'], harness.value))
        .exitCode,
    ).toBe(0);
    const directory = dirname(
      harness.invocations[0].env?.NX_CACHE_DIRECTORY ?? '',
    );
    expect(dirname(directory)).toBe(tmpdir());
    expect(existsSync(directory)).toBe(false);
    expect(harness.invocations).toEqual([
      {
        command: process.execPath,
        args: [
          expect.stringMatching(/node_modules\/nx\/bin\/cli\.js$/),
          'generate',
          '@megamono/plugin:workspace-init',
          '--only=docs',
          '--dry-run',
        ],
        cwd: root,
        capture: false,
        env: {
          NX_DAEMON: 'false',
          NX_DRY_RUN: 'true',
          NX_CACHE_DIRECTORY: join(directory, 'cache'),
          NX_WORKSPACE_DATA_DIRECTORY: join(directory, 'data'),
          NX_PROJECT_GRAPH_CACHE_DIRECTORY: join(directory, 'data'),
        },
      },
    ]);
  });

  it.each(['--dry-run', '--dry-run=true', '--dryRun', '--dryRun=true'])(
    'delegates integration planning via %s without requiring yes',
    async (planningFlag) => {
      const root = await workspace('pnpm');
      const harness = io(root);

      const result = await runMegamonoCli(
        [
          'add',
          'integration',
          '--packages=@playstack/rate-limit',
          '--api=apps/api',
          planningFlag,
        ],
        harness.value,
      );

      expect(result.exitCode).toBe(0);
      expect(harness.invocations[0]?.args).toEqual([
        expect.stringMatching(/node_modules\/nx\/bin\/cli\.js$/),
        'generate',
        '@megamono/plugin:playstack-integrate',
        '--packages=@playstack/rate-limit',
        '--api=apps/api',
        '--dry-run',
        '--planOnly=true',
      ]);
    },
  );

  it.each(['npm', 'pnpm', 'yarn', 'bun'] as const)(
    'uses installed Node/Nx for a %s workspace dry run',
    async (manager) => {
      const root = await workspace(manager);
      const harness = io(root);
      const result = await runMegamonoCli(
        ['add', 'docs', '--dry-run'],
        harness.value,
      );
      expect(result.exitCode).toBe(0);
      expect(harness.invocations[0]).toMatchObject({
        command: process.execPath,
        args: expect.arrayContaining([
          expect.stringMatching(/node_modules\/nx\/bin\/cli\.js$/),
          'generate',
          '@megamono/plugin:workspace-init',
        ]),
      });
    },
  );

  it('fails diagnostics without repairing a missing installed executable', async () => {
    const root = await workspace('pnpm');
    await rm(join(root, 'node_modules/nx/bin/cli.js'));
    const harness = io(root);
    expect((await runMegamonoCli(['health'], harness.value)).exitCode).toBe(3);
    expect(harness.invocations).toEqual([]);
    expect(harness.stderr.join('\n')).toContain('diagnostics never install');
  });

  it('delegates an explicit application through the canonical generator', async () => {
    const root = await workspace('pnpm', [
      'nx',
      '@megamono/plugin',
      '@nx/next',
      '@nx/playwright',
      '@nx/js',
      '@nx/eslint',
    ]);
    const harness = io(root);

    const result = await runMegamonoCli(
      ['add', 'app', 'web', '--name=admin', '--interactive=false', '--yes'],
      harness.value,
    );
    expect(result.exitCode).toBe(0);
    expect(harness.invocations).toEqual([
      {
        command: 'pnpm',
        args: [
          'exec',
          'nx',
          'generate',
          '@megamono/plugin:app',
          '--type=web',
          '--name=admin',
          '--interactive=false',
          '--yes',
        ],
        cwd: root,
        capture: false,
      },
    ]);
  });

  it('delegates Android identity options without installing Expo or Apple plugins', async () => {
    const root = await workspace('pnpm', ['nx', '@megamono/plugin']);
    const harness = io(root);
    const result = await runMegamonoCli(
      [
        'add',
        'app',
        'android',
        '--name=reader',
        '--displayName=Reader',
        '--applicationId=com.example.reader',
        '--interactive=false',
        '--yes',
      ],
      harness.value,
    );
    expect(result.exitCode).toBe(0);
    expect(harness.invocations).toHaveLength(1);
    expect(harness.invocations[0].args).toEqual(
      expect.arrayContaining([
        '@megamono/plugin:app',
        '--type=android',
        '--name=reader',
        '--displayName=Reader',
        '--applicationId=com.example.reader',
      ]),
    );
  });

  it('delegates library options and dry-run planning', async () => {
    const root = await workspace('pnpm');
    const harness = io(root);
    expect(
      (
        await runMegamonoCli(
          [
            'add',
            'library',
            'browser-auth',
            '--platform=web',
            '--skipInstall',
            '--dry-run',
          ],
          harness.value,
        )
      ).exitCode,
    ).toBe(0);
    expect(harness.invocations[0].args).toEqual([
      expect.stringContaining('/node_modules/nx/bin/cli.js'),
      'generate',
      '@megamono/plugin:library',
      '--name=browser-auth',
      '--platform=web',
      '--skipInstall',
      '--dry-run',
      '--planOnly=true',
    ]);
    const missing = io(root);
    expect(
      (await runMegamonoCli(['add', 'library'], missing.value)).exitCode,
    ).toBe(2);
    expect(missing.invocations).toEqual([]);
  });

  it('adds a feature with its options, and explains it', async () => {
    const root = await workspace('pnpm');
    const harness = io(root);
    expect(
      (
        await runMegamonoCli(
          [
            'add',
            'feature',
            'billing',
            '--app=acme-api',
            '--with=ui,data',
            '--no-docs',
            '--dry-run',
          ],
          harness.value,
        )
      ).exitCode,
    ).toBe(0);
    expect(harness.invocations.map(({ args }) => args)).toEqual([
      [
        expect.stringContaining('/node_modules/nx/bin/cli.js'),
        'generate',
        '@megamono/plugin:feature',
        '--name=billing',
        '--app=acme-api',
        '--with=ui,data',
        '--no-docs',
        '--dry-run',
      ],
    ]);
    const missing = io(root);
    expect(
      (await runMegamonoCli(['add', 'feature', '--app=api'], missing.value))
        .exitCode,
    ).toBe(2);
    expect(missing.invocations).toEqual([]);
    expect(missing.stderr.join('\n')).toContain(
      'megamono add feature <name> [--app=<project>]',
    );
    for (const args of [
      ['add', 'feature', '--help'],
      ['help', 'feature'],
    ]) {
      const help = io(root);
      expect((await runMegamonoCli(args, help.value)).exitCode).toBe(0);
      expect(help.stdout.join('\n')).toContain('Usage: megamono add feature');
      expect(help.invocations).toEqual([]);
    }
  });

  it('does not install missing application plugins with skipInstall', async () => {
    const root = await workspace('pnpm', ['nx', '@megamono/plugin']);
    const harness = io(root);
    expect(
      (
        await runMegamonoCli(
          ['add', 'app', 'web', '--skipInstall', '--yes'],
          harness.value,
        )
      ).exitCode,
    ).toBe(3);
    expect(harness.invocations).toEqual([]);
    expect(harness.stderr.join('\n')).toContain(
      'preinstalled generator plugins',
    );
  });

  it('delegates arbitrary database names and adapters', async () => {
    const root = await workspace('pnpm');
    const explicit = io(root);
    expect(
      (
        await runMegamonoCli(
          [
            'add',
            'database',
            'events',
            '--adapter=drizzle',
            '--interactive=false',
            '--yes',
          ],
          explicit.value,
        )
      ).exitCode,
    ).toBe(0);
    expect(explicit.invocations).toEqual([
      {
        command: 'pnpm',
        args: [
          'exec',
          'nx',
          'generate',
          '@megamono/plugin:database',
          '--name=events',
          '--adapter=drizzle',
          '--interactive=false',
          '--yes',
        ],
        cwd: root,
        capture: false,
      },
    ]);

    const prompted = io(root, undefined, undefined, undefined, undefined, {
      name: 'identity',
      adapter: 'prisma',
    });
    expect(
      (await runMegamonoCli(['add', 'database'], prompted.value)).exitCode,
    ).toBe(0);
    expect(prompted.invocations[0]?.args).toContain('--name=identity');
    expect(prompted.invocations[0]?.args).toContain('--adapter=prisma');
  });

  it.each([
    ['0.0.1', ['--save-exact']],
    ['^0.0.1', []],
  ])('installs missing Nx adapters like nx %s', async (nx, exact) => {
    const root = await workspace('npm');
    await json(join(root, 'package.json'), {
      name: 'fixture',
      devDependencies: { nx },
    });
    const harness = io(root);
    const result = await runMegamonoCli(
      ['add', 'app', 'api', '--interactive=false', '--yes'],
      harness.value,
    );
    expect(result.exitCode).toBe(0);
    expect(harness.invocations[0]).toMatchObject({
      command: 'npm',
      args: [
        'install',
        '--save-dev',
        ...exact,
        '@nx/nest@0.0.1',
        '@nx/jest@0.0.1',
        '@nx/eslint@0.0.1',
      ],
    });
    expect(harness.invocations[1]).toMatchObject({
      command: 'npm',
      args: [
        'exec',
        'nx',
        '--',
        'generate',
        '@megamono/plugin:app',
        '--type=api',
        '--interactive=false',
        '--yes',
      ],
    });
  });

  it('tells the generator which files its own install changed', async () => {
    const root = await workspace('npm');
    const state = { available: true, branch: 'feat/x', defaultBranch: 'main' };
    const harness = io(root);
    let installed = false;
    const value: MegamonoCliIo = {
      ...harness.value,
      workspaceMutationState: async () =>
        installed
          ? {
              ...state,
              clean: false,
              changed: ['package.json', 'package-lock.json'],
            }
          : { ...state, clean: true },
      runCommand: async (command, args, options) => {
        installed ||= args.includes('--save-dev');
        return harness.value.runCommand(command, args, options);
      },
    };
    expect(
      (await runMegamonoCli(['add', 'app', 'api', '--yes'], value)).exitCode,
    ).toBe(0);
    expect(harness.invocations[0]).not.toHaveProperty('env');
    expect(harness.invocations[1].env).toEqual({
      MEGAMONO_INSTALL_CHANGES: '["package.json","package-lock.json"]',
    });
  });

  it('says how to commit the adoption before adding an application', async () => {
    const root = await workspace('npm');
    const harness = io(
      root,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      {
        available: true,
        clean: false,
        changed: ['megamono.json', 'AGENTS.md'],
        branch: 'feat/adopt',
        defaultBranch: 'main',
      },
    );
    await runMegamonoCli(
      ['add', 'app', 'web', '--name=my shop'],
      harness.value,
    );
    expect(harness.invocations).toEqual([]);
    expect(harness.stderr.at(-1)).toContain(`Run:

  git add -A
  git commit -m "Adopt Megamono"
  megamono add app web '--name=my shop'`);
  });

  describe('the plugins that a library and a feature need', () => {
    const LIBRARY = ['nx', '@megamono/plugin', '@nx/js', '@nx/eslint'];
    const commands = {
      library: ['add', 'library', 'shared', '--interactive=false', '--yes'],
      feature: ['add', 'feature', 'billing', '--app=acme-api'],
    } as const;
    const plans = {
      library: ['--planOnly=true'],
      feature: ['--dry-run'],
    } as const;
    const kinds = ['library', 'feature'] as const;
    const isPlan = (args: readonly string[]) =>
      args.includes('--planOnly=true') || args.includes('--dry-run');
    /** What happened, in order. */
    const steps = (invocations: readonly Invocation[]) =>
      invocations.map(({ args }) =>
        isPlan(args)
          ? 'plan'
          : args.includes('generate')
            ? 'generate'
            : 'install',
      );

    it.each(
      kinds.flatMap((kind) =>
        (
          [
            ['npm', ['install', '--save-dev', '--save-exact']],
            ['pnpm', ['add', '--save-dev', '--save-exact']],
            ['yarn', ['add', '--dev', '--exact']],
            ['bun', ['add', '--dev', '--exact']],
          ] as const
        ).map(([manager, add]) => [kind, manager, add] as const),
      ),
    )('installs them before the %s with %s', async (kind, manager, add) => {
      const root = await workspace(manager);
      const harness = io(root);
      let installed = false;
      const state = {
        available: true,
        branch: 'feat/x',
        defaultBranch: 'main',
      };
      const result = await runMegamonoCli(commands[kind], {
        ...harness.value,
        workspaceMutationState: async () =>
          installed
            ? { ...state, clean: false, changed: ['package.json'] }
            : { ...state, clean: true },
        runCommand: async (command, args, options) => {
          installed ||= args.includes('@nx/js@0.0.1');
          return harness.value.runCommand(command, args, options);
        },
      });
      expect(result.exitCode).toBe(0);
      expect(steps(harness.invocations)).toEqual([
        'plan',
        'install',
        'generate',
      ]);
      const [plan, install, generate] = harness.invocations;
      expect(plan).toMatchObject({
        capture: true,
        env: { MEGAMONO_INSTALL_PLAN: '["@nx/js","@nx/eslint"]' },
      });
      expect(plan.args).toEqual(expect.arrayContaining([...plans[kind]]));
      expect(install).toMatchObject({
        command: manager,
        args: [...add, '@nx/js@0.0.1', '@nx/eslint@0.0.1'],
        cwd: root,
      });
      expect(generate.args).toEqual(
        expect.arrayContaining([
          `@megamono/plugin:${kind}`,
          ...commands[kind].slice(3),
        ]),
      );
      expect(generate.env).toEqual({
        MEGAMONO_INSTALL_CHANGES: '["package.json"]',
      });
    });

    it.each([
      ['library', ['--dry-run']],
      ['library', []],
      ['library', ['--yes', 'false']],
      ['library', ['--yes=false']],
      ['library', ['--yes', '--plan-only']],
      ['library', ['--yes', '--planOnly=true']],
      ['feature', ['--dry-run']],
    ] as const)('only lists them for a %s with %j', async (kind, flags) => {
      const root = await workspace('pnpm', [
        'nx',
        '@megamono/plugin',
        '@nx/js',
      ]);
      const harness = io(root);
      const args = commands[kind].filter((arg) => arg !== '--yes');
      expect(
        (await runMegamonoCli([...args, ...flags], harness.value)).exitCode,
      ).toBe(0);
      expect(harness.stdout).toEqual([
        'Dry run prerequisite plan: add @nx/eslint@0.0.1 as development dependencies.',
      ]);
      expect(harness.invocations).toHaveLength(1);
      expect(harness.invocations[0]).toMatchObject({
        capture: false,
        env: { MEGAMONO_INSTALL_PLAN: '["@nx/eslint"]' },
      });
      if (flags.some((flag) => flag.startsWith('--plan')))
        expect(
          harness.invocations[0].args.filter((arg) => arg.startsWith('--plan')),
        ).toEqual(['--planOnly=true']);
    });

    it.each(
      kinds.flatMap((kind) =>
        [true, false].map((installed) => [kind, installed] as const),
      ),
    )(
      'keeps Nx caches out of the workspace for a %s preview, installed=%s',
      async (kind, installed) => {
        const root = await workspace(
          'npm',
          installed ? LIBRARY : ['nx', '@megamono/plugin'],
        );
        let existed = false;
        const harness = io(root, ({ env }) => {
          existed = Boolean(
            env?.NX_CACHE_DIRECTORY &&
            existsSync(dirname(env.NX_CACHE_DIRECTORY)),
          );
          return { exitCode: 1 };
        });
        const result = await runMegamonoCli(
          [...commands[kind], '--dry-run'],
          harness.value,
        );
        expect(result.exitCode).toBe(1);
        expect(harness.invocations).toHaveLength(1);
        const { env } = harness.invocations[0];
        expect(env?.NX_DAEMON).toBe('false');
        const directory = dirname(env?.NX_CACHE_DIRECTORY ?? '');
        expect(dirname(directory)).toBe(tmpdir());
        expect(directory).not.toContain(root);
        expect(env?.NX_WORKSPACE_DATA_DIRECTORY).toBe(join(directory, 'data'));
        expect(env?.NX_PROJECT_GRAPH_CACHE_DIRECTORY).toBe(
          join(directory, 'data'),
        );
        expect(existed).toBe(true);
        expect(existsSync(directory)).toBe(false);
      },
    );

    it.each(kinds)('changes nothing for a %s that has them', async (kind) => {
      const root = await workspace('npm', LIBRARY);
      const harness = io(root);
      expect(
        (await runMegamonoCli(commands[kind], harness.value)).exitCode,
      ).toBe(0);
      expect(steps(harness.invocations)).toEqual(['generate']);
      expect(harness.invocations[0]).not.toHaveProperty('env');
      expect(harness.stdout).toEqual([]);
    });

    it.each(kinds)(
      'preserves a declared but uninstalled plugin when adding a %s',
      async (kind) => {
        const root = await workspace('npm');
        const path = join(root, 'package.json');
        const manifest = JSON.parse(await readFile(path, 'utf8'));
        for (const [field, specifier] of [
          ['dependencies', '^0.0.1'],
          ['devDependencies', 'file:./eslint'],
          ['optionalDependencies', '0.0.2'],
          ['peerDependencies', '*'],
        ]) {
          await json(path, {
            ...manifest,
            [field]: { ...manifest[field], '@nx/eslint': specifier },
          });
          const original = await readFile(path, 'utf8');
          for (const flags of [[], ['--dry-run']]) {
            const harness = io(root);
            const args = [...commands[kind], ...flags];
            expect((await runMegamonoCli(args, harness.value)).exitCode).toBe(
              3,
            );
            expect(harness.invocations).toEqual([]);
            expect(harness.stderr.join(' ')).toContain(
              '@nx/eslint is already declared',
            );
            expect(await readFile(path, 'utf8')).toBe(original);
          }
        }
      },
    );

    it.each(kinds)(
      'requires the plugins before delegating a %s with --skipInstall',
      async (kind) => {
        for (const installed of [[], ['@nx/js'], ['@nx/eslint']]) {
          const root = await workspace('npm', [
            'nx',
            '@megamono/plugin',
            ...installed,
          ]);
          const harness = io(root);
          const args = [...commands[kind], '--skipInstall'];
          const missing = ['@nx/js', '@nx/eslint'].filter(
            (name) => !installed.includes(name),
          );
          const hint = missing.map((name) => `${name}@0.0.1`).join(', ');
          const preview = io(root);
          expect(
            (await runMegamonoCli([...args, '--dry-run'], preview.value))
              .exitCode,
          ).toBe(0);
          expect(steps(preview.invocations)).toEqual(['plan']);
          expect(preview.stdout.join(' ')).toContain(
            `requires preinstalled generator plugins: ${hint}`,
          );
          expect(preview.invocations[0].env).not.toHaveProperty(
            'MEGAMONO_INSTALL_PLAN',
          );
          expect((await runMegamonoCli(args, harness.value)).exitCode).toBe(3);
          expect(harness.invocations).toEqual([]);
          expect(harness.stderr.join(' ')).toContain(
            `requires preinstalled generator plugins: ${hint}`,
          );
        }
      },
    );

    it.each(kinds)(
      "doesn't install with --skipInstall when a %s has its plugins",
      async (kind) => {
        const root = await workspace('npm', LIBRARY);
        const harness = io(root);
        const result = await runMegamonoCli(
          [...commands[kind], '--skipInstall'],
          harness.value,
        );
        expect(result.exitCode).toBe(0);
        expect(steps(harness.invocations)).toEqual(['generate']);
        expect(harness.invocations[0].args).toContain('--skipInstall');
      },
    );

    it.each(kinds)(
      'respects Nx preview flags and NX_DRY_RUN for a %s',
      async (kind) => {
        const root = await workspace('npm');
        for (const flag of [
          '-d',
          '--d',
          '-d=true',
          '--d=true',
          '--dry-run=false',
        ]) {
          const harness = io(root);
          if (flag === '--dry-run=false') vi.stubEnv('NX_DRY_RUN', 'true');
          try {
            const result = await runMegamonoCli(
              [...commands[kind], flag],
              harness.value,
            );
            expect(result.exitCode).toBe(0);
            expect(harness.invocations).toHaveLength(1);
            expect(harness.invocations[0]).toMatchObject({
              capture: false,
              command: process.execPath,
              env: { NX_DRY_RUN: 'true' },
            });
            expect(harness.stdout.join(' ')).toContain(
              '@nx/js@0.0.1, @nx/eslint@0.0.1',
            );
          } finally {
            vi.unstubAllEnvs();
          }
        }
      },
    );

    it.each(kinds)('installs nothing for a refused %s', async (kind) => {
      const root = await workspace('npm');
      const harness = io(root, () => ({
        exitCode: 1,
        stdout: 'The apps here are acme-api and acme-web.',
        stderr: 'There is no app acme-shop.',
      }));
      expect(
        (await runMegamonoCli(commands[kind], harness.value)).exitCode,
      ).toBe(1);
      expect(steps(harness.invocations)).toEqual(['plan']);
      expect(harness.stdout).toEqual([
        'The apps here are acme-api and acme-web.',
      ]);
      expect(harness.stderr).toEqual([
        'There is no app acme-shop.',
        expect.stringContaining('command exited with code 1'),
      ]);
    });

    it.each(kinds)('stops when the install for a %s fails', async (kind) => {
      const root = await workspace('npm');
      const harness = io(root, ({ args }) => ({
        exitCode: args.includes('install') ? 1 : 0,
      }));
      expect(
        (await runMegamonoCli(commands[kind], harness.value)).exitCode,
      ).toBe(3);
      expect(steps(harness.invocations)).toEqual(['plan', 'install']);
      expect(harness.stderr.at(-1)).toContain(
        'Retry: npm install --save-dev --save-exact @nx/js@0.0.1 @nx/eslint@0.0.1',
      );
    });

    it.each(kinds)('says how to go on when the %s fails', async (kind) => {
      const root = await workspace('npm');
      const harness = io(root, ({ args }) => ({
        exitCode: args.includes('generate') && !isPlan(args) ? 1 : 0,
      }));
      expect(
        (await runMegamonoCli(commands[kind], harness.value)).exitCode,
      ).toBe(1);
      expect(harness.stderr.at(-1)).toContain(
        'Dependencies already installed: @nx/js, @nx/eslint.',
      );
      expect(harness.stderr.at(-1)).toContain(
        `then retry: megamono ${commands[kind].join(' ')}`,
      );
    });
  });

  it('previews missing adapters without installation', async () => {
    const root = await workspace('pnpm');
    const harness = io(root);
    expect(
      (await runMegamonoCli(['add', 'app', 'web', '--dry-run'], harness.value))
        .exitCode,
    ).toBe(0);
    expect(harness.stdout[0]).toContain(
      'add @nx/next@0.0.1, @nx/playwright@0.0.1, @nx/js@0.0.1, @nx/eslint@0.0.1 as development dependencies',
    );
    expect(harness.invocations).toHaveLength(1);
    expect(harness.invocations[0].args).toContain('@megamono/plugin:app');
  });

  it('selects and confirms an application interactively', async () => {
    const root = await workspace('pnpm', [
      'nx',
      '@megamono/plugin',
      '@nx/nest',
      '@nx/jest',
      '@nx/eslint',
    ]);
    const harness = io(root, undefined, undefined, 'api', true);
    expect((await runMegamonoCli(['add', 'app'], harness.value)).exitCode).toBe(
      0,
    );
    expect(harness.invocations[0].args).toEqual([
      'exec',
      'nx',
      'generate',
      '@megamono/plugin:app',
      '--type=api',
      '--yes',
    ]);
  });

  it('selects web styling before confirming the application plan', async () => {
    const root = await workspace('pnpm', [
      'nx',
      '@megamono/plugin',
      '@nx/next',
      '@nx/playwright',
      '@nx/js',
      '@nx/eslint',
    ]);
    const harness = io(
      root,
      undefined,
      undefined,
      'web',
      true,
      undefined,
      undefined,
      undefined,
      'stylex',
    );
    expect((await runMegamonoCli(['add', 'app'], harness.value)).exitCode).toBe(
      0,
    );
    expect(harness.invocations[0].args).toContain('--styling=stylex');
  });

  it('refuses app and database mutations from an unsafe Git state', async () => {
    const root = await workspace('pnpm');
    const dirty = io(
      root,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      {
        available: true,
        clean: false,
        branch: 'feat/dirty',
        defaultBranch: 'main',
      },
    );

    expect(
      (
        await runMegamonoCli(
          ['add', 'app', 'api', '--interactive=false', '--yes'],
          dirty.value,
        )
      ).exitCode,
    ).toBe(3);
    expect(dirty.invocations).toEqual([]);
    expect(dirty.stderr.at(-1)).toContain('clean working tree');

    const defaultBranch = io(
      root,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      {
        available: true,
        clean: true,
        branch: 'main',
        defaultBranch: 'main',
      },
    );
    expect(
      (
        await runMegamonoCli(
          [
            'add',
            'database',
            'events',
            '--adapter=drizzle',
            '--interactive=false',
            '--yes',
          ],
          defaultBranch.value,
        )
      ).exitCode,
    ).toBe(3);
    expect(defaultBranch.invocations).toEqual([]);
    expect(defaultBranch.stderr.at(-1)).toContain('default branch main');
  });

  it('reports durable recovery after delegated add failures', async () => {
    const root = await workspace('npm');
    const app = io(root, (invocation) => ({
      exitCode: invocation.args.includes('@megamono/plugin:app') ? 4 : 0,
    }));
    expect(
      (
        await runMegamonoCli(
          ['add', 'app', 'api', '--interactive=false', '--yes'],
          app.value,
        )
      ).exitCode,
    ).toBe(4);
    expect(app.stderr.at(-1)).toContain(
      'Dependencies already installed: @nx/nest, @nx/jest, @nx/eslint',
    );
    expect(app.stderr.at(-1)).toContain('Inspect git diff');

    const database = io(root, (invocation) => ({
      exitCode: invocation.args.includes('@megamono/plugin:database') ? 4 : 0,
    }));
    expect(
      (
        await runMegamonoCli(
          [
            'add',
            'database',
            'events',
            '--adapter=drizzle',
            '--interactive=false',
            '--yes',
          ],
          database.value,
        )
      ).exitCode,
    ).toBe(4);
    expect(database.stderr.at(-1)).toContain(
      'Inspect git diff for partial files',
    );
  });

  it('delegates available generators and diagnoses gated names', async () => {
    const root = await workspace('pnpm');
    const harness = io(root);

    expect(
      (
        await runMegamonoCli(
          ['generate', 'docs-spec', 'workspace', '--title=Contract'],
          harness.value,
        )
      ).exitCode,
    ).toBe(0);
    expect(harness.invocations[0]).toMatchObject({
      command: 'pnpm',
      args: [
        'exec',
        'nx',
        'generate',
        '@megamono/plugin:docs-spec',
        'workspace',
        '--title=Contract',
      ],
    });

    const gated = await runMegamonoCli(
      ['generate', 'integration-sentry'],
      harness.value,
    );
    expect(gated.exitCode).toBe(3);
    expect(harness.stderr.at(-1)).toBe(
      'Generator integration-sentry is gated: The Sentry integration fixture contract has not passed.',
    );
    expect(harness.invocations).toHaveLength(1);
  });

  it('diagnoses reserved and unknown generators before Nx delegation', async () => {
    const root = await workspace('npm');
    const harness = io(root);

    expect(
      (
        await runMegamonoCli(
          ['generate', 'integration-postmark'],
          harness.value,
        )
      ).exitCode,
    ).toBe(3);
    expect(harness.stderr.at(-1)).toContain(
      'Generator integration-postmark is reserved:',
    );
    expect(
      (await runMegamonoCli(['generate', 'made-up'], harness.value)).exitCode,
    ).toBe(3);
    expect(harness.stderr.at(-1)).toBe(
      'Generator made-up is reserved: No canonical Megamono generator uses this name.',
    );
    expect(harness.invocations).toEqual([]);
  });

  it('delegates read-only survey through the workspace-local Nx binary', async () => {
    const root = await workspace('pnpm');
    const harness = io(join(root, 'apps', 'web'));
    await mkdir(harness.value.cwd, { recursive: true });

    const result = await runMegamonoCli(
      ['init', '--survey', '--only=docs,agents'],
      harness.value,
    );

    expect(result.exitCode).toBe(0);
    expect(harness.invocations).toEqual([
      {
        command: process.execPath,
        args: [
          expect.stringMatching(/node_modules\/nx\/bin\/cli\.js$/),
          'generate',
          '@megamono/plugin:workspace-init',
          '--survey',
          '--only=docs,agents',
        ],
        cwd: root,
        capture: false,
      },
    ]);
  });

  it.each([true, false])(
    'keeps survey stdout pure JSON (installed plugin: %s)',
    async (installed) => {
      const root = await workspace(
        'npm',
        installed ? ['nx', '@megamono/plugin'] : ['nx'],
      );
      const survey = {
        schemaVersion: 1,
        baseline: {},
        inventory: {},
        projects: [],
        recommendations: [],
        note: 'braces { and escaped "quotes" }',
      };
      const harness = io(root, ({ args }) =>
        args.includes('generate')
          ? {
              exitCode: 0,
              stdout: `NX Generating\n${JSON.stringify(survey, null, 2)}\nNOTE: dry run`,
              stderr: 'Nx warning',
            }
          : { exitCode: 0, stdout: 'npm installed packages' },
      );
      const result = await runMegamonoCli(
        ['adopt', '--format=json'],
        harness.value,
      );
      expect(result.exitCode).toBe(0);
      expect(JSON.parse(harness.stdout.join('\n'))).toEqual(survey);
      expect(harness.stderr.join('\n')).toContain('NX Generating');
      expect(harness.stderr.join('\n')).toContain('Nx warning');
      if (!installed)
        expect(harness.stderr.join('\n')).toContain('npm installed packages');
      expect(harness.invocations.every(({ capture }) => capture)).toBe(true);
    },
  );

  it.each([
    { exitCode: 7, stdout: 'NX graph failed' },
    { exitCode: 0, stdout: '{"unrelated":true}' },
    { exitCode: 0, stdout: '{"schemaVersion":1' },
  ])(
    'fails closed without JSON stdout for an unsuccessful survey: %j',
    async (response) => {
      const root = await workspace('npm');
      const harness = io(root, () => response);
      const result = await runMegamonoCli(
        ['adopt', '--format', 'json'],
        harness.value,
      );
      expect(result.exitCode).toBe(response.exitCode || 3);
      expect(harness.stdout).toEqual([]);
      expect(harness.stderr.join('\n')).toContain(response.stdout);
      expect(JSON.parse(harness.stderr.at(-1) ?? '{}')).toMatchObject({
        schemaVersion: 1,
        type: 'megamono.survey.error',
        code: response.exitCode
          ? 'survey-command-failed'
          : 'survey-output-invalid',
        exitCode: response.exitCode || 3,
      });
    },
  );

  it.each([0, 7])(
    'uses a completed private handoff and removes it even on exit %s',
    async (exitCode) => {
      const root = await workspace('npm');
      const survey = {
        schemaVersion: 1,
        baseline: {},
        inventory: {},
        projects: [],
        recommendations: [],
        large: 'é'.repeat(100_000),
      };
      let file = '';
      const harness = io(root, ({ env }) => {
        file = env?.MEGAMONO_SURVEY_OUTPUT_FILE ?? '';
        writeFileSync(file, JSON.stringify(survey), { flag: 'wx' });
        return { exitCode, stdout: 'NX banner and truncated logger output' };
      });
      const result = await runMegamonoCli(
        ['adopt', '--format=json'],
        harness.value,
      );
      expect(result.exitCode).toBe(exitCode);
      if (!exitCode)
        expect(JSON.parse(harness.stdout.join('\n'))).toEqual(survey);
      else expect(harness.stdout).toEqual([]);
      expect(existsSync(file)).toBe(false);
    },
  );

  it('reports staging and preflight failures without a success-shaped stdout payload', async () => {
    for (const packages of [['nx'], []]) {
      const root = await workspace('npm', packages);
      const harness = io(root, () => ({
        exitCode: 1,
        stdout: 'npm install failed',
      }));
      expect(
        (
          await runMegamonoCli(
            [
              'adopt',
              '--format=json',
              ...(packages.length ? [] : ['--local-packages=invalid']),
            ],
            harness.value,
          )
        ).exitCode,
      ).toBe(packages.length ? 3 : 2);
      expect(harness.stdout).toEqual([]);
      expect(JSON.parse(harness.stderr.at(-1) ?? '{}')).toMatchObject({
        type: 'megamono.survey.error',
        code: packages.length
          ? 'survey-staging-failed'
          : 'survey-preflight-failed',
      });
    }
  });

  it('stages a missing survey plugin outside the repository', async () => {
    const root = await workspace('pnpm', ['nx']);
    await json(join(root, 'node_modules/nx/package.json'), {
      name: 'nx',
      version: '23.1.1',
      bin: { nx: './dist/bin/nx.js' },
    });
    await mkdir(join(root, 'node_modules/nx/dist/bin'), { recursive: true });
    await writeFile(
      join(root, 'node_modules/nx/dist/bin/nx.js'),
      '// fixture executable',
    );
    const harness = io(root);

    const result = await runMegamonoCli(
      ['adopt', '--only=health,inference'],
      harness.value,
    );

    expect(result.exitCode).toBe(0);
    expect(harness.invocations).toHaveLength(2);
    expect(harness.invocations[0]).toMatchObject({
      command: process.execPath,
      args: expect.arrayContaining([
        expect.stringMatching(/npm\/bin\/npm-cli\.js$/),
        'install',
        'nx@23.1.1',
        '@megamono/plugin@0.0.1-test',
      ]),
    });
    expect(harness.invocations[0]?.cwd).not.toBe(root);
    expect(harness.invocations[1]).toMatchObject({
      command: process.execPath,
      args: expect.arrayContaining([
        'generate',
        expect.stringMatching(
          /megamono-survey-.*\/node_modules\/@megamono\/plugin\/generators.json:workspace-init$/,
        ),
        '--survey=true',
        '--only=health,inference',
      ]),
      cwd: root,
    });
    expect(harness.invocations[1]?.args[0]).toMatch(
      /node_modules\/nx\/dist\/bin\/nx.js$/,
    );
    expect(harness.invocations[1]?.args).toEqual(
      expect.arrayContaining(['--dry-run', '--survey=true']),
    );
    expect(harness.invocations[1]?.env).toEqual({
      NX_DAEMON: 'false',
      NX_CACHE_DIRECTORY: join(harness.invocations[0].cwd, 'nx-cache'),
      NX_WORKSPACE_DATA_DIRECTORY: join(harness.invocations[0].cwd, 'nx-data'),
    });
  });

  it('copies survey artifacts without registering or changing the Yalc store or repository', async () => {
    const root = await workspace('npm', ['nx']);
    const store = await mkdtemp(join(tmpdir(), 'megamono-survey-store-'));
    fixtures.push(store);
    const artifact = join(store, 'packages/@megamono/plugin/0.0.1');
    await json(join(artifact, 'package.json'), {
      name: '@megamono/plugin',
      version: '0.0.1',
    });
    await json(join(store, 'installations.json'), { sentinel: ['unchanged'] });
    const before = await readFile(join(root, 'package.json'), 'utf8');
    let staged = '';
    const harness = io(root, (invocation) => {
      if (invocation.command === 'yalc') {
        expect(invocation.args).toEqual(['dir']);
        return { exitCode: 0, stdout: store };
      }
      if (invocation.args.includes('install')) {
        staged = invocation.cwd;
        expect(
          JSON.parse(readFileSync(join(staged, 'package.json'), 'utf8'))
            .devDependencies,
        ).toEqual({ '@megamono/plugin': 'file:./plugin' });
        expect(readFileSync(join(staged, 'plugin/package.json'), 'utf8')).toBe(
          readFileSync(join(artifact, 'package.json'), 'utf8'),
        );
      }
      return { exitCode: 0 };
    });

    const result = await runMegamonoCli(
      ['adopt', '--local-packages=yalc'],
      harness.value,
    );

    expect(result.exitCode).toBe(0);
    expect(harness.invocations.map(({ command }) => command)).toEqual([
      'yalc',
      process.execPath,
      process.execPath,
    ]);
    expect(harness.invocations[0]?.args).toEqual(['dir']);
    expect(harness.invocations[1]?.args).not.toContain(
      '@megamono/plugin@0.0.1-test',
    );
    expect(await readFile(join(root, 'package.json'), 'utf8')).toBe(before);
    expect(
      JSON.parse(await readFile(join(store, 'installations.json'), 'utf8')),
    ).toEqual({ sentinel: ['unchanged'] });
    await expect(readFile(join(staged, 'package.json'))).rejects.toMatchObject({
      code: 'ENOENT',
    });
    await expect(readFile(join(root, 'yalc.lock'))).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });

  it('reports missing Yalc survey artifacts before installing a runtime', async () => {
    const root = await workspace('npm', ['nx']);
    const harness = io(root, () => ({
      exitCode: 0,
      stdout: join(root, 'missing-store'),
    }));
    await expect(
      runMegamonoCli(['adopt', '--local-packages=yalc'], harness.value),
    ).resolves.toEqual({ exitCode: 3 });
    expect(harness.stderr.join('\n')).toContain(
      'store has no @megamono/plugin',
    );
    expect(harness.invocations).toHaveLength(1);
  });

  it('distinguishes unreadable Yalc inventory from a missing publication', async () => {
    const root = await workspace('npm', ['nx']);
    const store = join(root, 'not-a-directory');
    await writeFile(store, 'fixture');
    const harness = io(root, () => ({ exitCode: 0, stdout: store }));
    expect(
      await runMegamonoCli(['adopt', '--local-packages=yalc'], harness.value),
    ).toEqual({ exitCode: 3 });
    expect(harness.stderr.join('\n')).toContain(
      'Unable to read the yalc store',
    );
    expect(harness.stderr.join('\n')).not.toContain(
      'Publish a compatible package',
    );
    expect(harness.invocations).toHaveLength(1);
  });

  it.each([
    ['--noDryRun'],
    ['--dryRun', 'false'],
    ['--survey=false'],
    ['--no-survey'],
    ['--noSurvey'],
    ['--survey', 'false'],
  ])('keeps the default adoption survey with %j', async (...options) => {
    const harness = io(await workspace('npm'));
    const result = await runMegamonoCli(
      ['adopt', '--only=health', '--yes', ...options],
      harness.value,
    );
    expect(result.exitCode).toBe(0);
    expect(harness.invocations).toHaveLength(1);
    expect(harness.invocations[0].args.slice(-3)).toEqual([
      '--survey',
      '--only=health',
      '--yes',
    ]);
  });

  it.each([
    ['--dryRun', '--no-dry-run'],
    ['--dry-run', '--dryRun=false'],
    ['--dry-run', '-d=false'],
    ['--survey', '--survey=false'],
    ['--survey', '--no-survey'],
    ['--dryRun', '--no-d'],
  ])(
    'never sends conflicting preview flags to Nx with %j',
    async (...flags) => {
      const harness = io(await workspace('npm'));
      const result = await runMegamonoCli(
        ['adopt', '--yes', '--only=health', ...flags],
        harness.value,
      );
      expect(result.exitCode).toBe(2);
      expect(harness.invocations).toHaveLength(0);
    },
  );

  it.each([false, true])(
    'preserves the literal tail after adoption safeguards, installed=%s',
    async (installed) => {
      const root = await workspace(
        'npm',
        installed ? ['nx', '@megamono/plugin'] : ['nx'],
      );
      const harness = io(root);
      const tail = [
        '--',
        '--write',
        '--dryRun',
        '--yes',
        '--artifact-manifest=missing',
        '--springbar',
        '--help',
      ];
      const configureSpringbar = vi.fn();
      const result = await runMegamonoCli(
        ['adopt', '--only=health', '--yes', ...tail],
        { ...harness.value, configureSpringbar },
      );
      expect(result.exitCode).toBe(0);
      expect(configureSpringbar).not.toHaveBeenCalled();
      const command = harness.invocations.at(-1)?.args ?? [];
      expect(command.slice(-tail.length)).toEqual(tail);
      const passed = command.slice(0, -tail.length);
      if (installed) expect(passed).toContain('--survey');
      else
        expect(passed.slice(-3)).toEqual([
          '--survey=true',
          '--dry-run',
          '--interactive=false',
        ]);
    },
  );

  it.each([
    'add springbar',
    'add feature demo',
    'add docs',
    'add library demo',
    'tidy',
  ])(
    'refuses conflicting preview switches for %s in either order',
    async (name) => {
      const command = name.split(' ');
      const root = await workspace('pnpm');
      for (const flags of [
        ['--dry-run', '--noDryRun'],
        ['--noDryRun', '--dry-run'],
        ['--dryRun', '--dry-run=false'],
        ['--dry-run=false', '--dryRun'],
      ]) {
        const harness = io(root);
        const configureSpringbar = vi.fn();
        const result = await runMegamonoCli([...command, '--yes', ...flags], {
          ...harness.value,
          configureSpringbar,
        });
        expect(result.exitCode).toBe(2);
        expect(harness.stderr.join('')).toContain(
          'Conflicting values for --dry-run',
        );
        expect(configureSpringbar).not.toHaveBeenCalled();
        expect(harness.invocations).toHaveLength(0);
      }
    },
  );

  it.each([
    'tidy --yes --dry-run=true false',
    'tidy --yes --dryRun true false',
    'add springbar --yes --dryRun=true false',
    'add springbar --yes --dry-run true false',
    'add app web --yes --skip-install=true false',
    'add app web --yes --skipInstall true false',
    'adopt --write --yes --dry-run=true false',
    'adopt --write --yes --dry-run true false',
  ])(
    'refuses surplus boolean values before a write for %s',
    async (command) => {
      const harness = io(await workspace('npm'));
      const configureSpringbar = vi.fn();
      const result = await runMegamonoCli(command.split(' '), {
        ...harness.value,
        configureSpringbar,
      });
      expect(result.exitCode).toBe(2);
      expect(harness.stderr.join('')).toContain('takes only one boolean value');
      expect(configureSpringbar).not.toHaveBeenCalled();
      expect(harness.invocations).toHaveLength(0);
    },
  );

  it.each([
    ['runtime api --output-path dist', '--targetProject=api --outputPath=dist'],
    [
      'dependencies --checkActiveToolchain=false',
      '--checkActiveToolchain=false',
    ],
    [
      'container --dockerfile demo/Dockerfile --smoke',
      '--dockerfile demo/Dockerfile --smoke',
    ],
  ])(
    'forwards Nx switches before executor overrides for %s',
    async (command, options) => {
      const harness = io(await workspace('pnpm'));
      const args = [
        'verify',
        ...command.split(' '),
        '--skip-nx-cache',
        '--output-style=static',
        '--',
        '--untouchedValue=x',
      ];
      const result = await runMegamonoCli(args, harness.value);
      expect(result.exitCode).toBe(0);
      expect(harness.invocations[0].args.slice(3)).toEqual([
        '--skip-nx-cache',
        '--output-style=static',
        '--',
        ...options.split(' '),
        '--untouchedValue=x',
      ]);
    },
  );

  it('does not read artifact or option names from the literal tail', async () => {
    const harness = io(await workspace('pnpm'));
    const tail = [
      '--',
      '--artifact-manifest=missing',
      '--outputPath',
      'example',
    ];
    const result = await runMegamonoCli(
      ['verify', 'runtime', 'api', '--output-path', 'dist', ...tail],
      harness.value,
    );
    expect(result.exitCode).toBe(0);
    expect(harness.invocations[0].args.slice(-tail.length - 2)).toEqual([
      '--',
      '--targetProject=api',
      '--outputPath=dist',
      ...tail.slice(1),
    ]);
  });

  it('appends the separator after generated flags and ignores literal install and write options', async () => {
    const harness = io(
      await workspace('pnpm', [
        'nx',
        '@megamono/plugin',
        '@nx/js',
        '@nx/eslint',
      ]),
    );
    const tail = [
      '--',
      '--yes',
      '--localPackages=yalc',
      '--skipInstall',
      '--name=other',
    ];
    const result = await runMegamonoCli(
      ['add', 'library', 'lib', '--dryRun', ...tail],
      harness.value,
    );
    expect(result.exitCode).toBe(0);
    expect(harness.invocations).toHaveLength(1);
    expect(harness.invocations[0].args.slice(-tail.length - 1)).toEqual([
      '--planOnly=true',
      ...tail,
    ]);
  });

  it('defaults adopt to a read-only survey and requires write for mutation', async () => {
    const root = await workspace('pnpm');
    const surveyed = io(root);

    expect((await runMegamonoCli(['adopt'], surveyed.value)).exitCode).toBe(0);
    expect(surveyed.invocations[0]?.args).toEqual(
      expect.arrayContaining(['@megamono/plugin:workspace-init', '--survey']),
    );

    const written = io(root);
    expect(
      (
        await runMegamonoCli(
          ['adopt', '--only=health', '--write', '--yes'],
          written.value,
        )
      ).exitCode,
    ).toBe(0);
    expect(written.invocations[0]?.args).toEqual(
      expect.arrayContaining([
        '@megamono/plugin:workspace-init',
        '--only=health',
        '--yes',
      ]),
    );
    expect(written.invocations[0]?.args).not.toContain('--survey');
    expect(written.invocations[0]?.args).not.toContain('--write');
  });

  it('gates qualification on selected artifacts without running Nx or installing', async () => {
    const root = await workspace('pnpm');
    await json(join(root, 'vendor/plugin/package.json'), {
      name: '@megamono/plugin',
      version: '0.0.1',
    });
    await writeFile(join(root, 'vendor/plugin/receipt.txt'), 'selected');
    const selection = {
      version: 1,
      artifacts: [{ package: '@megamono/plugin', from: 'vendor/plugin' }],
    };
    await json(join(root, '.megamono/qualification-artifacts.json'), selection);
    for (const args of [
      ['verify', 'runtime', 'api'],
      ['verify', 'dependencies'],
      ['verify', 'container'],
      ['adopt', '--write', '--yes'],
      ['add', 'integration', '--packages=@playstack/mail', '--yes'],
    ]) {
      const harness = io(root);
      expect((await runMegamonoCli(args, harness.value)).exitCode).toBe(3);
      expect(harness.invocations).toEqual([]);
      expect(harness.stderr.join('')).toContain('Artifact alignment failed');
    }
    const report = io(root);
    expect(
      (await runMegamonoCli(['verify', 'artifacts', '--json'], report.value))
        .exitCode,
    ).toBe(1);
    expect(JSON.parse(report.stdout.join('')).artifacts[0].status).toBe(
      'mismatch',
    );
    expect(report.invocations).toEqual([]);

    await writeFile(
      join(root, 'node_modules/@megamono/plugin/receipt.txt'),
      'selected',
    );
    await json(join(root, 'reviewed.json'), selection);
    const repaired = io(root);
    expect(
      (
        await runMegamonoCli(
          ['verify', 'dependencies', '--artifact-manifest=reviewed.json'],
          repaired.value,
        )
      ).exitCode,
    ).toBe(0);
    expect(repaired.invocations).toHaveLength(1);
    expect(repaired.invocations[0].args).not.toContain(
      '--artifact-manifest=reviewed.json',
    );
  });

  describe('health', () => {
    async function withHealthTarget(profile = true) {
      const root = await workspace('pnpm');
      await json(join(root, 'megamono.json'), { docs: { root: 'handbook' } });
      await json(join(root, 'handbook/project.json'), {
        name: 'megamono-docs',
        targets: { health: {} },
      });
      if (profile)
        await json(
          join(
            root,
            'node_modules/@megamono/plugin/dist/executors/health/schema.json',
          ),
          { properties: { profile: {} } },
        );
      return root;
    }
    const targets = (harness: ReturnType<typeof io>) =>
      harness.invocations.map(({ args }) => args.slice(1).join(' '));

    it('passes literal check arguments without changing the health profile', async () => {
      const harness = io(await withHealthTarget());
      const result = await runMegamonoCli(
        ['health', '--', '--profile=ci'],
        harness.value,
      );
      expect(result.exitCode).toBe(0);
      expect(targets(harness)).toEqual([
        'run megamono:check -- --profile=ci',
        'run megamono-docs:health',
      ]);
    });

    it('keeps Nx runner options before a literal health tail', async () => {
      const harness = io(await withHealthTarget());
      const result = await runMegamonoCli(
        ['health', '--skip-nx-cache', '--', '--profile=ci'],
        harness.value,
      );
      expect(result.exitCode).toBe(0);
      expect(targets(harness)).toEqual([
        'run megamono:check --skip-nx-cache -- --profile=ci',
        'run megamono-docs:health',
      ]);
    });

    it('runs check, then the health target, with one profile', async () => {
      const harness = io(await withHealthTarget());
      const result = await runMegamonoCli(
        ['health', '--profile=migration', '--verbose'],
        harness.value,
      );
      expect(result).toEqual({ exitCode: 0 });
      expect(targets(harness)).toEqual([
        'run megamono:check --profile=migration --verbose',
        'run megamono-docs:health --profile=migration',
      ]);
    });

    it("leaves out a profile that an older plugin's health doesn't take", async () => {
      const harness = io(await withHealthTarget(false));
      await runMegamonoCli(['health', '--profile=ci'], harness.value);
      expect(targets(harness)[1]).toBe('run megamono-docs:health');
    });

    it.each([
      [1, 0, 1],
      [0, 2, 2],
      [1, 2, 2],
    ])(
      'runs both when check exits %i and health exits %i',
      async (check, health, exitCode) => {
        const harness = io(await withHealthTarget(), ({ args }) => ({
          exitCode: args.includes('megamono:check') ? check : health,
        }));
        expect(await runMegamonoCli(['health'], harness.value)).toEqual({
          exitCode,
        });
        expect(harness.invocations).toHaveLength(2);
      },
    );

    it.each([
      [0, 0],
      [1, 1],
    ])(
      'prints only the report with --json when check exits %i',
      async (check, exitCode) => {
        const report = { schemaVersion: 1, success: !check, errors: [] };
        const harness = io(await withHealthTarget());
        const runCommand = vi.fn(
          async (
            _command: string,
            args: readonly string[],
            options: {
              readonly capture?: boolean;
              readonly env?: Readonly<Record<string, string>>;
            },
          ) => {
            // Nothing goes to the terminal on its own.
            expect(options.capture).toBe(true);
            const isCheck = args.includes('megamono:check');
            // A repository can cache the check, and Nx then only repeats what
            // the last one printed.
            if (isCheck && args.includes('--skip-nx-cache'))
              await writeFile(
                options.env?.['MEGAMONO_CHECK_OUTPUT_FILE'] ?? '',
                JSON.stringify(report),
              );
            return {
              exitCode: isCheck ? check : 0,
              stdout: `NX  ${isCheck ? 'check' : 'health'}`,
            };
          },
        );
        expect(
          await runMegamonoCli(['health', '--json'], {
            ...harness.value,
            runCommand,
          }),
        ).toEqual({ exitCode });
        expect(harness.stdout.map((text) => JSON.parse(text))).toEqual([
          report,
        ]);
        expect(harness.stderr).toEqual(
          expect.arrayContaining(['NX  check', 'NX  health']),
        );
      },
    );

    it('prints no report with --json when there is none', async () => {
      const stopped = io(await withHealthTarget(), () => ({ exitCode: 1 }));
      expect(await runMegamonoCli(['health', '--json'], stopped.value)).toEqual(
        { exitCode: 1 },
      );
      expect(stopped.stdout).toEqual([]);
      expect(stopped.stderr.join('')).toMatch(
        /too old for --json\. To update it, run: /,
      );

      const older = io(await withHealthTarget());
      expect(await runMegamonoCli(['health', '--json'], older.value)).toEqual({
        exitCode: 3,
      });
      expect(older.stdout).toEqual([]);
      expect(older.stderr.join('')).toMatch(
        /too old for --json\. To update it, run: /,
      );
    });

    it('says so when the workspace has no health target', async () => {
      const harness = io(await workspace('pnpm'));
      expect(await runMegamonoCli(['health'], harness.value)).toEqual({
        exitCode: 0,
      });
      expect(harness.stderr.join('')).toContain('Only megamono:check ran');
    });
  });

  describe('tidy', () => {
    async function withTidy() {
      const root = await workspace('pnpm');
      await json(
        join(root, 'node_modules/@megamono/plugin/availability.json'),
        {
          generators: { tidy: { status: 'available' } },
        },
      );
      return root;
    }
    function reporting(root: string, report: object, exitCode = 0) {
      const harness = io(root);
      const runCommand = vi.fn(
        async (
          _command: string,
          _args: readonly string[],
          options: { readonly env?: Readonly<Record<string, string>> },
        ) => {
          await writeFile(
            options.env?.['MEGAMONO_TIDY_OUTPUT_FILE'] ?? '',
            JSON.stringify(report),
          );
          return { exitCode, stdout: 'NX  Generating', stderr: '' };
        },
      );
      return {
        ...harness,
        runCommand,
        value: { ...harness.value, runCommand },
      };
    }

    it('prints only the plan on stdout with --json', async () => {
      const report = { schemaVersion: 1, status: 'planned', items: [] };
      const harness = reporting(await withTidy(), report);
      const result = await runMegamonoCli(
        ['tidy', '--json', '--only', 'docs,tags', '--profile=ci'],
        harness.value,
      );
      expect(result).toEqual({ exitCode: 0 });
      expect(harness.stdout.map((text) => JSON.parse(text))).toEqual([report]);
      expect(harness.stderr.join('')).toContain('NX  Generating');
      expect(harness.runCommand.mock.calls[0][1].slice(1)).toEqual([
        'generate',
        '@megamono/plugin:tidy',
        '--json',
        '--only=docs,tags',
        '--profile=ci',
      ]);
    });

    it.each([
      ['applied', undefined, 0],
      ['refused', 'uncommitted-changes', 3],
      ['failed', 'invalid-options', 2],
      ['failed', 'unresolved-findings', 1],
    ])('exits for %s (%s) with %i %i', async (status, code, exitCode) => {
      const harness = reporting(
        await withTidy(),
        { status, ...(code ? { error: { code, message: 'x' } } : {}) },
        exitCode && 1,
      );
      expect(await runMegamonoCli(['tidy', '--yes'], harness.value)).toEqual({
        exitCode,
      });
    });

    it('fails when Nx stops before there is a plan', async () => {
      const harness = io(await withTidy(), () => ({ exitCode: 1 }));
      expect(await runMegamonoCli(['tidy'], harness.value)).toEqual({
        exitCode: 1,
      });
    });

    it.each([
      [
        ['--profile=nope'],
        '--profile takes development, migration, ci, release',
      ],
      [['--profile'], '--profile requires a value'],
      [['--force'], "megamono tidy doesn't take --force"],
      [['--', '--yes'], "megamono tidy doesn't take --"],
      [
        ['--yes', '--dryRun', '--no-dry-run'],
        'Conflicting values for --dry-run',
      ],
    ])(
      'prints the problem with %j as JSON too, and exits 2',
      async (args, text) => {
        const plain = io(await withTidy());
        expect(
          (await runMegamonoCli(['tidy', ...args], plain.value)).exitCode,
        ).toBe(2);
        expect(plain.stdout.join('')).toBe('');
        expect(plain.stderr.join('')).toContain(text);
        const json = io(await withTidy());
        expect(
          (await runMegamonoCli(['tidy', '--json', ...args], json.value))
            .exitCode,
        ).toBe(2);
        expect(JSON.parse(json.stdout.join(''))).toMatchObject({
          schemaVersion: 1,
          type: 'megamono.tidy',
          status: 'failed',
          error: {
            code: 'invalid-options',
            message: expect.stringContaining(text),
          },
        });
      },
    );

    it('rejects an option it does not have, and an older plugin', async () => {
      const harness = io(await withTidy());
      expect(
        (await runMegamonoCli(['tidy', '--force'], harness.value)).exitCode,
      ).toBe(2);
      const old = io(await workspace('pnpm'));
      await json(
        join(old.value.cwd, 'node_modules/@megamono/plugin/availability.json'),
        { generators: {} },
      );
      expect((await runMegamonoCli(['tidy'], old.value)).exitCode).toBe(3);
      expect(old.stderr.join('')).toContain("doesn't have tidy yet");
      expect([...harness.invocations, ...old.invocations]).toEqual([]);
    });
  });

  describe('explain', () => {
    async function withExplain() {
      const root = await workspace('pnpm');
      const entry = join(root, 'node_modules/@megamono/plugin/dist/explain.js');
      await mkdir(dirname(entry), { recursive: true });
      await writeFile(entry, '');
      return { root, entry: await realpath(entry) };
    }

    it.each([
      [[], ['--format=text']],
      [
        ['acme-api', '--format=md'],
        ['--format=md', '--project=acme-api'],
      ],
      [
        ['--format', 'text', '@acme/api'],
        ['--format=text', '--project=@acme/api'],
      ],
      [
        ['--json', 'web'],
        ['--format=json', '--project=web'],
      ],
      [['--json', '--format=json'], ['--format=json']],
    ])(
      'starts the local plugin without Nx for %j, and passes on its exit code',
      async (args, passed) => {
        const { root, entry } = await withExplain();
        const folder = join(root, 'apps/web');
        await mkdir(folder, { recursive: true });
        const harness = io(folder, () => ({ exitCode: 1 }));
        expect(
          await runMegamonoCli(['explain', ...args], harness.value),
        ).toEqual({ exitCode: 1 });
        expect(harness.invocations).toMatchObject([
          {
            command: process.execPath,
            args: [entry, `--root=${root}`, ...passed],
            cwd: root,
          },
        ]);
        expect(harness.stdout).toEqual([]);
      },
    );

    it.each([
      [['--fix'], "megamono explain doesn't take --fix."],
      [[''], "megamono explain doesn't take an empty name."],
      [['a', 'b'], 'megamono explain takes one project.'],
      [['--format'], '--format takes text, md, json.'],
      [['--format=html'], '--format takes text, md, json.'],
      [['--format=md', '--format=md'], '--format can only be given once.'],
      [['--format=md'], 'Use either --json or --format=md.', '--json'],
    ])('exits 2 for %j, in JSON too', async (args, message, extra = '') => {
      const { root } = await withExplain();
      const invocations: unknown[] = [];
      for (const json of [false, true]) {
        const harness = io(root);
        const { exitCode } = await runMegamonoCli(
          ['explain', ...args, ...(json || extra ? ['--json'] : [])],
          harness.value,
        );
        invocations.push(...harness.invocations);
        // With --json, a format that isn't valid is still the first problem.
        expect(exitCode).toBe(2);
        expect(harness.stderr.join('')).toContain(message);
        if (json)
          expect(JSON.parse(harness.stdout.join(''))).toEqual({
            schemaVersion: 1,
            type: 'megamono.explain',
            status: 'failed',
            error: { code: 'invalid-options', message },
          });
      }
      expect(invocations).toEqual([]);
    });

    it('says what it needs when it cannot start', async () => {
      const bare = await workspace('pnpm');
      const missing = await workspace('npm');
      await rm(join(missing, 'node_modules'), { recursive: true });
      const unadopted = await workspace('npm');
      await rm(join(unadopted, 'megamono.json'));
      for (const [root, message] of [
        [bare, "doesn't have explain yet. To update it, run: pnpm add"],
        [missing, 'To install them, run: npm install'],
        [unadopted, 'megamono adopt shows what Megamono would add'],
        [tmpdir(), 'Run explain inside a repository.'],
      ]) {
        const plain = io(root);
        const json = io(root);
        const result = { exitCode: 3 };
        expect(await runMegamonoCli(['explain'], plain.value)).toEqual(result);
        expect(plain.stderr.join('')).toContain(message);
        expect(plain.stdout).toEqual([]);
        expect(
          await runMegamonoCli(['explain', '--format=json'], json.value),
        ).toEqual(result);
        expect(JSON.parse(json.stdout.join(''))).toMatchObject({
          type: 'megamono.explain',
          status: 'failed',
          error: { code: 'preflight', message: expect.any(String) },
        });
        expect([...plain.invocations, ...json.invocations]).toEqual([]);
      }
    });
  });

  describe('cache', () => {
    async function withCache() {
      const root = await workspace('pnpm');
      const entry = join(root, 'node_modules/@megamono/plugin/dist/cache.js');
      await mkdir(dirname(entry), { recursive: true });
      await writeFile(entry, '');
      return { root, entry: await realpath(entry) };
    }

    it.each([
      [['--no-stale-outputs'], ['--fallbacks', '--orphans']],
      [['--staleOutputs=false'], ['--fallbacks', '--orphans']],
      [
        ['--stale-outputs', '--noStaleOutputs'],
        ['--fallbacks', '--orphans'],
      ],
      [['--no-staleOutputs', '--stale-outputs'], ['--stale-outputs']],
      [['--staleOutputs', 'false', '--orphans'], ['--orphans']],
      [['--fallbacks', '--noStaleOutputs'], ['--fallbacks']],
    ])('passes only the selected kinds for %j', async (selectors, expected) => {
      const { root, entry } = await withCache();
      const harness = io(root);
      expect(
        await runMegamonoCli(
          ['cache', 'prune', ...selectors, '--yes', '--json'],
          harness.value,
        ),
      ).toEqual({ exitCode: 0 });
      expect(harness.invocations.map(({ args }) => args)).toEqual([
        [entry, 'prune', `--root=${root}`, '--json', ...expected, '--yes'],
      ]);
    });

    it.each([
      [['status'], ['status', '--root']],
      [
        ['prune', '--yes', '--orphans', '--json'],
        ['prune', '--root', '--json', '--orphans', '--yes'],
      ],
    ])('starts the local plugin without Nx for %j', async (args, passed) => {
      const { root, entry } = await withCache();
      const harness = io(root, () => ({ exitCode: 1 }));
      expect(await runMegamonoCli(['cache', ...args], harness.value)).toEqual({
        exitCode: 1,
      });
      expect(harness.invocations).toMatchObject([
        {
          command: process.execPath,
          args: [
            entry,
            ...passed.map((part) =>
              part === '--root' ? `--root=${root}` : part,
            ),
          ],
          cwd: root,
        },
      ]);
    });

    it.each([
      [[], 'Use megamono cache with status, verify or prune.'],
      [['clear'], 'Use megamono cache with status, verify or prune.'],
      [['status', '--fix'], "megamono cache status doesn't take --fix."],
      [['prune', 'all'], "megamono cache prune doesn't take all."],
      [
        ['prune', '--json', '--', '--yes'],
        "megamono cache prune doesn't take --.",
      ],
    ])('exits 2 for %j, in JSON too', async (args, message) => {
      const { root } = await withCache();
      const harness = io(root);
      expect(
        await runMegamonoCli(['cache', ...args, '--json'], harness.value),
      ).toEqual({ exitCode: 2 });
      expect(harness.stderr.join('')).toContain(message);
      expect(JSON.parse(harness.stdout.join(''))).toMatchObject({
        type: 'megamono.cache',
        status: 'failed',
        error: { code: 'invalid-options', message },
      });
      expect(harness.invocations).toEqual([]);
    });

    it('says what to install when the plugin cannot answer', async () => {
      const root = await workspace('pnpm');
      const harness = io(root);
      expect(await runMegamonoCli(['cache', 'status'], harness.value)).toEqual({
        exitCode: 3,
      });
      expect(harness.stderr.join('')).toContain(
        "The installed @megamono/plugin doesn't have cache status yet",
      );
    });
  });

  describe('doctor', () => {
    async function withDoctor() {
      const root = await workspace('pnpm');
      const entry = join(root, 'node_modules/@megamono/plugin/dist/doctor.js');
      await mkdir(dirname(entry), { recursive: true });
      await writeFile(entry, '');
      return { root, entry: await realpath(entry) };
    }

    it('starts the local plugin without Nx, and passes on its exit code', async () => {
      const { root, entry } = await withDoctor();
      const folder = join(root, 'apps/web');
      await mkdir(folder, { recursive: true });
      const harness = io(folder, () => ({ exitCode: 1 }));
      expect(
        await runMegamonoCli(
          ['doctor', '--json', '--project', 'web'],
          harness.value,
        ),
      ).toEqual({ exitCode: 1 });
      expect(harness.invocations).toMatchObject([
        {
          command: process.execPath,
          args: [entry, `--root=${root}`, '--json', '--project=web'],
          cwd: root,
        },
      ]);
      expect(harness.stdout).toEqual([]);
    });

    it.each([
      [['--fix'], "megamono doctor doesn't take --fix."],
      [['--project'], '--project takes the name of a project.'],
      [['--project='], '--project takes the name of a project.'],
      [['--project=a', '--project=b'], '--project can only be given once.'],
    ])('exits 2 for %j, in JSON too', async (args, message) => {
      const { root } = await withDoctor();
      const plain = io(root);
      expect(
        (await runMegamonoCli(['doctor', ...args], plain.value)).exitCode,
      ).toBe(2);
      expect(plain.stderr.join('')).toContain(message);
      const json = io(root);
      expect(
        (await runMegamonoCli(['doctor', '--json', ...args], json.value))
          .exitCode,
      ).toBe(2);
      expect(JSON.parse(json.stdout.join(''))).toMatchObject({
        type: 'megamono.doctor',
        status: 'failed',
        error: { code: 'invalid-options', message },
      });
      expect([...plain.invocations, ...json.invocations]).toEqual([]);
    });

    async function report(root: string) {
      const harness = io(root);
      const { exitCode } = await runMegamonoCli(
        ['doctor', '--json'],
        harness.value,
      );
      expect(harness.invocations).toEqual([]);
      return { exitCode, ...JSON.parse(harness.stdout.join('')) };
    }

    it.each(['npm', 'pnpm', 'yarn', 'bun'] as const)(
      'says to install the dependencies with %s first',
      async (manager) => {
        const root = await workspace(manager);
        await rm(join(root, 'node_modules'), { recursive: true });
        const result = await report(root);
        expect(result.exitCode).toBe(1);
        expect(result.complete).toBe(false);
        expect(result.results.map(({ id }: { id: string }) => id)).toEqual([
          'node',
          manager,
          'dependencies',
        ]);
        expect(result.results.at(-1).fix.commands).toEqual([
          `${manager} install`,
        ]);
        const schema = JSON.parse(
          readFileSync(
            join(
              __dirname,
              '../../../plugin/schemas/doctor-report.schema.json',
            ),
            'utf8',
          ),
        );
        for (const { category } of result.results)
          expect(schema.$defs.result.properties.category.examples).toContain(
            category,
          );
      },
    );

    it('says how to adopt Megamono, or Nx, in a repository without them', async () => {
      const root = await workspace('npm', ['nx']);
      await rm(join(root, 'megamono.json'));
      expect((await report(root)).notes).toContainEqual(
        expect.objectContaining({
          id: 'not-adopted',
          message: expect.stringContaining('megamono adopt'),
        }),
      );
      await rm(join(root, 'nx.json'));
      expect((await report(root)).notes).toContainEqual(
        expect.objectContaining({
          message: expect.stringContaining('npx nx@latest init'),
        }),
      );
    });

    it('names the update when the installed plugin has no doctor', async () => {
      const result = await report(await workspace('pnpm'));
      expect(result).toMatchObject({
        exitCode: 3,
        error: {
          code: 'preflight',
          message: expect.stringContaining('pnpm add'),
        },
      });
    });

    it('exits 3 where there is nothing to check', async () => {
      const root = await mkdtemp(join(tmpdir(), 'megamono-cli-'));
      fixtures.push(root);
      expect(await report(root)).toMatchObject({
        exitCode: 3,
        error: { message: expect.stringContaining('no package.json') },
      });
    });
  });

  it('runs composable health and portability targets through local Nx', async () => {
    const root = await workspace('pnpm');
    const harness = io(root);

    expect(
      (await runMegamonoCli(['health', '--profile=migration'], harness.value))
        .exitCode,
    ).toBe(0);
    expect(
      (
        await runMegamonoCli(
          [
            'verify',
            'runtime',
            'api',
            '--outputPath=dist/apps/api',
            '--webpackEvidence=.megamono/api-webpack-evidence.json',
          ],
          harness.value,
        )
      ).exitCode,
    ).toBe(0);
    expect(
      (await runMegamonoCli(['verify', 'dependencies'], harness.value))
        .exitCode,
    ).toBe(0);
    expect(
      (
        await runMegamonoCli(
          ['verify', 'container', '--dockerfile=apps/api/Dockerfile'],
          harness.value,
        )
      ).exitCode,
    ).toBe(0);

    expect(harness.invocations.map(({ args }) => args)).toEqual([
      [
        expect.stringMatching(/node_modules\/nx\/bin\/cli\.js$/),
        'run',
        'megamono:check',
        '--profile=migration',
      ],
      [
        expect.stringMatching(/node_modules\/nx\/bin\/cli\.js$/),
        'run',
        'megamono:verify-runtime',
        '--targetProject=api',
        '--outputPath=dist/apps/api',
        '--webpackEvidence=.megamono/api-webpack-evidence.json',
      ],
      [
        expect.stringMatching(/node_modules\/nx\/bin\/cli\.js$/),
        'run',
        'megamono:verify-dependencies',
      ],
      [
        expect.stringMatching(/node_modules\/nx\/bin\/cli\.js$/),
        'run',
        'megamono:verify-container',
        '--dockerfile=apps/api/Dockerfile',
      ],
    ]);
  });

  it('verifies dependencies without running Yarn from the repository', async () => {
    const root = await workspace('yarn');
    const bin = await mkdtemp(join(tmpdir(), 'megamono-cli-bin-'));
    fixtures.push(bin);
    await writeFile(
      join(bin, 'yarn'),
      `#!/bin/sh
[ -f "\${YARN_RC_FILENAME:-.yarnrc.yml}" ] && echo plugin >> ran
[ -z "$YARN_IGNORE_PATH" ] && echo yarnPath >> ran
echo 1.0.0
`,
      { mode: 0o755 },
    );
    await writeFile(join(root, '.yarnrc.yml'), 'yarnPath: yarn-0.9.0.cjs\n');
    await writeFile(join(root, 'yarn-0.9.0.cjs'), '');
    vi.stubEnv('PATH', bin);
    try {
      const harness = io(root);
      const { exitCode } = await runMegamonoCli(['verify', 'dependencies'], {
        ...harness.value,
        activeToolchainState: undefined,
      });
      expect(exitCode).toBe(3);
      // The name of the file says which version it is.
      expect(harness.stderr.join('\n')).toMatch(
        /yarn 0\.9\.0 is older than Megamono supports/,
      );
      expect(existsSync(join(root, 'ran'))).toBe(false);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it.each([
    // The plugin warns about this one.
    ['yarn-berry.cjs', 0, /^$/],
    // Yarn can't start without it.
    ['missing.cjs', 3, /its version can't be read/],
  ])('init with yarnPath %s exits %i', async (file, expected, stderr) => {
    const root = await workspace('yarn');
    const bin = await mkdtemp(join(tmpdir(), 'megamono-cli-bin-'));
    fixtures.push(bin);
    await writeFile(
      join(bin, 'yarn'),
      '#!/bin/sh\n[ -z "$YARN_IGNORE_PATH" ] && echo yarnPath >> ran\necho 1.22.22\n',
      { mode: 0o755 },
    );
    await writeFile(join(root, '.yarnrc.yml'), `yarnPath: ${file}\n`);
    await writeFile(join(root, 'yarn-berry.cjs'), '');
    vi.stubEnv('PATH', bin);
    try {
      const harness = io(root);
      const value = { ...harness.value, activeToolchainState: undefined };
      const init = await runMegamonoCli(['init', '--dry-run'], value);
      expect(init.exitCode).toBe(expected);
      const verify = await runMegamonoCli(['verify', 'dependencies'], value);
      expect(verify.exitCode).toBe(expected);
      expect(harness.stderr.join('\n')).toMatch(stderr);
      expect(existsSync(join(root, 'ran'))).toBe(false);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('forwards a named adoption profile to the workspace-local plugin', async () => {
    const root = await workspace('pnpm');
    const harness = io(root);

    const result = await runMegamonoCli(
      ['init', '--profile=pilot', '--dry-run'],
      harness.value,
    );

    expect(result.exitCode).toBe(0);
    expect(harness.invocations[0]).toMatchObject({
      command: process.execPath,
      args: [
        expect.stringMatching(/node_modules\/nx\/bin\/cli\.js$/),
        'generate',
        '@megamono/plugin:workspace-init',
        '--profile=pilot',
        '--dry-run',
      ],
    });
  });

  it('uses the npm command family and propagates delegated failures', async () => {
    const root = await workspace('npm');
    const harness = io(root, () => ({ exitCode: 4 }));

    const result = await runMegamonoCli(
      ['init', '--interactive=false', '--yes'],
      harness.value,
    );

    expect(result.exitCode).toBe(4);
    expect(harness.invocations[0]).toMatchObject({
      command: 'npm',
      args: [
        'exec',
        'nx',
        '--',
        'generate',
        '@megamono/plugin:workspace-init',
        '--interactive=false',
        '--yes',
      ],
    });
  });

  it('delegates requested Playstack capabilities to yalc-aware Playstack after Megamono init', async () => {
    const root = await workspace('pnpm');
    const store = await mkdtemp(join(tmpdir(), 'megamono-cli-yalc-'));
    fixtures.push(store);
    for (const packageName of ['@playstack/cli']) {
      await json(
        join(
          store,
          'packages',
          ...packageName.split('/'),
          '0.1.0',
          'package.json',
        ),
        { name: packageName, version: '0.1.0' },
      );
    }
    const projects = {
      web: {
        root: 'apps/web',
        projectType: 'application',
        tags: ['platform:web', 'type:app'],
      },
      api: {
        root: 'apps/api',
        projectType: 'application',
        tags: ['platform:node', 'type:app'],
      },
    } as const;
    const harness = io(root, (invocation) => {
      if (invocation.command === 'yalc' && invocation.args[0] === 'dir') {
        return { exitCode: 0, stdout: store };
      }
      return surfaceGraphResult(invocation, projects) ?? { exitCode: 0 };
    });

    const result = await runMegamonoCli(
      [
        'init',
        '--playstack-packages=auth',
        '--local-packages=yalc',
        '--only=docs',
      ],
      harness.value,
    );

    expect(result.exitCode).toBe(0);
    expect(harness.invocations).toEqual([
      {
        command: 'yalc',
        args: ['dir'],
        cwd: root,
        capture: true,
      },
      {
        command: 'pnpm',
        args: [
          'exec',
          'nx',
          'generate',
          '@megamono/plugin:workspace-init',
          '--only=docs',
          '--localPackages=yalc',
        ],
        cwd: root,
        capture: false,
      },
      {
        command: process.execPath,
        args: [
          expect.stringMatching(/node_modules\/nx\/bin\/cli\.js$/),
          'show',
          'projects',
          '--json',
        ],
        cwd: root,
        capture: true,
      },
      {
        command: process.execPath,
        args: [
          expect.stringMatching(/node_modules\/nx\/bin\/cli\.js$/),
          'show',
          'project',
          'api',
          '--json',
        ],
        cwd: root,
        capture: true,
      },
      {
        command: process.execPath,
        args: [
          expect.stringMatching(/node_modules\/nx\/bin\/cli\.js$/),
          'show',
          'project',
          'web',
          '--json',
        ],
        cwd: root,
        capture: true,
      },
      {
        command: 'yalc',
        args: ['add', '@playstack/cli', '--dev', '--no-pure'],
        cwd: root,
        capture: false,
      },
      {
        command: 'pnpm',
        args: ['install', '--no-frozen-lockfile'],
        cwd: root,
        capture: false,
      },
      {
        command: 'pnpm',
        args: [
          'exec',
          'playstack',
          'add',
          'auth',
          '--yes',
          '--web=apps/web',
          '--api=apps/api',
          '--local-packages=yalc',
        ],
        cwd: root,
        capture: false,
      },
      {
        command: 'pnpm',
        args: ['install', '--no-frozen-lockfile'],
        cwd: root,
        capture: false,
      },
      {
        command: 'pnpm',
        args: ['exec', 'playstack', 'init'],
        cwd: root,
        capture: false,
      },
    ]);
  });

  it('keeps a combined Playstack survey write-free when its CLI is absent', async () => {
    const root = await workspace('pnpm');
    const harness = io(root);

    const result = await runMegamonoCli(
      ['init', '--survey', '--playstack'],
      harness.value,
    );

    expect(result.exitCode).toBe(0);
    expect(harness.invocations).toHaveLength(1);
    expect(harness.invocations[0]?.args).toContain('--survey');
    expect(harness.stdout.join('\n')).toContain('Playstack survey deferred');
  });

  it('keeps combined Playstack dry runs package- and file-mutation free', async () => {
    const root = await workspace('pnpm', [
      'nx',
      '@megamono/plugin',
      '@playstack/cli',
    ]);
    const projects = {
      site: {
        root: 'apps/site',
        projectType: 'application',
        tags: ['platform:web', 'type:app'],
      },
    } as const;
    const harness = io(
      root,
      (invocation) =>
        surfaceGraphResult(invocation, projects) ?? { exitCode: 0 },
    );

    const result = await runMegamonoCli(
      ['init', '--dry-run', '--playstack-packages=content', '--only=agents'],
      harness.value,
    );

    expect(result.exitCode).toBe(0);
    expect(harness.stdout.join('\n')).toContain(
      'Playstack dry run: no packages will be installed',
    );
    expect(
      harness.invocations.some(
        ({ command, args }) =>
          command === 'yalc' ||
          (command === 'pnpm' && ['add', 'install'].includes(args[0] ?? '')),
      ),
    ).toBe(false);
    expect(
      harness.invocations.find(
        ({ args }) =>
          args.some((arg) => arg.includes('playstack')) && args.includes('add'),
      )?.args,
    ).toEqual(
      expect.arrayContaining([
        'content',
        '--yes',
        '--dry-run',
        '--web=apps/site',
      ]),
    );
    expect(harness.invocations.at(-1)?.args).toEqual([
      expect.stringMatching(/node_modules\/@playstack\/cli\/bin\/cli\.js$/),
      'init',
      '--survey',
    ]);
  });

  it('applies Playstack compatibility without narrowing core init', async () => {
    const root = await workspace('pnpm');
    const manifestPath = join(root, 'package.json');
    const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
    await json(manifestPath, {
      ...manifest,
      engines: { node: '>=18.18 <25' },
    });
    const core = io(root);
    expect(
      (await runMegamonoCli(['init', '--survey'], core.value)).exitCode,
    ).toBe(0);

    const playstack = io(root);
    expect(
      (
        await runMegamonoCli(
          ['init', '--survey', '--playstack'],
          playstack.value,
        )
      ).exitCode,
    ).toBe(3);
    expect(playstack.invocations).toEqual([]);
    expect(playstack.stderr.at(-1)).toContain(
      'Playstack packages need Node >=22',
    );
  });

  it('checks the ESLint peer only for an explicit Playstack lint package', async () => {
    const root = await workspace('npm');
    const manifestPath = join(root, 'package.json');
    const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
    await json(manifestPath, {
      ...manifest,
      engines: { node: '>=22 <25' },
      devDependencies: { ...manifest.devDependencies, eslint: '^8.57.0' },
    });
    const harness = io(root);
    expect(
      (
        await runMegamonoCli(
          ['init', '--playstack-packages=@playstack/lint'],
          harness.value,
        )
      ).exitCode,
    ).toBe(3);
    expect(harness.invocations).toEqual([]);
    expect(harness.stderr.at(-1)).toContain(
      'Playstack lint requires ESLint ^9.0.0',
    );
  });

  it.each(['^9.39.0', '^10.0.0', '>=9 <11', '^11.0.0', '>=9', 'latest'])(
    'uses the plugin ESLint range for CLI preflight: %s',
    async (eslint) => {
      const root = await workspace('npm');
      await json(
        join(root, 'node_modules/@megamono/plugin/compatibility.json'),
        { playstackIntegration: { eslint: '>=9 <11' } },
      );
      const manifest = JSON.parse(
        await readFile(join(root, 'package.json'), 'utf8'),
      );
      await json(join(root, 'package.json'), {
        ...manifest,
        engines: { node: '>=24 <25' },
        devDependencies: { ...manifest.devDependencies, eslint },
      });
      const harness = io(root);
      await runMegamonoCli(
        ['init', '--playstack-packages=@playstack/lint'],
        harness.value,
      );
      const supported = ['^9.39.0', '^10.0.0', '>=9 <11'].includes(eslint);
      expect(
        harness.stderr.some((message) =>
          message.includes('Playstack lint requires ESLint'),
        ),
      ).toBe(!supported);
      if (!supported) expect(harness.invocations).toEqual([]);
    },
  );

  it('prompts for capabilities when playstack-packages has no value', async () => {
    const root = await workspace('npm');
    const projects = {
      storefront: {
        root: 'apps/storefront',
        projectType: 'application',
        tags: ['platform:web', 'type:app'],
      },
      gateway: {
        root: 'apps/gateway',
        projectType: 'application',
        tags: ['platform:node', 'type:app'],
      },
    } as const;
    const harness = io(
      root,
      (invocation) =>
        surfaceGraphResult(invocation, projects) ?? { exitCode: 0 },
      ['auth', 'billing'],
    );

    const result = await runMegamonoCli(
      ['init', '--playstack-packages'],
      harness.value,
    );

    expect(result.exitCode).toBe(0);
    expect(harness.invocations).toEqual([
      {
        command: 'npm',
        args: [
          'exec',
          'nx',
          '--',
          'generate',
          '@megamono/plugin:workspace-init',
        ],
        cwd: root,
        capture: false,
      },
      {
        command: process.execPath,
        args: [
          expect.stringMatching(/node_modules\/nx\/bin\/cli\.js$/),
          'show',
          'projects',
          '--json',
        ],
        cwd: root,
        capture: true,
      },
      {
        command: process.execPath,
        args: [
          expect.stringMatching(/node_modules\/nx\/bin\/cli\.js$/),
          'show',
          'project',
          'gateway',
          '--json',
        ],
        cwd: root,
        capture: true,
      },
      {
        command: process.execPath,
        args: [
          expect.stringMatching(/node_modules\/nx\/bin\/cli\.js$/),
          'show',
          'project',
          'storefront',
          '--json',
        ],
        cwd: root,
        capture: true,
      },
      {
        command: 'npm',
        args: ['install', '--save-dev', '@playstack/cli'],
        cwd: root,
        capture: false,
      },
      {
        command: 'npm',
        args: [
          'exec',
          'playstack',
          '--',
          'add',
          'auth',
          '--yes',
          '--web=apps/storefront',
          '--api=apps/gateway',
        ],
        cwd: root,
        capture: false,
      },
      {
        command: 'npm',
        args: [
          'exec',
          'playstack',
          '--',
          'add',
          'billing',
          '--yes',
          '--web=apps/storefront',
          '--api=apps/gateway',
        ],
        cwd: root,
        capture: false,
      },
      {
        command: 'npm',
        args: ['exec', 'playstack', '--', 'init'],
        cwd: root,
        capture: false,
      },
    ]);
  });

  it.each(['apps/shop', 'apps/web'])(
    'requires an explicit Playstack path for ambiguous automated surfaces including %s',
    async (marketingRoot) => {
      const root = await workspace('pnpm');
      const projects = {
        shop: {
          root: marketingRoot,
          projectType: 'application',
          tags: ['platform:web', 'type:app'],
        },
        admin: {
          root: 'apps/admin',
          projectType: 'application',
          tags: ['platform:web', 'type:app'],
        },
      } as const;
      const ambiguous = io(
        root,
        (invocation) =>
          surfaceGraphResult(invocation, projects) ?? { exitCode: 0 },
      );

      expect(
        (
          await runMegamonoCli(
            [
              'init',
              '--playstack-packages=content',
              '--interactive=false',
              '--yes',
            ],
            ambiguous.value,
          )
        ).exitCode,
      ).toBe(4);
      expect(ambiguous.stderr.at(-1)).toContain(
        'Pass --playstack-web=<path> in automation',
      );
      expect(
        ambiguous.invocations.some(({ args }) => args.includes('playstack')),
      ).toBe(false);

      const explicit = io(
        root,
        (invocation) =>
          surfaceGraphResult(invocation, projects) ?? { exitCode: 0 },
      );
      expect(
        (
          await runMegamonoCli(
            [
              'init',
              '--playstack-packages=content',
              `--playstack-web=${marketingRoot}`,
              '--playstack-api=false',
              '--interactive=false',
              '--yes',
            ],
            explicit.value,
          )
        ).exitCode,
      ).toBe(0);
      const delegated = explicit.invocations.find(({ args }) =>
        args.includes('playstack'),
      );
      expect(delegated?.args).toContain(`--web=${marketingRoot}`);
      expect(delegated?.args).not.toContain('--api=false');
      expect(explicit.invocations[0]?.args).not.toContain(
        `--playstack-web=${marketingRoot}`,
      );
    },
  );

  it.each(['apps/shop', 'apps/web'])(
    'asks which tagged application should receive an ambiguous surface including %s',
    async (marketingRoot) => {
      const root = await workspace('npm');
      const projects = {
        shop: {
          root: marketingRoot,
          projectType: 'application',
          tags: ['platform:web', 'type:app'],
        },
        admin: {
          root: 'apps/admin',
          projectType: 'application',
          tags: ['platform:web', 'type:app'],
        },
      } as const;
      const harness = io(
        root,
        (invocation) =>
          surfaceGraphResult(invocation, projects) ?? { exitCode: 0 },
      );
      const selections: string[] = [];

      expect(
        (
          await runMegamonoCli(['init', '--playstack-packages=content'], {
            ...harness.value,
            selectPlaystackSurface: async (kind, choices) => {
              selections.push(
                `${kind}:${choices.map(({ root }) => root).join(',')}`,
              );
              return 'apps/admin';
            },
          })
        ).exitCode,
      ).toBe(0);
      expect(selections).toEqual([`web:apps/admin,${marketingRoot}`]);
      expect(
        harness.invocations.find(({ args }) => args.includes('playstack'))
          ?.args,
      ).toContain('--web=apps/admin');
    },
  );

  it.each(['automation', 'explicit', 'interactive', 'disabled'])(
    'routes an untagged Timespans-style dashboard safely: %s',
    async (mode) => {
      const root = await workspace('npm');
      await mkdir(join(root, 'apps/app'), { recursive: true });
      const config =
        'throw new Error("Do not evaluate Next config during discovery");';
      await writeFile(join(root, 'apps/app/next.config.ts'), config);
      const projects = {
        marketing: { root: 'apps/web', projectType: 'application' },
        dashboard: { root: 'apps/app', projectType: 'application' },
        ui: {
          root: 'apps/shared-ui',
          projectType: 'library',
          tags: ['platform:web'],
          targets: { build: { executor: '@nx/next:build' } },
        },
        native: {
          root: 'apps/mobile',
          projectType: 'application',
          tags: ['platform:mobile'],
          targets: { web: { executor: '@nx/next:build' } },
        },
        tooling: {
          root: '.',
          targets: { build: { executor: '@nx/next:build' } },
        },
        tests: {
          root: 'apps/app-e2e',
          projectType: 'application',
          tags: ['type:e2e'],
          targets: { fixture: { executor: '@nx/next:build' } },
        },
      };
      const harness = io(
        root,
        (invocation) =>
          surfaceGraphResult(invocation, projects) ?? { exitCode: 0 },
      );
      const select = vi.fn(
        async (
          _kind: PlaystackSurfaceKind,
          choices: readonly PlaystackSurfaceChoice[],
        ) => {
          expect(choices.map(({ root }: { root: string }) => root)).toEqual([
            'apps/app',
            'apps/web',
          ]);
          expect(choices[0].message).toContain('next.config.ts');
          return 'apps/app';
        },
      );
      const result = await runMegamonoCli(
        [
          'init',
          '--playstack-packages=content',
          '--yes',
          ...(mode === 'interactive' ? [] : ['--interactive=false']),
          ...(mode === 'explicit' ? ['--playstack-web=apps/app'] : []),
          ...(mode === 'disabled' ? ['--playstack-web=false'] : []),
        ],
        { ...harness.value, selectPlaystackSurface: select },
      );
      expect(result.exitCode).toBe(mode === 'automation' ? 4 : 0);
      const delegated = harness.invocations.find(({ args }) =>
        args.includes('playstack'),
      );
      if (mode === 'automation') {
        expect(delegated).toBeUndefined();
        expect(harness.stderr.join('\n')).toContain('apps/app, apps/web');
      } else if (mode === 'disabled')
        expect(delegated?.args.some((arg) => arg.startsWith('--web='))).toBe(
          false,
        );
      else expect(delegated?.args).toContain('--web=apps/app');
      expect(select).toHaveBeenCalledTimes(mode === 'interactive' ? 1 : 0);
      expect(
        await readFile(join(root, 'apps/app/next.config.ts'), 'utf8'),
      ).toBe(config);
    },
  );

  it('selects a sole framework-backed application outside conventional roots', async () => {
    const root = await workspace('npm');
    const projects = {
      dashboard: {
        root: 'products/dashboard',
        projectType: 'application',
        targets: { build: { executor: '@nx/next:build' } },
      },
    };
    const harness = io(
      root,
      (invocation) =>
        surfaceGraphResult(invocation, projects) ?? { exitCode: 0 },
    );
    expect(
      (
        await runMegamonoCli(
          ['init', '--playstack-packages=content', '--interactive=false'],
          harness.value,
        )
      ).exitCode,
    ).toBe(0);
    expect(
      harness.invocations.find(({ args }) => args.includes('playstack'))?.args,
    ).toContain('--web=products/dashboard');
  });

  it('refuses a valueless package selector without an interactive prompt', async () => {
    const root = await workspace('pnpm');
    const harness = io(root);

    const result = await runMegamonoCli(
      ['init', '--playstack-packages'],
      harness.value,
    );

    expect(result.exitCode).toBe(2);
    expect(harness.invocations).toEqual([]);
    expect(harness.stderr.join('\n')).toContain('non-interactive');
  });

  it('honors explicit non-interactive mode even when a prompt is available', async () => {
    const root = await workspace('pnpm');
    const harness = io(root, undefined, ['auth']);

    const result = await runMegamonoCli(
      ['init', '--playstack-packages', '--interactive=false'],
      harness.value,
    );

    expect(result.exitCode).toBe(2);
    expect(harness.invocations).toEqual([]);
  });

  it('explains how to install a missing local plugin without mutating', async () => {
    const root = await workspace('pnpm', ['nx']);
    const harness = io(root);

    const result = await runMegamonoCli(['init'], harness.value);

    expect(result.exitCode).toBe(3);
    expect(harness.invocations).toEqual([]);
    expect(harness.stderr.join('\n')).toContain(
      'pnpm add --save-dev @megamono/plugin',
    );

    await writeFile(join(root, 'pnpm-workspace.yaml'), 'packages: []\n');
    await runMegamonoCli(['init'], harness.value);
    expect(harness.stderr.at(-1)).toContain(
      'pnpm add -w --save-dev @megamono/plugin',
    );
  });

  it("names the plugin's peers for Yarn, which doesn't add them", async () => {
    const root = await workspace('yarn', ['nx']);
    const peers = `@nx/devkit@0.0.1 "typescript@>=5.2 <7"`;
    const said = async () => {
      const harness = io(root);
      const { exitCode } = await runMegamonoCli(['init'], harness.value);
      return {
        exitCode,
        ran: harness.invocations.length,
        error: harness.stderr.at(-1),
      };
    };
    const present = (name: string, version: string) =>
      json(join(root, 'node_modules', name, 'package.json'), { name, version });
    expect(await said()).toEqual({
      exitCode: 3,
      ran: 0,
      error: expect.stringContaining(
        `yarn add --dev @megamono/plugin ${peers}. Commit`,
      ),
    });
    await present('@megamono/plugin', '0.0.1');
    expect(await said()).toEqual({
      exitCode: 3,
      ran: 0,
      error: expect.stringMatching(
        /needs @nx\/devkit and typescript too.*Run: yarn add --dev @nx\/devkit@0\.0\.1 "typescript@/,
      ),
    });
    await present('typescript', '6.0.3');
    expect((await said()).error).toContain(
      'yarn add --dev @nx/devkit@0.0.1. Commit',
    );
    await present('@nx/devkit', '0.0.1');
    expect(await said()).toMatchObject({ exitCode: 0, ran: 1 });
  });

  it('says what to add when nx init left no package.json', async () => {
    const root = await mkdtemp(join(tmpdir(), 'megamono-cli-'));
    fixtures.push(root);
    const said = async () => {
      const harness = io(root);
      const { exitCode } = await runMegamonoCli(['init'], harness.value);
      expect(exitCode).toBe(3);
      return harness.stderr.at(-1);
    };
    expect(await said()).toContain('No Nx workspace found');
    await json(join(root, 'nx.json'), { installation: { version: '24.2.1' } });
    expect(await said()).toContain('Run npm init -y, then npm install');
  });

  it('retains explicit package names as a direct-install escape hatch', async () => {
    const root = await workspace('npm');
    const harness = io(root);

    const result = await runMegamonoCli(
      ['init', '--playstack-packages=@playstack/cache'],
      harness.value,
    );

    expect(result.exitCode).toBe(0);
    expect(
      harness.invocations.map(({ command, args }) => [command, args]),
    ).toEqual([
      [
        'npm',
        ['exec', 'nx', '--', 'generate', '@megamono/plugin:workspace-init'],
      ],
      ['npm', ['install', '--save-dev', '@playstack/cli']],
      ['npm', ['install', '@playstack/cache']],
      ['npm', ['exec', 'playstack', '--', 'init']],
    ]);
  });

  it('links the complete direct-package Playstack closure from yalc', async () => {
    const root = await workspace('pnpm');
    const store = await mkdtemp(join(tmpdir(), 'megamono-cli-yalc-closure-'));
    fixtures.push(store);
    const manifests = {
      '@playstack/cli': { name: '@playstack/cli', version: '0.1.0' },
      '@playstack/accounts': {
        name: '@playstack/accounts',
        version: '0.1.0',
        dependencies: {
          '@playstack/auth': '0.1.0',
          '@playstack/core': '0.1.0',
          zod: '^4.0.0',
        },
      },
      '@playstack/auth': {
        name: '@playstack/auth',
        version: '0.1.0',
        dependencies: { '@playstack/core': '0.1.0' },
        peerDependencies: { argon2: '^0.45.0' },
        peerDependenciesMeta: { argon2: { optional: true } },
      },
      '@playstack/core': { name: '@playstack/core', version: '0.1.0' },
    } as const;
    for (const [packageName, manifest] of Object.entries(manifests)) {
      await json(
        join(
          store,
          'packages',
          ...packageName.split('/'),
          manifest.version,
          'package.json',
        ),
        manifest,
      );
      if (packageName !== '@playstack/cli') {
        await json(
          join(root, '.yalc', ...packageName.split('/'), 'package.json'),
          manifest,
        );
      }
    }
    const harness = io(root, (invocation) =>
      invocation.command === 'yalc' && invocation.args[0] === 'dir'
        ? { exitCode: 0, stdout: store }
        : { exitCode: 0 },
    );

    expect(
      (
        await runMegamonoCli(
          [
            'init',
            '--playstack-packages=@playstack/accounts',
            '--local-packages=yalc',
          ],
          harness.value,
        )
      ).exitCode,
    ).toBe(0);
    expect(
      harness.invocations.map(({ command, args }) => [command, args]),
    ).toEqual([
      ['yalc', ['dir']],
      [
        'pnpm',
        [
          'exec',
          'nx',
          'generate',
          '@megamono/plugin:workspace-init',
          '--localPackages=yalc',
        ],
      ],
      ['yalc', ['add', '@playstack/cli', '--dev', '--no-pure']],
      ['pnpm', ['add', 'zod@^4.0.0']],
      [
        'yalc',
        [
          'add',
          '@playstack/accounts@0.1.0',
          '@playstack/auth@0.1.0',
          '@playstack/core@0.1.0',
          '--no-pure',
        ],
      ],
      ['pnpm', ['install', '--no-frozen-lockfile']],
      ['pnpm', ['exec', 'playstack', 'init']],
    ]);
    const accounts = JSON.parse(
      await readFile(
        join(root, '.yalc', '@playstack', 'accounts', 'package.json'),
        'utf8',
      ),
    );
    expect(accounts.dependencies).toEqual({
      '@playstack/auth': 'file:../auth',
      '@playstack/core': 'file:../core',
      zod: '^4.0.0',
    });
  });

  it('preflights transitive direct-package yalc artifacts before init', async () => {
    const root = await workspace('npm');
    const store = await mkdtemp(join(tmpdir(), 'megamono-cli-yalc-missing-'));
    fixtures.push(store);
    for (const manifest of [
      { name: '@playstack/cli', version: '0.1.0' },
      {
        name: '@playstack/accounts',
        version: '0.1.0',
        dependencies: { '@playstack/auth': '0.1.0' },
      },
    ]) {
      await json(
        join(
          store,
          'packages',
          ...manifest.name.split('/'),
          manifest.version,
          'package.json',
        ),
        manifest,
      );
    }
    const harness = io(root, (invocation) =>
      invocation.command === 'yalc' && invocation.args[0] === 'dir'
        ? { exitCode: 0, stdout: store }
        : { exitCode: 0 },
    );

    expect(
      (
        await runMegamonoCli(
          [
            'init',
            '--playstack-packages=@playstack/accounts',
            '--local-packages=yalc',
          ],
          harness.value,
        )
      ).exitCode,
    ).toBe(3);
    expect(harness.invocations).toHaveLength(1);
    expect(harness.stderr.at(-1)).toContain(
      'no @playstack/auth version compatible with 0.1.0',
    );
  });

  it('rejects invalid Playstack package names as CLI usage errors', async () => {
    const root = await workspace('pnpm');
    const harness = io(root);

    const result = await runMegamonoCli(
      ['init', '--playstack-packages=@other/left-pad'],
      harness.value,
    );

    expect(result.exitCode).toBe(2);
    expect(harness.invocations).toEqual([]);
  });

  it('prints help and version without requiring a workspace', async () => {
    const root = await mkdtemp(join(tmpdir(), 'megamono-cli-empty-'));
    fixtures.push(root);
    const harness = io(root);

    expect((await runMegamonoCli(['--version'], harness.value)).exitCode).toBe(
      0,
    );
    expect(
      (await runMegamonoCli(['--version', '--json'], harness.value)).exitCode,
    ).toBe(0);
    expect(JSON.parse(harness.stdout.at(-1) ?? '{}')).toMatchObject({
      package: '@megamono/cli',
      version: '0.0.1-test',
      revision: 'development',
      buildId: 'development',
    });
    expect((await runMegamonoCli([], harness.value)).exitCode).toBe(0);
    expect(harness.stdout[0]).toBe('0.0.1-test');
    expect(harness.stdout.at(-1)).toContain('Usage: megamono');
  });
});

describe('the exit codes in the help', () => {
  interface Run {
    readonly args: string;
    /** Where it runs. An Nx workspace that's ready, unless this says so. */
    readonly in?:
      | 'nowhere'
      | 'no-plugin'
      | 'drifted'
      | 'aligned'
      /** With a worktree for the branch `done`. */
      | 'repository'
      /** The same, but that worktree can't be deleted. */
      | 'stuck';
    /** What Nx, a generator or Playstack exits with. */
    readonly returns?: number;
    readonly uncommitted?: boolean;
    readonly springbar?: 0 | 3 | 4;
    readonly profile?: HostedProfile | null;
    readonly serviceDown?: boolean;
    readonly confirm?: boolean;
  }

  const one: HostedProfile = {
    user: { id: 'user-1', email: 'developer@megamono.test' },
    account: { id: 'personal-1', role: 'owner' },
    accounts: [
      { id: 'personal-1', name: 'Personal', slug: 'personal', role: 'owner' },
    ],
  };
  const two: HostedProfile = {
    ...one,
    accounts: [
      ...one.accounts,
      { id: 'commune-1', name: 'Commune', slug: 'commune', role: 'member' },
    ],
  };

  async function folder(kind: Run['in']): Promise<string> {
    if (kind === 'nowhere') {
      const root = await mkdtemp(join(tmpdir(), 'megamono-cli-empty-'));
      fixtures.push(root);
      return root;
    }
    const root = await workspace(
      'npm',
      kind === 'no-plugin' ? ['nx'] : undefined,
    );
    await json(
      join(root, 'node_modules/@megamono/plugin/availability.json'),
      kind === 'no-plugin'
        ? {}
        : {
            version: 1,
            generators: {
              app: { status: 'available' },
              tidy: { status: 'available' },
            },
          },
    );
    await json(join(root, '.megamono/project.json'), {
      name: 'megamono',
      targets: { health: {} },
    });
    if (kind === 'no-plugin')
      await rm(join(root, 'node_modules/@megamono'), { recursive: true });
    if (kind === 'repository' || kind === 'stuck') {
      await writeFile(join(root, '.gitignore'), 'node_modules\nworktrees\n');
      await json(join(root, 'megamono.json'), {
        version: 1,
        worktrees: { directory: 'worktrees' },
      });
      for (const args of [
        ['init', '-q', '-b', 'main'],
        ['add', '-A'],
        ['commit', '-q', '-m', 'Start'],
        ['worktree', 'add', '-q', '-b', 'done', 'worktrees/done'],
      ])
        execFileSync(
          'git',
          [
            ...['-c', 'user.name=Fixture', '-c', 'user.email=f@example.com'],
            ...['-c', 'commit.gpgsign=false', '-C', root],
            ...args,
          ],
          { env: { ...gitEnvironment(), GIT_CONFIG_GLOBAL: '/dev/null' } },
        );
      if (kind === 'stuck') await chmod(join(root, 'worktrees'), 0o500);
    }
    if (kind === 'drifted' || kind === 'aligned') {
      await json(join(root, 'vendor/plugin/package.json'), {
        name: '@megamono/plugin',
        version: '0.0.1',
      });
      if (kind === 'drifted')
        await writeFile(join(root, 'vendor/plugin/receipt.txt'), 'selected');
      await json(join(root, '.megamono/qualification-artifacts.json'), {
        version: 1,
        artifacts: [{ package: '@megamono/plugin', from: 'vendor/plugin' }],
      });
    }
    return root;
  }

  async function exitCodeOf(run: Run): Promise<number> {
    const root = await folder(run.in);
    const [entry] =
      /^(?:doctor|diagnostics|explain|cache)/
        .exec(run.args)
        ?.map((command) => (command === 'diagnostics' ? 'doctor' : command)) ??
      [];
    if (entry && !['nowhere', 'no-plugin'].includes(run.in ?? '')) {
      await mkdir(join(root, 'node_modules/@megamono/plugin/dist'), {
        recursive: true,
      });
      await writeFile(
        join(root, `node_modules/@megamono/plugin/dist/${entry}.js`),
        '',
      );
    }
    const harness = io(
      root,
      (invocation) =>
        surfaceGraphResult(invocation, {
          admin: { root: 'apps/admin', tags: ['platform:node'] },
          billing: { root: 'apps/billing', tags: ['platform:node'] },
        }) ?? { exitCode: run.returns ?? 0 },
      undefined,
      undefined,
      run.confirm,
      undefined,
      {
        available: true,
        clean: !run.uncommitted,
        branch: 'feat/change',
        defaultBranch: 'main',
      },
    );
    const call = async <T>(value: T) => {
      if (run.serviceDown) throw new Error('The service is down.');
      return value;
    };
    const profile = run.profile === undefined ? one : run.profile;
    const { exitCode } = await runMegamonoCli(run.args.split(' '), {
      ...harness.value,
      hostedAuth: {
        login: () => call(profile as HostedProfile),
        profile: () => call(profile),
        logout: () => call(undefined),
        switchAccount: () => call(profile as HostedProfile),
        submitFeedback: () => call({}),
      },
      configureSpringbar: async () => ({
        exitCode: run.springbar ?? 0,
        configured: false,
        message: 'Springbar',
      }),
    });
    if (run.in === 'stuck') await chmod(join(root, 'worktrees'), 0o700);
    return exitCode;
  }

  /** What makes each command exit with each code, and nothing that can't. */
  const RUNS: Readonly<
    Partial<Record<keyof typeof COMMANDS, Readonly<Record<number, Run[]>>>>
  > = {
    init: {
      0: [{ args: 'init --only=docs --yes' }, { args: 'init --survey' }],
      1: [
        { args: 'init --only=docs --yes', returns: 1 },
        { args: 'init --survey', returns: 1 },
      ],
      2: [
        { args: 'init --local-packages=nope' },
        { args: 'init --springbar=nope' },
        { args: 'init --playstack-packages=@other/left-pad' },
      ],
      3: [
        { args: 'init --survey', in: 'nowhere' },
        { args: 'init', in: 'no-plugin' },
        { args: 'init --springbar', springbar: 3 },
      ],
      4: [
        { args: 'init --springbar', springbar: 4 },
        {
          args: 'init --playstack-packages=auth --playstack-web=false --dry-run',
        },
      ],
    },
    adopt: {
      0: [{ args: 'adopt' }, { args: 'adopt --write --yes' }],
      1: [
        { args: 'adopt', returns: 1 },
        { args: 'adopt --write --yes', returns: 1 },
      ],
      2: [
        { args: 'adopt --local-packages=nope' },
        { args: 'adopt --artifact-manifest=' },
      ],
      3: [
        { args: 'adopt', in: 'nowhere' },
        { args: 'adopt --write --yes', in: 'drifted' },
      ],
      4: [{ args: 'adopt --springbar', springbar: 4 }],
    },
    'add app': {
      0: [
        { args: 'add app api --dry-run' },
        { args: 'add app web', confirm: false },
      ],
      1: [{ args: 'add app api --dry-run', returns: 1 }],
      2: [
        { args: 'add app nope' },
        { args: 'add app web --styling=nope --dry-run' },
      ],
      3: [
        { args: 'add app api --yes', uncommitted: true },
        // Its first command installs the Nx plugin that a web app needs.
        { args: 'add app web --yes', returns: 1 },
      ],
      4: [{ args: 'add app --interactive=false' }, { args: 'add app api' }],
    },
    'add library': {
      0: [{ args: 'add library client --yes' }],
      1: [{ args: 'add library client --yes', returns: 1 }],
      2: [
        { args: 'add library --yes' },
        { args: 'add library client --local-packages=nope' },
      ],
      3: [
        { args: 'add library client --yes', uncommitted: true },
        { args: 'add library client', in: 'no-plugin' },
      ],
    },
    'add feature': {
      0: [{ args: 'add feature billing --app=web' }],
      1: [{ args: 'add feature billing --app=web', returns: 1 }],
      2: [
        { args: 'add feature --app=web' },
        { args: 'add feature billing --local-packages=nope' },
      ],
      3: [{ args: 'add feature billing --app=web', uncommitted: true }],
    },
    'add database': {
      0: [{ args: 'add database main --adapter=prisma' }],
      1: [{ args: 'add database main --adapter=prisma', returns: 1 }],
      2: [
        { args: 'add database No_Slug --adapter=prisma' },
        { args: 'add database main --adapter=nope' },
      ],
      3: [{ args: 'add database main --adapter=prisma', uncommitted: true }],
      4: [
        { args: 'add database --adapter=prisma' },
        { args: 'add database main --interactive=false' },
      ],
    },
    'add integration': {
      0: [{ args: 'add integration --packages=@playstack/mail --yes' }],
      1: [
        {
          args: 'add integration --packages=@playstack/mail --yes',
          returns: 1,
        },
      ],
      2: [{ args: 'add integration --artifact-manifest=' }],
      3: [
        { args: 'add integration --yes', uncommitted: true },
        { args: 'add integration --yes', in: 'drifted' },
      ],
    },
    'add springbar': {
      0: [{ args: 'add springbar' }, { args: 'add springbar --yes' }],
      2: [{ args: 'add springbar --nope' }],
      3: [
        { args: 'add springbar', springbar: 3 },
        { args: 'add springbar --yes', uncommitted: true },
      ],
      4: [{ args: 'add springbar', springbar: 4 }],
    },
    'add <module>': {
      0: [{ args: 'add docs' }],
      1: [{ args: 'add docs', returns: 1 }],
      2: [{ args: 'add docs --local-packages=nope' }],
      3: [{ args: 'add docs', in: 'no-plugin' }],
    },
    'auth login': {
      0: [{ args: 'auth login' }],
      1: [{ args: 'auth login', serviceDown: true }],
      2: [
        { args: 'auth login --nope' },
        { args: 'auth login me' },
        { args: 'auth login --service-url=nope' },
        { args: 'auth login --service-url=http://megamono.test' },
      ],
      4: [{ args: 'auth login --account=nope' }],
    },
    'auth status': {
      0: [{ args: 'auth status' }, { args: 'auth status', profile: null }],
      1: [{ args: 'auth status', serviceDown: true }],
      2: [{ args: 'auth status --nope' }],
    },
    'auth logout': {
      0: [{ args: 'auth logout' }],
      1: [{ args: 'auth logout', serviceDown: true }],
      2: [{ args: 'auth logout --nope' }],
    },
    'account list': {
      0: [{ args: 'account list' }],
      1: [{ args: 'account list', serviceDown: true }],
      2: [{ args: 'account list --nope' }, { args: 'account list me' }],
      3: [{ args: 'account list', profile: null }],
    },
    'account use': {
      0: [{ args: 'account use personal' }],
      1: [{ args: 'account use personal', serviceDown: true }],
      2: [{ args: 'account use --nope' }, { args: 'account use a b' }],
      3: [{ args: 'account use personal', profile: null }],
      4: [{ args: 'account use nope' }, { args: 'account use', profile: two }],
    },
    health: {
      0: [{ args: 'health' }],
      1: [{ args: 'health', returns: 1 }],
      2: [
        { args: 'health web' },
        { args: 'health --profile=' },
        { args: 'health --profile=', returns: 1 },
      ],
      3: [{ args: 'health', in: 'no-plugin' }],
    },
    tidy: {
      1: [{ args: 'tidy', returns: 1 }],
      2: [{ args: 'tidy --nope' }],
      3: [{ args: 'tidy', in: 'no-plugin' }],
    },
    explain: {
      0: [{ args: 'explain' }, { args: 'explain web --json' }],
      1: [{ args: 'explain', returns: 1 }],
      2: [{ args: 'explain --nope' }, { args: 'explain a', returns: 2 }],
      3: [
        { args: 'explain', in: 'nowhere' },
        { args: 'explain', in: 'no-plugin' },
      ],
    },
    doctor: {
      0: [{ args: 'doctor' }],
      1: [{ args: 'doctor', returns: 1 }],
      2: [{ args: 'doctor --nope' }],
      3: [{ args: 'doctor', in: 'nowhere' }],
    },
    'worktree add': {
      0: [{ args: 'worktree add feat/one', in: 'repository' }],
      1: [{ args: 'worktree add feat/one', in: 'repository', returns: 1 }],
      2: [
        { args: 'worktree add', in: 'repository' },
        { args: 'worktree add feat/one --from', in: 'repository' },
      ],
      3: [
        { args: 'worktree add main', in: 'repository' },
        { args: 'worktree add feat/one', in: 'nowhere' },
      ],
    },
    'worktree setup': {
      0: [{ args: 'worktree setup', in: 'repository' }],
      1: [{ args: 'worktree setup', in: 'repository', returns: 1 }],
      2: [{ args: 'worktree setup . extra', in: 'repository' }],
      3: [
        { args: 'worktree setup', in: 'nowhere' },
        { args: 'worktree setup no-such-folder', in: 'repository' },
      ],
    },
    'worktree list': {
      0: [{ args: 'worktree list', in: 'repository' }],
      2: [{ args: 'worktree list --yes', in: 'repository' }],
      3: [{ args: 'worktree list', in: 'nowhere' }],
    },
    'worktree remove': {
      0: [
        { args: 'worktree remove done', in: 'repository' },
        { args: 'worktree remove done --yes', in: 'repository' },
      ],
      1: [{ args: 'worktree remove done --yes', in: 'stuck' }],
      2: [{ args: 'worktree remove', in: 'repository' }],
      3: [
        { args: 'worktree remove main --yes', in: 'repository' },
        { args: 'worktree remove no-such-branch', in: 'repository' },
      ],
    },
    'worktree prune': {
      0: [
        { args: 'worktree prune --merged', in: 'repository' },
        { args: 'worktree prune --older-than=0 --yes', in: 'repository' },
      ],
      1: [{ args: 'worktree prune --older-than=0 --yes', in: 'stuck' }],
      2: [
        { args: 'worktree prune', in: 'repository' },
        { args: 'worktree prune --older-than=soon', in: 'repository' },
      ],
      3: [{ args: 'worktree prune --merged', in: 'nowhere' }],
    },
    'cache status': {
      0: [{ args: 'cache status' }],
      1: [{ args: 'cache status', returns: 1 }],
      2: [{ args: 'cache status --nope' }, { args: 'cache status --yes' }],
      3: [
        { args: 'cache status', in: 'nowhere' },
        { args: 'cache status', in: 'no-plugin' },
      ],
    },
    'cache verify': {
      0: [{ args: 'cache verify' }],
      1: [{ args: 'cache verify', returns: 1 }],
      2: [{ args: 'cache verify --nope' }],
      3: [{ args: 'cache verify', in: 'no-plugin' }],
    },
    'cache prune': {
      0: [
        { args: 'cache prune' },
        { args: 'cache prune --orphans --fallbacks --yes' },
      ],
      1: [{ args: 'cache prune --yes', returns: 1 }],
      2: [{ args: 'cache prune --nope' }, { args: 'cache prune --yes=1' }],
      3: [{ args: 'cache prune', in: 'no-plugin' }],
    },
    'verify runtime': {
      0: [{ args: 'verify runtime api' }],
      1: [{ args: 'verify runtime api', returns: 1 }],
      2: [
        { args: 'verify runtime' },
        { args: 'verify runtime api --artifact-manifest=' },
      ],
      3: [{ args: 'verify runtime api', in: 'drifted' }],
    },
    'verify artifacts': {
      0: [{ args: 'verify artifacts', in: 'aligned' }],
      1: [
        { args: 'verify artifacts', in: 'drifted' },
        { args: 'verify artifacts' },
      ],
      2: [{ args: 'verify artifacts --nope' }],
      3: [{ args: 'verify artifacts', in: 'nowhere' }],
    },
    'verify dependencies': {
      0: [{ args: 'verify dependencies' }],
      1: [{ args: 'verify dependencies', returns: 1 }],
      2: [
        { args: 'verify dependencies api' },
        { args: 'verify dependencies --artifact-manifest=' },
      ],
      3: [{ args: 'verify dependencies', in: 'drifted' }],
    },
    'verify container': {
      0: [{ args: 'verify container' }],
      1: [{ args: 'verify container', returns: 1 }],
      2: [
        { args: 'verify container api' },
        { args: 'verify container --artifact-manifest=' },
      ],
      3: [{ args: 'verify container', in: 'drifted' }],
    },
    'diagnostics packages': {
      0: [
        {
          args: 'diagnostics packages --packages=@megamono/plugin --yalc-store=store',
        },
      ],
      1: [
        { args: 'diagnostics packages --packages=@megamono/none' },
        { args: 'diagnostics packages --nope' },
      ],
    },
    feedback: {
      0: [{ args: 'feedback' }, { args: 'feedback --submit' }],
      1: [
        { args: 'feedback --submit', serviceDown: true },
        { args: 'feedback --nope' },
      ],
    },
    generate: {
      0: [{ args: 'generate app' }],
      1: [{ args: 'generate app', returns: 1 }],
      2: [{ args: 'generate' }],
      3: [{ args: 'generate nope' }],
    },
    help: { 0: [{ args: 'help tidy' }], 2: [{ args: 'help nope' }] },
  };

  /** What to add for a command that needs more than its arguments. */
  const NEEDS: Partial<Record<keyof typeof COMMANDS, string>> = {
    'add app': '--dry-run',
    'add database': '--adapter=prisma',
    'diagnostics packages': '--packages=@megamono/plugin --yalc-store=store',
  };
  const VALUES: Readonly<Record<string, string>> = {
    type: 'api',
    module: 'docs',
    project: 'billing',
    account: 'personal',
  };

  it.each(
    (Object.keys(COMMANDS) as (keyof typeof COMMANDS)[]).filter(
      // Its generator gets every word, and `help` takes a command's own words.
      // `worktree` needs a repository, and worktree.spec.ts gives it one.
      (path) =>
        RUNS[path] &&
        !['generate', 'help'].includes(path) &&
        !path.startsWith('worktree '),
    ),
  )(
    '`megamono %s` takes the arguments in its help, and no more',
    async (path) => {
      const takes = COMMANDS[path].arguments ?? [];
      const command = path.replace(' <module>', '').split(' ');
      const exitWith = (values: readonly string[]) =>
        exitCodeOf({
          args: [
            ...command,
            ...values,
            ...(NEEDS[path]?.split(' ') ?? []),
          ].join(' '),
          in: path === 'verify artifacts' ? 'aligned' : undefined,
        });
      // These have one code for everything that goes wrong.
      const refused = ['feedback', 'diagnostics packages'].includes(path)
        ? 1
        : 2;
      const values = takes.map(({ name }) => VALUES[name] ?? 'main');
      // Tidy has no plan here, so it exits 1.
      expect(await exitWith(values)).toBe(path === 'tidy' ? 1 : 0);
      expect(await exitWith([...values, 'extra'])).toBe(refused);
      expect(
        COMMANDS[path].exitCodes?.find(({ code }) => code === refused)
          ?.description,
      ).toMatch(/argument|another word/);
      for (const [index, { required }] of takes.entries()) {
        const without = await exitWith(values.slice(0, index));
        if (required) expect(without).toBe(refused);
        else expect(without).not.toBe(refused);
      }
    },
  );

  const documented = Object.entries(COMMANDS).flatMap(
    ([path, { exitCodes = [] }]: [
      string,
      { exitCodes?: readonly { code: number; description: string }[] },
    ]) => exitCodes.map((entry) => ({ path, ...entry })),
  );
  const runs = Object.entries(RUNS).flatMap(([path, codes]) =>
    Object.entries(codes).flatMap(([code, list]) =>
      list.map((run) => ({ path, code: Number(code), run })),
    ),
  );

  it('each have a run that returns them, and no others do', () => {
    const names = (list: readonly { path: string; code: number }[]) =>
      [...new Set(list.map(({ path, code }) => `${path}: ${code}`))].sort();
    // The tests of tidy above cover a complete plan.
    expect([...names(runs), 'tidy: 0'].sort()).toEqual(names(documented));
  });

  // Removing a worktree runs Git dozens of times.
  it.each(runs)(
    '$code: megamono $run.args $run',
    { timeout: 60_000 },
    async ({ code, run }) => {
      expect(await exitCodeOf(run)).toBe(code);
    },
  );

  it.each([
    ['add library client --local-packages=yalc'],
    ['add feature billing --local-packages=yalc'],
    ['add database main --adapter=prisma --local-packages yalc'],
    ['add integration --packages=@playstack/mail --local-packages=yalc'],
    ['add springbar --local-packages=registry'],
    ['add docs --local-packages=yalc'],
    ['add docs --localPackages=yalc'],
  ])('`megamono %s` says that it does not take it', async (args) => {
    const harness = io(await folder(undefined));
    expect(await runMegamonoCli(args.split(' '), harness.value)).toEqual({
      exitCode: 2,
    });
    expect(harness.stderr.join('')).toContain("doesn't take --local-packages");
    expect(harness.invocations).toEqual([]);
  });

  it('says that an add target is unknown before it looks at its options', async () => {
    const harness = io(await folder(undefined));
    expect(
      await runMegamonoCli(
        ['add', 'nope', '--local-packages=yalc'],
        harness.value,
      ),
    ).toEqual({ exitCode: 2 });
    expect(harness.stderr.join('')).toContain('Unknown add target nope');
  });

  it.each([
    ['--local-packages=yalc', ['--localPackages=yalc']],
    ['--local-packages yalc', ['--localPackages=yalc']],
    ['--local-packages=registry', []],
  ])('passes %s on from `megamono add inference`', async (option, passed) => {
    const harness = io(await folder(undefined));
    expect(
      await runMegamonoCli(
        ['add', 'inference', ...option.split(' '), '--yes'],
        harness.value,
      ),
    ).toEqual({ exitCode: 0 });
    const { args } = harness.invocations[0];
    expect(args.slice(args.indexOf('--only=inference'))).toEqual([
      '--only=inference',
      '--yes',
      ...passed,
    ]);
  });

  it('refuses --profile without a value before it runs a check', async () => {
    const harness = io(await folder(undefined));
    expect(
      await runMegamonoCli(['health', '--profile='], harness.value),
    ).toEqual({ exitCode: 2 });
    expect(harness.invocations).toEqual([]);
  });

  it('says what to do when there is no baseline', async () => {
    const root = await folder(undefined);
    for (const [args, path] of [
      [['verify', 'artifacts'], '.megamono/qualification-artifacts.json'],
      [['verify', 'artifacts', '--artifact-manifest=x.json'], 'x.json'],
    ] as const) {
      const harness = io(root);
      expect(await runMegamonoCli(args, harness.value)).toEqual({
        exitCode: 1,
      });
      expect(harness.stderr.at(-1)).toBe(
        `There's no baseline at ${path}. Create it, or pass --artifact-manifest=<file> to use another one.`,
      );
    }
  });

  it('say when another code passes through, and it does', async () => {
    for (const { path, code, description } of documented) {
      if (code !== 1) continue;
      // These are Megamono's own programs, with no codes but these.
      if (/^(?:doctor|explain|cache )/.test(path)) continue;
      const [run] = RUNS[path as keyof typeof COMMANDS]?.[1] ?? [];
      if (run?.returns === undefined) continue;
      const passes = (await exitCodeOf({ ...run, returns: 7 })) === 7;
      expect(/another code, you get that one$/.test(description), path).toBe(
        passes,
      );
    }
  });
});

describe('multi-word options at the Nx boundary', () => {
  it.each([
    ['--outputPath=dist/One=Two', '--webpackEvidence', 'Proof File'],
    ['--output-path', 'dist/One=Two', '--webpack-evidence=Proof File'],
  ])('forwards %s with the exact project and values', async (...flags) => {
    const harness = io(await workspace('npm'));
    const result = await runMegamonoCli(
      ['verify', 'runtime', 'api', ...flags],
      harness.value,
    );
    expect(result.exitCode).toBe(0);
    expect(harness.invocations[0].args.slice(-3)).toEqual([
      '--targetProject=api',
      '--outputPath=dist/One=Two',
      '--webpackEvidence=Proof File',
    ]);
  });

  it.each([
    ['--no-check-active-toolchain'],
    ['--no-checkActiveToolchain'],
    ['--noCheckActiveToolchain'],
    ['--check-active-toolchain', 'false'],
    ['--checkActiveToolchain=false'],
  ])(
    'explicitly disables the toolchain comparison with %s',
    async (...flags) => {
      const harness = io(await workspace('pnpm'));
      const result = await runMegamonoCli(
        ['verify', 'dependencies', ...flags],
        harness.value,
      );
      expect(result.exitCode).toBe(0);
      expect(harness.invocations[0].args.slice(-2)).toEqual([
        'megamono:verify-dependencies',
        '--checkActiveToolchain=false',
      ]);
    },
  );

  it('keeps option values intact and forwards generator keys in camelCase', async () => {
    const harness = io(await workspace('pnpm'));
    const result = await runMegamonoCli(
      [
        'add',
        'app',
        'android',
        '--name=reader',
        '--display-name',
        'News = App',
        '--application-id=com.example.reader',
        '--dryRun',
        'true',
      ],
      harness.value,
    );
    expect(result.exitCode).toBe(0);
    expect(harness.invocations).toHaveLength(1);
    expect(harness.invocations[0].args).toEqual(
      expect.arrayContaining([
        '--displayName=News = App',
        '--applicationId=com.example.reader',
        '--dry-run',
      ]),
    );
  });
});

describe('option errors before execution', () => {
  it.each([
    ['cache', 'prune', '--staleOutputs=bad'],
    ['worktree', 'prune', '--deleteBranch=bad'],
    ['tidy', '--allowDirty=bad'],
  ])('keeps the JSON failure from %s', async (...args) => {
    const harness = io(await workspace('npm'));
    expect(
      (await runMegamonoCli([...args, '--json'], harness.value)).exitCode,
    ).toBe(2);
    expect(JSON.parse(harness.stdout.join('')).error.code).toBe(
      'invalid-options',
    );
    expect(harness.invocations).toEqual([]);
  });
  it('reports an unknown option as typed', async () => {
    const harness = io(await workspace('pnpm'));
    expect(
      (
        await runMegamonoCli(
          ['auth', 'logout', '--serviceUrll=example'],
          harness.value,
        )
      ).exitCode,
    ).toBe(2);
    expect(harness.stderr.join('')).toContain(
      'Unknown hosted-service option --serviceUrll=example',
    );
    expect(harness.invocations).toEqual([]);
  });
  it('refuses an invalid preview value before a write or install', async () => {
    const harness = io(await workspace('pnpm'));
    const result = await runMegamonoCli(
      ['add', 'library', 'news', '--dryRun=maybe', '--yes'],
      harness.value,
    );
    expect(result.exitCode).toBe(2);
    expect(harness.stderr.at(-1)).toBe('--dry-run must be true or false.');
    expect(harness.invocations).toEqual([]);
  });
});
