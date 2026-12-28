import { describe, expect, it } from 'vitest';
import { lt, major } from 'semver';
import compatibility from '../../compatibility.json';
import { NX_UPGRADE } from './nx-cache/location';
import {
  cappedRangeFix,
  minimumNodeIssue,
  minimumNodeRange,
  nodePinFix,
  nodePinRefusal,
  packageManagerActivation,
  packageManagerMatches,
  readNodeDeclarations,
  runtimePolicyIssue,
  type NxRuntimePolicy,
  type RuntimePolicy,
  type RuntimeState,
} from './runtime-policy';
import { RUNTIME_POLICY } from './workspace-runtime';

// Fixed data and a fixed day, so a data-only update never changes these tests.
const today = '2026-12-04';
const policy: RuntimePolicy = {
  node: {
    dataAsOf: today,
    minimum: '22.0.0',
    testedThrough: 26,
    recommended: '26.14.0',
    lines: {
      '20': {
        eol: '2026-04-30',
        minimumSecure: '20.20.2',
        codename: 'iron',
      },
      '22': { eol: '2027-04-30', minimumSecure: '22.23.4', codename: 'jod' },
      '24': {
        eol: '2028-04-30',
        minimumSecure: '24.22.1',
        codename: 'krypton',
      },
      '25': { eol: '2026-06-01', minimumSecure: '25.8.2' },
      '26': { eol: '2029-04-30', minimumSecure: '26.12.1' },
    },
    deny: [
      { range: '<18.18', reason: "Megamono doesn't run on it" },
      {
        range: '24.23.0',
        reason: 'it breaks file watching',
        severity: 'error',
      },
    ],
  },
  packageManagers: {
    pnpm: {
      minimum: '8.0.0',
      testedThrough: 11,
      deny: [{ range: '9.1.0', reason: 'it writes a broken lockfile' }],
    },
    npm: { minimum: '9.0.0', testedThrough: 11, deny: [] },
  },
};
const check = (state: RuntimeState) =>
  runtimePolicyIssue({ today, ...state }, policy);
const summary = (state: RuntimeState) =>
  check(state).map(({ code, severity }) => `${severity} ${code}`);

describe('the installed Nx', () => {
  const nx = {
    minimum: '23.3.0',
    upgradeTo: '23.3.1',
    sharedCacheSince: '22.7.0',
    reason: 'It can repeat a pass',
    reasonBeforeSharedCache: 'It shares nothing',
  };
  const codes = (
    state: RuntimeState,
    data: RuntimePolicy = { ...policy, nx },
  ) => runtimePolicyIssue({ today, ...state }, data);

  it('is a warning below the minimum, in CI too', () => {
    for (const ci of [false, true])
      expect(codes({ nx: '23.2.9', ci })).toEqual([
        {
          code: 'nx-outdated',
          severity: 'warning',
          message:
            'Nx 23.2.9 is older than 23.3.0. It can repeat a pass. To upgrade Nx, run nx migrate 23.3.1.',
          safeVersion: '23.3.0',
        },
      ]);
    expect(codes({ nx: '22.7.0' })[0].message).toContain('It can repeat');
    expect(codes({ nx: '22.6.5' })[0].message).toContain('It shares nothing');
    expect(codes({ nx: '23.3.0' })).toEqual([]);
    expect(codes({ nx: '23.2.9' }, policy)).toEqual([]);
  });
});

describe('running Node', () => {
  it.each([
    // version, existing repository, --ci, new workspace
    ['v24.22.1', [], [], []],
    ['v26.14.0', [], [], []],
    [
      'v27.0.0',
      ['information node-newer-than-tested'],
      ['information node-newer-than-tested'],
      ['information node-newer-than-tested'],
    ],
    [
      'v28.0.0-nightly20261222c3a70ab0ab',
      ['information node-newer-than-tested'],
      ['information node-newer-than-tested'],
      ['information node-newer-than-tested'],
    ],
    [
      'v24.22.0',
      ['warning node-vulnerable'],
      ['error node-vulnerable'],
      ['warning node-vulnerable'],
    ],
    [
      'v25.9.0',
      ['warning node-end-of-life'],
      ['error node-end-of-life'],
      ['warning node-end-of-life'],
    ],
    [
      'v20.20.2',
      ['warning node-end-of-life'],
      ['error node-end-of-life'],
      ['error node-end-of-life'],
    ],
    // Not in the data, and older than the minimum.
    [
      'v19.9.0',
      ['warning node-end-of-life'],
      ['error node-end-of-life'],
      ['error node-end-of-life'],
    ],
    [
      'v18.17.1',
      ['error node-denied'],
      ['error node-denied'],
      ['error node-denied'],
    ],
    [
      'v24.23.0',
      ['error node-denied'],
      ['error node-denied'],
      ['error node-denied'],
    ],
    [
      'unknown',
      ['error node-unknown'],
      ['error node-unknown'],
      ['error node-unknown'],
    ],
  ])('judges %s', (node, local, ci, creating) => {
    expect(summary({ node })).toEqual(local);
    expect(summary({ node, ci: true })).toEqual(ci);
    expect(summary({ node, creating: true })).toEqual(creating);
  });

  it('names the problem, the version to use and the age of the data', () => {
    expect(check({ node: 'v24.22.0' })[0]).toMatchObject({
      message:
        'Node 24.22.0 has known security problems, fixed in 24.22.1. Use Node 24.22.1. Runtime data from 2026-12-04.',
      safeVersion: '24.22.1',
    });
    expect(check({ node: 'v20.20.2' })[0]).toMatchObject({
      message:
        'Node 20.20.2 reached end of life on 2026-04-30. Use Node 26.14.0. Runtime data from 2026-12-04.',
      safeVersion: '26.14.0',
    });
    expect(check({ node: 'v18.17.1' })[0].message).toBe(
      "Node 18.17.1 can't be used: Megamono doesn't run on it. Use Node 26.14.0. Runtime data from 2026-12-04.",
    );
    expect(check({ node: 'v27.0.0' })[0].message).toContain(
      'newer than Megamono has tested (26)',
    );
  });

  it('retires a line the day after its end of life, with no new data', () => {
    const node = 'v22.23.4';
    expect(summary({ node, today: '2027-04-30' })).toEqual([]);
    expect(summary({ node, today: '2027-05-01' })).toEqual([
      'warning node-end-of-life',
    ]);
  });
});

describe('running package manager', () => {
  it.each([
    ['npm', '11.21.3', []],
    ['npm', '9.0.0', []],
    ['npm', '8.19.4', ['error package-manager-unsupported']],
    ['npm', '12.2.3', ['information package-manager-newer-than-tested']],
    ['pnpm', '9.1.0', ['error package-manager-denied']],
    ['pnpm', undefined, ['error package-manager-unknown']],
    ['cnpm', '9.0.0', ['error package-manager-unknown']],
  ])('judges %s %s', (name, version, expected) => {
    expect(summary({ packageManager: { name, version } })).toEqual(expected);
  });

  it('accepts any version of the declared major', () => {
    expect(packageManagerMatches('11.21.3', '11.21.1')).toBe(true);
    expect(packageManagerMatches('11.5.2', '11.21.1+sha512.abc')).toBe(true);
    expect(packageManagerMatches('12.2.3', '11.21.1')).toBe(false);
    expect(packageManagerMatches('10.9.0', '11.24.0')).toBe(false);
    expect(packageManagerMatches('11.21.3', 'latest')).toBe(true);
  });
});

describe('declared Node', () => {
  const pins = (value: string, ci = false) =>
    summary({
      declarations: { pins: [{ path: '.nvmrc', value }] },
      ci,
    });
  it.each([
    ['24.22.0', true],
    ['v24.22.0', true],
    ['20.20.2', true],
    ['20', true],
    ['24.21', true],
    ['18.17.0', true],
    ['24.23.0', true],
    ['lts/iron', true],
    ['LTS/Iron', true],
    ['lts-iron', true],
    ['lts/-2', true],
    ['^20.10.0', true],
    ['>=18 <21', true],
    ['^16.0.0', true],
    ['~24.21.0', true],
    // A major, a range and an alias follow their newest release.
    ['24', false],
    ['24.x', false],
    ['>=22', false],
    ['^24.0.0', false],
    ['~24.22.0', false],
    ['lts/*', false],
    ['lts', false],
    ['lts/-1', false],
    ['lts/krypton', false],
    ['node', false],
    ['latest', false],
    ['24.22.1', false],
    ['27.0.0', false],
  ])('judges the pin %s', (value, insecure) => {
    expect(pins(value)).toEqual(insecure ? ['warning node-pin-insecure'] : []);
    expect(pins(value, true)).toEqual(
      insecure ? ['error node-pin-insecure'] : [],
    );
  });

  it.each(['lts/gallium', 'lts/-9', 'system', '24.oops', 'file:./node'])(
    "says so when it can't read the pin %s",
    (value) => {
      const declarations = { pins: [{ path: '.nvmrc', value }] };
      expect(check({ declarations })).toEqual([
        expect.objectContaining({
          code: 'node-pin-unknown',
          severity: 'warning',
          path: '.nvmrc',
          message: `.nvmrc pins Node to "${value}", which Megamono can't read, so it can't tell whether it's safe. Use a version such as 26.14.0. Runtime data from 2026-12-04.`,
        }),
      ]);
      expect(summary({ declarations, ci: true })).toEqual([
        'warning node-pin-unknown',
      ]);
    },
  );

  it('names the file and the replacement', () => {
    expect(
      check({
        declarations: { pins: [{ path: '.node-version', value: '24.22.0' }] },
      }),
    ).toEqual([
      {
        code: 'node-pin-insecure',
        severity: 'warning',
        path: '.node-version',
        safeVersion: '24.22.1',
        message:
          '.node-version pins Node 24.22.0, which has known security problems, fixed in 24.22.1. Change it to 24.22.1. Runtime data from 2026-12-04.',
      },
    ]);
  });

  it.each([
    ['>=22 <24 || 25', 'v25.8.2', 'Change it to 22.'],
    ['>=22 <24', 'lts/gallium', 'Use a version such as 22.'],
    ['>=22 <24', undefined, 'Add .nvmrc with 22.'],
    // Megamono wrote this limit, so it isn't the owner's choice.
    ['>=24 <25', undefined, 'Add .nvmrc with 26.'],
    ['25', 'v25.8.2', 'allows no supported version'],
    ['25', undefined, 'allows no supported version'],
  ])(
    'suggests only what engines.node %s allows for %s',
    (range, value, text) => {
      const [finding] = check({
        declarations: { pins: value ? [{ path: '.nvmrc', value }] : [], range },
      });
      expect(finding.message).toContain(text);
      if (range !== '>=24 <25')
        expect(finding.message).not.toContain('26.14.0');
    },
  );

  it('suggests a pin when there is none', () => {
    expect(check({ declarations: { pins: [] }, ci: true })).toEqual([
      expect.objectContaining({
        code: 'node-pin-missing',
        severity: 'information',
        message: expect.stringContaining('.nvmrc with 26.14.0'),
      }),
    ]);
  });

  it.each([
    ['>=22', false],
    ['>=24 <25 || >=26 <27', false],
    ['>=24 <25', false],
    ['>=20', true],
    ['>=18.18 <25', true],
    ['*', true],
    ['not a range', false],
  ])('warns about the lowest version %s allows, even in CI', (range, warns) => {
    expect(
      summary({
        ci: true,
        declarations: { pins: [{ path: '.nvmrc', value: '24' }], range },
      }),
    ).toEqual(warns ? ['warning node-range-outdated'] : []);
  });

  it('reads every place a repository can pin Node', () => {
    const files: Record<string, string> = {
      '.nvmrc': '# the team runtime\nv24.22.1\n',
      '.node-version': '24.22.1\n',
      '.tool-versions': 'ruby 3.4.1\nnodejs 24.22.0 # old\n',
      'mise.toml':
        '[env]\nnode = "no"\n\n[tools]\npython = "3.13"\nnode = "22.23.4"\n',
      'package.json': JSON.stringify({
        engines: { node: '24.22.1' },
        volta: { node: '26.14.0' },
      }),
    };
    expect(readNodeDeclarations((path) => files[path])).toEqual({
      pins: [
        { path: '.nvmrc', value: 'v24.22.1' },
        { path: '.node-version', value: '24.22.1' },
        { path: 'package.json', value: '24.22.1' },
        { path: 'package.json', value: '26.14.0' },
        { path: '.tool-versions', value: '24.22.0' },
        { path: 'mise.toml', value: '22.23.4' },
      ],
    });
    expect(
      readNodeDeclarations((path) =>
        path === 'package.json' ? '{"engines":{"node":">=22"}}' : undefined,
      ),
    ).toEqual({ pins: [], range: '>=22' });
    expect(readNodeDeclarations(() => '{')).toMatchObject({
      pins: expect.any(Array),
    });
  });

  it.each([
    ['[tools]\nnode = ["22.23.4", "24.22.1"]', '22.23.4'],
    ["[tools]\nnode = { version = '24.22.0', postinstall = 'x' }", '24.22.0'],
    ['[tools.node]\nversion = "24.22.0"', '24.22.0'],
    ['[tasks]\nnode = "24.22.0"', undefined],
  ])('reads mise.toml %#', (source, value) => {
    expect(
      readNodeDeclarations((path) =>
        path === 'mise.toml' ? source : undefined,
      ).pins,
    ).toEqual(value ? [{ path: 'mise.toml', value }] : []);
  });
});

describe('writing and fixing versions', () => {
  it('refuses to write a bad pin and names a safe one', () => {
    expect(nodePinRefusal('24.22.0', policy, today)).toContain('Use 24.22.1.');
    expect(nodePinRefusal('24.23.0', policy, today)).toContain('Use 24.22.1.');
    expect(nodePinRefusal('20.20.2', policy, today)).toContain('Use 26.14.0.');
    expect(nodePinRefusal('24.22.1', policy, today)).toBeUndefined();
    expect(nodePinRefusal('27.0.0', policy, today)).toBeUndefined();
  });

  it('separates a patch in the same line from a move to another one', () => {
    expect(nodePinFix('24.22.0', policy, today)).toEqual({
      from: '24.22.0',
      to: '24.22.1',
      sameLine: true,
    });
    expect(nodePinFix('20.20.2', policy, today)).toEqual({
      from: '20.20.2',
      to: '26.14.0',
      sameLine: false,
    });
    expect(nodePinFix('lts/iron', policy, today)).toEqual({
      from: 'lts/iron',
      to: '26.14.0',
      sameLine: false,
    });
    expect(nodePinFix('24.22.1', policy, today)).toBeUndefined();
  });

  it.each([
    ['npm', '11.21.1', 'npm install --global npm@11.21.1'],
    ['npm', '>=11', 'npm install --global "npm@>=11"'],
    [
      'pnpm',
      '11.28.9+sha512.abc',
      'corepack enable && corepack prepare pnpm@11.28.9 --activate',
    ],
  ])('says how to switch to %s %s', (name, declared, command) => {
    expect(packageManagerActivation(name, declared)).toBe(command);
  });

  it.each([
    ['>=24 <25 || >=26 <27', '>=24', true],
    ['>=24 <25', '>=24', true],
    ['>=20 <25', '>=20', false],
    ['>=22.12 <23', '>=22.12', false],
    ['^22.12.0', '>=22.12', false],
  ])('removes the upper bound from %s', (from, to, writtenByMegamono) => {
    expect(cappedRangeFix(from)).toEqual({ from, to, writtenByMegamono });
  });

  it.each(['>=22', '*', '^22.12.0 || >=24.0.0', '24.22.1', 'latest'])(
    'leaves %s alone',
    (range) => {
      expect(cappedRangeFix(range)).toBeUndefined();
    },
  );

  it("checks a feature that needs the policy's minimum", () => {
    expect(minimumNodeIssue('>=22', 'v18.18.0', policy)).toBeUndefined();
    expect(minimumNodeIssue('>=20', 'v24.22.1', policy)).toContain(
      'Node >=22, but package.json engines.node is >=20',
    );
    expect(minimumNodeIssue(undefined, 'v20.20.2', policy)).toContain(
      'this is v20.20.2',
    );
    expect(minimumNodeIssue(undefined, 'v24.22.1', policy)).toBeUndefined();
  });
});

describe('the data this version ships', () => {
  const { node } = RUNTIME_POLICY;
  // Judged on the day it was read, so the tests don't expire.
  const day = node.dataAsOf;
  const supported = Object.entries(node.lines).filter(
    ([, line]) => line.eol >= day,
  );

  it('starts at the oldest line that still gets security fixes', () => {
    const oldest = Math.min(...supported.map(([line]) => Number(line)));
    expect(node.minimum).toBe(`${oldest}.0.0`);
    expect(minimumNodeRange(RUNTIME_POLICY)).toBe(`>=${oldest}`);
  });

  it('recommends a version its own rules accept', () => {
    expect(nodePinRefusal(node.recommended, RUNTIME_POLICY, day)).toBe(
      undefined,
    );
    expect(major(node.recommended)).toBeLessThanOrEqual(node.testedThrough);
  });

  it('gives every line a date and a version from that line', () => {
    expect(day).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    for (const [line, { eol, minimumSecure }] of Object.entries(node.lines)) {
      expect(eol).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      expect(major(minimumSecure)).toBe(Number(line));
    }
    expect(node.lines[node.testedThrough]).toBeDefined();
  });

  it('names every LTS line, so lts/iron can be judged', () => {
    const codenames = Object.values(node.lines).flatMap(
      ({ codename }) => codename ?? [],
    );
    expect(codenames).toEqual([
      'hydrogen',
      'iron',
      'jod',
      'krypton',
      'lithium',
    ]);
    const pin = (value: string) =>
      runtimePolicyIssue(
        {
          today: day,
          ci: true,
          declarations: { pins: [{ path: '.nvmrc', value }] },
        },
        RUNTIME_POLICY,
      ).map(({ code }) => code);
    expect(pin('lts/iron')).toEqual(['node-pin-insecure']);
    expect(pin('lts/*')).toEqual([]);
  });

  it('sends an older Nx to a version that is tested', () => {
    const { minimum, upgradeTo } = RUNTIME_POLICY.nx as NxRuntimePolicy;
    expect(lt(upgradeTo, minimum)).toBe(false);
    // Another major is a decision of its own.
    expect(major(upgradeTo)).toBe(major(minimum));
    expect(compatibility.compatibilityTests.stable).toContainEqual(
      expect.objectContaining({ nx: upgradeTo }),
    );
    expect(NX_UPGRADE).toContain(`nx migrate ${upgradeTo}.`);
  });

  it('treats 26.15.1 as a security release', () => {
    // Node's release index says `security: false`; its advisory says critical.
    expect(lt(node.lines['26'].minimumSecure, '26.15.1')).toBe(false);
  });
});
