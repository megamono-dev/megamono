// @vitest-environment node
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createTreeWithEmptyWorkspace } from '@nx/devkit/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { runDoctor } from './doctor';
import {
  activePackageManager,
  declaredNodeRange,
  managerVersionIn,
  selectPackageManager,
} from './toolchain-checks.js';
import { verifyWorkspaceDependencies } from './workspace-dependency-verification';
import { assertWorkspaceInitPreflight } from './workspace-init-preflight';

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
      /** What init refuses, what verify finds, and what doctor says needs fixing. */
      readonly init: RegExp | null;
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
        init: null,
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
        init: null,
        verify: [],
        doctor: [],
      },
    ],
    [
      // Init has always ignored a range it can't read.
      "engines.node isn't a range",
      {
        node: '26.15.1',
        pnpm: '11.4.2',
        manifest: { packageManager: 'pnpm@11.4.2', engines: { node: 'new' } },
        init: null,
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
        init: null,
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
      // Init needs a major that writes the same lockfile. CI needs the version.
      'pnpm is another version of the same major',
      {
        node: '26.15.1',
        pnpm: '11.0.0',
        manifest: { packageManager: 'pnpm@11.4.2' },
        init: null,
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
        init: null,
        verify: ['package-manager-unpinned'],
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
    const init = () =>
      assertWorkspaceInitPreflight(
        tree,
        {
          platform: 'linux',
          node,
          pnpm,
          git: {
            available: true,
            clean: true,
            branch: 'work',
            defaultBranch: 'main',
          },
        },
        {},
      );
    if (state.init) expect(init).toThrow(state.init);
    else expect(init).not.toThrow();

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

describe('the shared parts', () => {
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
