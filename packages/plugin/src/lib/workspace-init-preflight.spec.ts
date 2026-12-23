import { createTreeWithEmptyWorkspace } from '@nx/devkit/testing';
import { execFileSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  assessWorkspaceInitHostReadiness,
  assertWorkspaceMutationGitPreflight,
  cliInstallChanges,
  collectWorkspaceInitHostState,
  assertWorkspaceInitPreflight,
  resolveWorkspaceDefaultBranch,
  type WorkspaceInitHostState,
} from './workspace-init-preflight';
import { RUNTIME_POLICY } from './workspace-runtime';

describe('default branch discovery', () => {
  function git(values: Record<string, string | undefined>) {
    const calls: string[] = [];
    return {
      calls,
      output: async (args: readonly string[]) => {
        const key = args.join(' ');
        calls.push(key);
        return values[key];
      },
    };
  }
  it('uses the existing origin HEAD without accessing the network', async () => {
    const probe = git({
      'symbolic-ref --quiet --short refs/remotes/origin/HEAD': 'origin/trunk',
      'check-ref-format refs/heads/trunk': '',
    });
    expect(
      await resolveWorkspaceDefaultBranch('/workspace', probe.output),
    ).toBe('trunk');
    expect(probe.calls.some((call) => call.startsWith('ls-remote'))).toBe(
      false,
    );
  });
  it('uses the remote advertised branch before a conflicting init default', async () => {
    const probe = git({
      'remote get-url origin': 'https://example.test/repository.git',
      'ls-remote --symref origin HEAD':
        'ref: refs/heads/integration\tHEAD\naaaa\tHEAD',
      'check-ref-format refs/heads/integration': '',
      'config --get init.defaultBranch': 'main',
    });
    expect(
      await resolveWorkspaceDefaultBranch('/workspace', probe.output),
    ).toBe('integration');
    expect(probe.calls).not.toContain('config --get init.defaultBranch');
  });
  it('supports an unpushed repository with an explicit init default', async () => {
    const probe = git({
      'remote get-url origin': 'https://example.test/empty.git',
      'ls-remote --symref origin HEAD': '',
      'config --get init.defaultBranch': 'main',
      'check-ref-format refs/heads/main': '',
    });
    const defaultBranch = await resolveWorkspaceDefaultBranch(
      '/workspace',
      probe.output,
    );
    expect(defaultBranch).toBe('main');
    expect(() =>
      assertWorkspaceMutationGitPreflight(
        {
          platform: 'linux',
          node: 'v24.22.1',
          git: {
            available: true,
            clean: true,
            branch: 'feature/start',
            defaultBranch,
          },
        },
        'Library addition',
      ),
    ).not.toThrow();
    expect(() =>
      assertWorkspaceMutationGitPreflight(
        {
          platform: 'linux',
          node: 'v24.22.1',
          git: { available: true, clean: true, branch: 'main', defaultBranch },
        },
        'Library addition',
      ),
    ).toThrow('default branch main');
  });
  it('does not guess main or accept invalid configured refs', async () => {
    const probe = git({ 'config --get init.defaultBranch': '../invalid' });
    expect(
      await resolveWorkspaceDefaultBranch('/workspace', probe.output),
    ).toBeUndefined();
    expect(() =>
      assertWorkspaceMutationGitPreflight(
        {
          platform: 'linux',
          node: 'v24.22.1',
          git: { available: true, clean: true, branch: 'feature/start' },
        },
        'Library addition',
      ),
    ).toThrow('default branch could not be resolved');
  });
});

function supportedTree() {
  const tree = createTreeWithEmptyWorkspace();
  tree.write(
    'package.json',
    JSON.stringify({
      packageManager: 'npm@11.5.2',
      devDependencies: { nx: '23.1.1', typescript: '6.0.3' },
    }),
  );
  tree.write(
    'package-lock.json',
    JSON.stringify({
      lockfileVersion: 3,
      packages: {
        'node_modules/nx': { version: '23.1.1' },
        'node_modules/typescript': { version: '6.0.3' },
      },
    }),
  );
  return tree;
}

const featureBranch: WorkspaceInitHostState = {
  platform: 'darwin',
  node: 'v24.7.0',
  npm: '11.5.2',
  pnpm: '11.24.0',
  yarn: '4.9.4',
  bun: '1.1.26',
  git: {
    available: true,
    clean: true,
    branch: 'feat/adopt-megamono',
    defaultBranch: 'main',
  },
};

describe('workspace init preflight', () => {
  it('reports active host drift with exact activation guidance', () => {
    const tree = supportedTree();
    tree.delete('package-lock.json');
    tree.write('pnpm-lock.yaml', 'lockfileVersion: 9');
    tree.write(
      'package.json',
      JSON.stringify({
        packageManager: 'pnpm@11.24.0',
        engines: { node: '>=22 <23' },
        devDependencies: { nx: '22.2.3', typescript: '5.9.3' },
      }),
    );
    const readiness = assessWorkspaceInitHostReadiness(tree, {
      ...featureBranch,
      node: 'v26.5.0',
      pnpm: '6.35.1',
    });

    expect(readiness).toMatchObject({
      selectedPackageManager: 'pnpm',
      ready: false,
      active: { node: 'v26.5.0', pnpm: '6.35.1' },
    });
    expect(readiness.issues).toEqual(
      expect.arrayContaining([
        expect.stringContaining(
          'Active Node v26.5.0 does not satisfy the repository declaration >=22 <23',
        ),
        expect.stringContaining('pnpm 6.35.1'),
        expect.stringContaining('repository declaration pnpm@11.24.0'),
      ]),
    );
    expect(readiness.activation).toContain(
      'If Corepack is unavailable (including stock Node 26), install it with `npm install --global corepack`. Run `corepack enable`, then `corepack prepare pnpm@11.24.0 --activate`.',
    );
  });

  it('shares operation-specific Git mutation safety', () => {
    expect(() =>
      assertWorkspaceMutationGitPreflight(
        { ...featureBranch, git: { ...featureBranch.git, clean: false } },
        'Application addition',
      ),
    ).toThrow('Application addition requires a clean working tree.');
    expect(() =>
      assertWorkspaceMutationGitPreflight(
        { ...featureBranch, git: { ...featureBranch.git, branch: 'main' } },
        'Database addition',
      ),
    ).toThrow('Database addition must not run on the default branch main.');
  });

  it('accepts only the manifest and lockfiles that the CLI install changed', () => {
    const check = (dirtyPaths: string[], passed: string[]) => () =>
      assertWorkspaceMutationGitPreflight(
        {
          ...featureBranch,
          git: { ...featureBranch.git, clean: false, dirtyPaths },
        },
        'Application addition',
        { allowedChanges: cliInstallChanges(JSON.stringify(passed)) },
      );
    const install = ['package.json', 'pnpm-lock.yaml'];
    expect(check(install, install)).not.toThrow();
    expect(check(install, [])).toThrow('requires a clean working tree');
    expect(check([...install, 'src/own.ts'], install)).toThrow('(src/own.ts)');
    // Another kind of file doesn't pass, even when it's listed.
    expect(check(['src/own.ts'], ['src/own.ts'])).toThrow('(src/own.ts)');
    expect(check(['package.json'], ['pnpm-lock.yaml'])).toThrow(
      '(package.json)',
    );
    expect(cliInstallChanges('not json')).toEqual([]);
    expect(cliInstallChanges('{}')).toEqual([]);
  });

  it('names changes from a workspace below the Git root', async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'megamono-nested-')));
    const git = (...args: string[]) =>
      execFileSync('git', args, { cwd: root, stdio: 'pipe' });
    const add = async () =>
      assertWorkspaceMutationGitPreflight(
        await collectWorkspaceInitHostState(join(root, 'web')),
        'Application addition',
        { allowedChanges: cliInstallChanges('["package.json"]') },
      );
    try {
      git('init', '-q', '-b', 'feature');
      git('config', 'init.defaultBranch', 'main');
      mkdirSync(join(root, 'web'));
      writeFileSync(join(root, 'web/package.json'), '{}');
      await expect(add()).resolves.toBeUndefined();
      // The Git root's own manifest isn't what the install changed.
      writeFileSync(join(root, 'package.json'), '{}');
      await expect(add()).rejects.toThrow('(../package.json)');
      rmSync(join(root, 'package.json'));
      writeFileSync(join(root, 'web/own.ts'), '');
      await expect(add()).rejects.toThrow('(own.ts)');
    } finally {
      rmSync(root, { recursive: true });
    }
  });

  it('says how to commit an adoption that is not committed yet', () => {
    expect(() =>
      assertWorkspaceMutationGitPreflight(
        {
          ...featureBranch,
          git: {
            ...featureBranch.git,
            clean: false,
            dirtyPaths: ['megamono.json', 'AGENTS.md'],
          },
        },
        'Application addition',
      ),
    ).toThrow('git commit -m "Adopt Megamono"');
  });

  it('guides activation when supported Node differs from the repository range', () => {
    const tree = supportedTree();
    const manifest = JSON.parse(tree.read('package.json', 'utf8') ?? '{}');
    tree.write(
      'package.json',
      JSON.stringify({ ...manifest, engines: { node: '22' } }),
    );

    const readiness = assessWorkspaceInitHostReadiness(tree, {
      ...featureBranch,
      node: 'v24.18.0',
    });

    expect(readiness.issues).toContain(
      'Active Node v24.18.0 does not satisfy the repository declaration 22.',
    );
    expect(readiness.activation).toContain(
      'Activate a Node version satisfying `22` (for example, run `nvm install 22 && nvm use 22`).',
    );
  });

  it('accepts the supported baseline on a clean feature branch', () => {
    expect(() =>
      assertWorkspaceInitPreflight(supportedTree(), featureBranch),
    ).not.toThrow();
  });

  it.each(['v22.23.1', 'v24.22.1', 'v26.13.1'])(
    'accepts Node %s for readiness and adoption',
    (node) => {
      const tree = supportedTree();
      const host = { ...featureBranch, node };
      expect(assessWorkspaceInitHostReadiness(tree, host).ready).toBe(true);
      expect(() => assertWorkspaceInitPreflight(tree, host)).not.toThrow();
    },
  );

  it.each([
    ['v18.18.0', 'warning', 'end of life'],
    ['v20.20.2', 'warning', 'end of life'],
    ['v24.22.0', 'warning', 'known security problems'],
    ['v27.0.0', 'information', 'newer than Megamono has tested'],
  ])('runs on Node %s with a %s', (node, severity, message) => {
    const tree = supportedTree();
    const host = { ...featureBranch, node };
    const readiness = assessWorkspaceInitHostReadiness(tree, host);
    expect(readiness.ready).toBe(true);
    expect(readiness.notes).toEqual([expect.stringContaining(message)]);
    expect(assertWorkspaceInitPreflight(tree, host)).toEqual([
      expect.objectContaining({
        severity,
        message: expect.stringContaining(message),
      }),
    ]);
  });

  it.each(['v18.18.0', 'v20.20.2', 'v24.22.0'])(
    'stops on Node %s with --ci',
    (node) => {
      const tree = supportedTree();
      const host = { ...featureBranch, node };
      expect(
        assessWorkspaceInitHostReadiness(tree, host, { ci: true }).ready,
      ).toBe(false);
      expect(() =>
        assertWorkspaceInitPreflight(tree, host, { ci: true }),
      ).toThrow('workspace-init-preflight');
    },
  );

  it("suggests a safe Node instead of the repository's own insecure pin", () => {
    const tree = supportedTree();
    const host = { ...featureBranch, node: 'v18.17.0' };
    tree.write('.nvmrc', '24.22.0');
    expect(assessWorkspaceInitHostReadiness(tree, host).activation).toEqual([
      expect.stringContaining('Switch to Node'),
    ]);
    tree.write('.nvmrc', '24');
    expect(assessWorkspaceInitHostReadiness(tree, host).activation).toEqual([
      'Run `nvm use` from the workspace root.',
    ]);
  });

  it('accepts a newer npm than the repository declares', () => {
    const tree = supportedTree();
    const host = {
      ...featureBranch,
      node: `v${RUNTIME_POLICY.node.recommended}`,
      npm: '11.21.3',
    };
    expect(assessWorkspaceInitHostReadiness(tree, host).ready).toBe(true);
    expect(assertWorkspaceInitPreflight(tree, host)).toEqual([]);
  });

  it('lets create-megamono run with another npm major than the one it records', () => {
    const tree = supportedTree();
    for (const npm of ['10.9.9', '12.2.3']) {
      const host = { ...featureBranch, npm };
      expect(() => assertWorkspaceInitPreflight(tree, host)).toThrow(
        'npm@11.5.2',
      );
      expect(assessWorkspaceInitHostReadiness(tree, host).activation).toEqual([
        'Run `npm install --global npm@11.5.2`.',
      ]);
      expect(() =>
        assertWorkspaceInitPreflight(tree, host, { bootstrap: true }),
      ).not.toThrow();
    }
  });

  it('honors a range the repository chose, but not a cap Megamono wrote', () => {
    const tree = supportedTree();
    const manifest = JSON.parse(tree.read('package.json', 'utf8') ?? '{}');
    const host = { ...featureBranch, node: 'v27.0.0' };
    const declare = (node: string) =>
      tree.write(
        'package.json',
        JSON.stringify({ ...manifest, engines: { node } }),
      );
    declare('>=24 <25 || >=26 <27');
    expect(() => assertWorkspaceInitPreflight(tree, host)).not.toThrow();
    expect(assessWorkspaceInitHostReadiness(tree, host).ready).toBe(true);
    declare('27.0.0-alpha.0.4.0');
    expect(() =>
      assertWorkspaceInitPreflight(tree, {
        ...host,
        node: 'v27.0.0-alpha.0.4.0',
      }),
    ).not.toThrow();
    declare('>=22 <27');
    expect(() => assertWorkspaceInitPreflight(tree, host)).toThrow(
      'does not satisfy the repository declaration >=22 <27',
    );
  });

  it('does not reject core adoption based on the host operating system', () => {
    expect(() =>
      assertWorkspaceInitPreflight(supportedTree(), {
        ...featureBranch,
        platform: 'win32',
      }),
    ).not.toThrow();
  });

  it.each([
    [{ git: { ...featureBranch.git, clean: false } }, 'clean working tree'],
    [{ git: { ...featureBranch.git, branch: 'main' } }, 'default branch main'],
    [{ node: 'v18.17.0' }, "Node 18.17.0 can't be used"],
    [{ npm: '8.19.4' }, 'npm 8.19.4'],
    [{ npm: undefined }, 'npm unknown'],
  ] satisfies readonly [Partial<WorkspaceInitHostState>, string][])(
    'refuses unsupported host state %#',
    (override, message) => {
      expect(() =>
        assertWorkspaceInitPreflight(supportedTree(), {
          ...featureBranch,
          ...override,
        }),
      ).toThrowError(
        expect.objectContaining({
          diagnosticCode: 'workspace-init-preflight',
          exitCode: 3,
          message: expect.stringContaining(message),
        }),
      );
    },
  );

  it('accepts a supported pnpm workspace', () => {
    const pnpm = supportedTree();
    pnpm.delete('package-lock.json');
    pnpm.write('pnpm-lock.yaml', 'lockfileVersion: 9');
    pnpm.write(
      'package.json',
      JSON.stringify({
        packageManager: 'pnpm@11.24.0',
        devDependencies: { nx: '23.1.1', typescript: '6.0.3' },
      }),
    );
    expect(() =>
      assertWorkspaceInitPreflight(pnpm, featureBranch, {
        packageManager: 'pnpm',
      }),
    ).not.toThrow();
  });

  it('refuses an active manager that differs from the committed declaration', () => {
    const pnpm = supportedTree();
    pnpm.delete('package-lock.json');
    pnpm.write('pnpm-lock.yaml', 'lockfileVersion: 9');
    pnpm.write(
      'package.json',
      JSON.stringify({
        packageManager: 'pnpm@11.24.0',
        devDependencies: { nx: '23.1.1', typescript: '6.0.3' },
      }),
    );
    expect(() =>
      assertWorkspaceInitPreflight(pnpm, {
        ...featureBranch,
        pnpm: '10.30.0',
      }),
    ).toThrow(/Active pnpm 10\.30\.0.*pnpm@11\.24\.0/);
  });

  it('refuses conflicting and mismatched package-manager ownership', () => {
    const conflicting = supportedTree();
    conflicting.write('pnpm-lock.yaml', 'lockfileVersion: 9');
    expect(() =>
      assertWorkspaceInitPreflight(conflicting, featureBranch),
    ).toThrow(/Conflicting/);

    expect(() =>
      assertWorkspaceInitPreflight(supportedTree(), featureBranch, {
        packageManager: 'pnpm',
      }),
    ).toThrow(/Requested pnpm.*workspace owns npm/);

    const pnpmWithNpmDeclaration = supportedTree();
    pnpmWithNpmDeclaration.delete('package-lock.json');
    pnpmWithNpmDeclaration.write('pnpm-lock.yaml', 'lockfileVersion: 9');
    expect(() =>
      assertWorkspaceInitPreflight(pnpmWithNpmDeclaration, featureBranch),
    ).toThrow(/declares npm@11.5.2.*belongs to pnpm/);
  });

  it.each([
    ['yarn', 'yarn@4.9.4', 'yarn.lock'],
    ['bun', 'bun@1.1.26', 'bun.lock'],
  ] as const)(
    'accepts an existing %s workspace',
    (manager, declaration, lockfile) => {
      const yarn = supportedTree();
      yarn.delete('package-lock.json');
      yarn.write(lockfile, '');
      yarn.write(
        'package.json',
        JSON.stringify({
          packageManager: declaration,
          devDependencies: { nx: '23.1.1', typescript: '6.0.3' },
        }),
      );
      expect(() =>
        assertWorkspaceInitPreflight(yarn, featureBranch, {
          packageManager: manager,
        }),
      ).not.toThrow();
    },
  );

  it.each([
    ['17.1.2', '5.2.2'],
    ['20.0.1', '5.6.2'],
    ['21.6.11', '5.9.3'],
    ['22.2.3', '5.9.3'],
    ['23.1.1', '6.0.3'],
    ['24.0.4', '6.0.3'],
  ])(
    'accepts the Nx %s and TypeScript %s adoption anchor',
    (nx, typescript) => {
      const tree = supportedTree();
      tree.write(
        'package-lock.json',
        JSON.stringify({
          packages: {
            'node_modules/nx': { version: nx },
            'node_modules/typescript': { version: typescript },
          },
        }),
      );
      expect(() =>
        assertWorkspaceInitPreflight(tree, featureBranch),
      ).not.toThrow();
    },
  );

  it.each([
    ['Nx', '16.10.0', '6.0.3'],
    ['Nx', '25.0.0', '6.0.3'],
    ['TypeScript', '23.1.1', '5.1.6'],
    ['TypeScript', '23.1.1', '7.0.0'],
  ])('refuses %s outside the adoption range', (label, nx, typescript) => {
    const tree = supportedTree();
    tree.write(
      'package-lock.json',
      JSON.stringify({
        packages: {
          'node_modules/nx': { version: nx },
          'node_modules/typescript': { version: typescript },
        },
      }),
    );
    expect(() => assertWorkspaceInitPreflight(tree, featureBranch)).toThrow(
      new RegExp(`${label} .* is unsupported for adoption`),
    );
  });

  it('allows create-megamono bootstrap to bypass only Git trust checks', () => {
    expect(() =>
      assertWorkspaceInitPreflight(
        supportedTree(),
        {
          ...featureBranch,
          git: { available: false, clean: false },
        },
        { bootstrap: true },
      ),
    ).not.toThrow();
  });
});
