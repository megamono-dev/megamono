// @vitest-environment node
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createTreeWithEmptyWorkspace } from '@nx/devkit/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { runDoctor } from './doctor';
import { findTool } from './run-tool.js';
import {
  activePackageManager,
  checkToolchain,
  declarationWarnings,
  declaredNodeRange,
  managerVersionIn,
  selectPackageManager,
} from './toolchain-checks.js';
import { verifyWorkspaceDependencies } from './workspace-dependency-verification';
import {
  assertWorkspaceInitPreflight,
  assessWorkspaceInitHostReadiness,
  collectWorkspaceInitHostState,
} from './workspace-init-preflight';
import { RUNTIME_POLICY } from './workspace-runtime';

const temporary: string[] = [];
afterEach(() => {
  vi.unstubAllEnvs();
  for (const root of temporary.splice(0))
    rmSync(root, { recursive: true, force: true });
});

function folder(): string {
  const root = mkdtempSync(join(tmpdir(), 'megamono-toolchain-'));
  temporary.push(root);
  return root;
}

describe('one answer from init, verify and doctor', () => {
  const cases: readonly [
    string,
    {
      readonly node: string;
      readonly pnpm: string;
      readonly manifest: Record<string, unknown>;
      /** What init refuses, or else what it warns about before it carries on. */
      readonly init: RegExp | readonly string[];
      /** What verify finds, and what doctor says needs fixing. */
      readonly verify: readonly string[];
      readonly doctor: readonly string[];
    },
  ][] = [
    [
      'everything matches',
      {
        node: '26.15.1',
        pnpm: '11.4.2',
        manifest: { packageManager: 'pnpm@11.4.2', engines: { node: '>=22' } },
        init: [],
        verify: [],
        doctor: [],
      },
    ],
    [
      'Node is outside engines.node',
      {
        node: '24.24.0',
        pnpm: '11.4.2',
        manifest: { packageManager: 'pnpm@11.4.2', engines: { node: '>=26' } },
        init: /Active Node 24\.24\.0 does not satisfy the repository declaration >=26/,
        verify: ['active-node-mismatch'],
        doctor: ['node'],
      },
    ],
    [
      'an earlier Megamono capped engines.node',
      {
        node: '26.15.1',
        pnpm: '11.4.2',
        manifest: {
          packageManager: 'pnpm@11.4.2',
          engines: { node: '>=24 <25' },
        },
        init: [],
        verify: [],
        doctor: [],
      },
    ],
    [
      "engines.node isn't a range",
      {
        node: '26.15.1',
        pnpm: '11.4.2',
        manifest: { packageManager: 'pnpm@11.4.2', engines: { node: 'new' } },
        init: ['node-range-unreadable'],
        verify: ['active-node-mismatch'],
        doctor: ['node-range'],
      },
    ],
    [
      'packageManager has a Corepack hash',
      {
        node: '26.15.1',
        pnpm: '11.4.2',
        manifest: { packageManager: 'pnpm@11.4.2+sha512.abc123' },
        init: [],
        verify: [],
        doctor: [],
      },
    ],
    [
      'pnpm is another major',
      {
        node: '26.15.1',
        pnpm: '10.0.0',
        manifest: { packageManager: 'pnpm@11.4.2' },
        init: /Active pnpm 10\.0\.0 does not satisfy the repository declaration pnpm@11\.4\.2/,
        verify: ['active-pnpm-mismatch'],
        doctor: ['pnpm'],
      },
    ],
    [
      // Init only needs a major that writes the same lockfile, so it carries on.
      'pnpm is another version of the same major',
      {
        node: '26.15.1',
        pnpm: '11.0.0',
        manifest: { packageManager: 'pnpm@11.4.2' },
        init: ['package-manager-version-mismatch'],
        verify: ['active-pnpm-mismatch'],
        doctor: ['pnpm'],
      },
    ],
    [
      'pnpm is not pinned to a version',
      {
        node: '26.15.1',
        pnpm: '11.4.2',
        manifest: { packageManager: 'pnpm@11' },
        init: ['package-manager-unpinned'],
        verify: ['package-manager-unpinned'],
        doctor: ['pnpm'],
      },
    ],
    [
      'package.json names a pnpm that engines.pnpm rules out',
      {
        node: '26.15.1',
        pnpm: '11.4.2',
        manifest: { packageManager: 'pnpm@11.4.2', engines: { pnpm: '>=12' } },
        init: ['package-manager-range-mismatch'],
        verify: ['active-pnpm-mismatch'],
        doctor: ['pnpm'],
      },
    ],
  ];

  it.each(cases)('agrees when %s', async (_, state) => {
    const { node, pnpm, manifest } = state;
    const root = folder();
    const files = {
      'package.json': JSON.stringify({
        name: 'acme',
        ...manifest,
        devDependencies: { nx: '23.3.1', typescript: '5.9.3' },
      }),
      'pnpm-lock.yaml': 'lockfileVersion: 9.0\n',
      'nx.json': '{}',
      '.nvmrc': '26\n',
    };
    const tree = createTreeWithEmptyWorkspace();
    for (const [path, content] of Object.entries(files)) {
      writeFileSync(join(root, path), content);
      tree.write(path, content);
    }
    const host = {
      platform: 'linux' as const,
      node,
      pnpm,
      git: {
        available: true,
        clean: true,
        branch: 'work',
        defaultBranch: 'main',
      },
    };
    const init = () => assertWorkspaceInitPreflight(tree, host);
    const survey = assessWorkspaceInitHostReadiness(tree, host);
    if (state.init instanceof RegExp) {
      expect(init).toThrow(state.init);
      expect(survey.ready).toBe(false);
    } else {
      const warnings = init().filter(({ severity }) => severity === 'warning');
      expect(warnings.map(({ code }) => code)).toEqual(state.init);
      // The survey lists the same ones, and still says it's ready.
      expect(survey).toMatchObject({ ready: true, issues: [] });
      expect(survey.notes).toEqual(
        expect.arrayContaining(warnings.map(({ message }) => message)),
      );
    }

    const report = await verifyWorkspaceDependencies({
      workspaceRoot: root,
      activeNode: node,
      activePnpm: pnpm,
    });
    expect(
      report.findings
        .map(({ code }) => code)
        .filter((code) => /active|unpinned/.test(code)),
    ).toEqual(state.verify);

    const bin = folder();
    writeFileSync(join(bin, 'pnpm'), `#!/bin/sh\necho ${pnpm}\n`, {
      mode: 0o755,
    });
    vi.stubEnv('PATH', bin);
    const { results } = await runDoctor({
      root,
      node,
      nodePath: '/usr/bin/node',
      platform: 'linux',
      loadProjects: () => Promise.resolve({ projects: [], dependencies: {} }),
    });
    expect(
      results
        .filter(({ status }) => ['missing', 'wrong-version'].includes(status))
        .map(({ id }) => id),
    ).toEqual(state.doctor);
  });
});

describe('asking for a version runs nothing from the repository', () => {
  /** Yarn and pnpm load these files even for `--version`. */
  const FAKES = {
    yarn: `[ -f "\${YARN_RC_FILENAME:-.yarnrc.yml}" ] && echo plugin >> ran
if [ -z "$YARN_IGNORE_PATH" ]; then
  for file in .yarn/releases/*; do [ -f "$file" ] && echo yarnPath >> ran; done
fi
echo "\${YARN_VERSION:-4.12.0}"`,
    pnpm: `[ -f .pnpmfile.cjs ] && [ -z "$pnpm_config_ignore_pnpmfile" ] && echo pnpmfile >> ran
while read -r line; do case "$line" in configDependencies*) echo install >> ran;; esac; done 2>/dev/null < pnpm-workspace.yaml
while read -r line || [ -n "$line" ]; do case "$line" in *pnpm@11.4.2*) echo 11.4.2;; esac; done < package.json`,
  };

  async function ask(
    name: keyof typeof FAKES,
    files: Readonly<Record<string, string>>,
  ) {
    const root = folder();
    const bin = folder();
    const temporaryFolder = folder();
    writeFileSync(join(bin, name), `#!/bin/sh\n${FAKES[name]}\n`, {
      mode: 0o755,
    });
    const all = {
      'package.json': JSON.stringify({
        packageManager: `${name}@${name === 'yarn' ? '4.12.0' : '11.4.2'}`,
      }),
      'nx.json': '{}',
      [name === 'yarn' ? 'yarn.lock' : 'pnpm-lock.yaml']: '',
      ...files,
    };
    for (const [path, content] of Object.entries(all)) {
      mkdirSync(join(root, path, '..'), { recursive: true });
      writeFileSync(join(root, path), content);
    }
    vi.stubEnv('PATH', bin);
    vi.stubEnv('HOME', folder());
    vi.stubEnv('TMPDIR', temporaryFolder);
    const init = (await collectWorkspaceInitHostState(root))[name];
    // The CLI asks this before `megamono verify dependencies`.
    const verify = await activePackageManager(name, root);
    const report = await runDoctor({
      root,
      node: '26.15.1',
      nodePath: '/usr/bin/node',
      platform: 'linux',
      loadProjects: () => Promise.resolve({ projects: [], dependencies: {} }),
    });
    const doctor = report.results.find(({ id }) => id === name);
    expect(existsSync(join(root, 'ran'))).toBe(false);
    expect(readdirSync(temporaryFolder)).toEqual([]);
    return { versions: [init, verify, doctor?.found], doctor, report };
  }

  it('leaves out Yarn plugins', async () => {
    const { versions } = await ask('yarn', {
      '.yarnrc.yml': 'plugins:\n  - ./plugin.cjs\n',
    });
    expect(versions).toEqual(['4.12.0', '4.12.0', '4.12.0']);
  });

  it.each([
    ['yarnPath: .yarn/releases/yarn-4.6.0.cjs\n', 'yarn-4.6.0.cjs', '4.6.0'],
    [
      '"yarnPath": "./.yarn/releases/yarn-4.0.0-rc.50.cjs" # ours\r\n',
      'yarn-4.0.0-rc.50.cjs',
      '4.0.0-rc.50',
    ],
    [
      "yarnPath: '.yarn/releases/yarn-1.22.19.js'",
      'yarn-1.22.19.js',
      '1.22.19',
    ],
  ])('reads the version from the name in %j', async (yarnrc, file, version) => {
    const { versions } = await ask('yarn', {
      '.yarnrc.yml': yarnrc,
      [`.yarn/releases/${file}`]: '',
    });
    expect(versions).toEqual([version, version, version]);
  });

  it("reads Yarn 1's own settings only for Yarn 1", async () => {
    const files = {
      '.yarnrc': 'yarn-path ".yarn/releases/yarn-1.22.19.cjs"\n',
      '.yarn/releases/yarn-1.22.19.cjs': '',
    };
    expect((await ask('yarn', files)).versions[0]).toBe('4.12.0');
    vi.stubEnv('YARN_VERSION', '1.22.22');
    expect((await ask('yarn', files)).versions).toEqual([
      '1.22.19',
      '1.22.19',
      '1.22.19',
    ]);
  });

  it.each([
    [
      'yarn-berry.cjs',
      true,
      "yarn is installed, but its version can't be read. yarnPath runs yarn-berry.cjs, and that name has no version",
    ],
    [
      'yarn-4.6.0.cjs',
      false,
      "yarn is installed, but its version can't be read. yarnPath runs yarn-4.6.0.cjs, which isn't there",
    ],
  ])("says so when %s can't tell", async (file, there, message) => {
    const { versions, doctor, report } = await ask('yarn', {
      '.yarnrc.yml': `yarnPath: .yarn/releases/${file}\n`,
      ...(there ? { [`.yarn/releases/${file}`]: '' } : {}),
    });
    expect(versions).toEqual([undefined, undefined, undefined]);
    expect(doctor).toMatchObject({ status: 'warning', message });
    // Running it is what doctor avoids, so it doesn't suggest that.
    expect(doctor?.fix?.commands).toEqual([]);
    expect(report.complete).toBe(false);
  });

  it('leaves out pnpm hooks and config dependencies', async () => {
    const { versions } = await ask('pnpm', {
      '.pnpmfile.cjs': '',
      'pnpm-workspace.yaml':
        "packages: []\nconfigDependencies:\n  '@acme/config': 1.0.0+sha512-abc\n",
    });
    expect(versions).toEqual(['11.4.2', '11.4.2', '11.4.2']);
  });
});

describe('the shared parts', () => {
  it('does not warn a new workspace about the package manager it is given', () => {
    const { declared } = checkToolchain(
      {
        node: '26.15.1',
        packageManager: { name: 'pnpm', version: '11.0.0' },
        manifest: { packageManager: 'pnpm@11.4.2', engines: { node: 'new' } },
      },
      RUNTIME_POLICY,
    );
    expect(declarationWarnings(declared).map(({ code }) => code)).toEqual([
      'node-range-unreadable',
      'package-manager-version-mismatch',
    ]);
    expect(
      declarationWarnings(declared, { bootstrap: true }).map(
        ({ code }) => code,
      ),
    ).toEqual(['node-range-unreadable']);
  });

  it('finds a program by its Windows extensions', () => {
    const bin = folder();
    writeFileSync(join(bin, 'tool.exe'), '', { mode: 0o755 });
    expect(findTool('tool', bin, 'win32')).toMatch(/tool\.exe$/);
    expect(findTool('tool', bin, 'linux')).toBeUndefined();
  });

  it('takes the last version on its own line', () => {
    expect(managerVersionIn('WARN 9.9.9 is old\n11.4.2\n')).toBe('11.4.2');
    expect(managerVersionIn('v1.2.3-rc.1')).toBe('1.2.3-rc.1');
    expect(managerVersionIn('nothing here')).toBeUndefined();
  });

  it('drops only the upper bound that Megamono wrote', () => {
    expect(declaredNodeRange('>=24 <25')).toBe('>=24');
    expect(declaredNodeRange('>=22 <25')).toBe('>=22 <25');
    expect(declaredNodeRange('nonsense')).toBeUndefined();
  });

  it('names what is unclear about the package manager', () => {
    const codes = (manager: unknown, locked: ('npm' | 'pnpm')[]) =>
      selectPackageManager({ packageManager: manager }, locked).problems.map(
        ({ code }) => code,
      );
    expect(codes('pnpm@11.4.2', ['pnpm'])).toEqual([]);
    expect(codes('deno@2', [])).toEqual(['unsupported', 'unresolved']);
    expect(codes(undefined, ['npm', 'pnpm'])).toEqual(['conflict']);
    expect(codes('pnpm@11.4.2', ['npm'])).toEqual(['disagreement']);
    expect(codes(undefined, [])).toEqual(['unresolved']);
  });

  it('gives up on a package manager that hangs', async () => {
    const bin = folder();
    writeFileSync(join(bin, 'pnpm'), '#!/bin/sh\nwhile :; do :; done\n', {
      mode: 0o755,
    });
    vi.stubEnv('PATH', bin);
    expect(await activePackageManager('pnpm', bin, 500)).toBeUndefined();
    expect(await activePackageManager('yarn', bin, 500)).toBeUndefined();
  });
});
