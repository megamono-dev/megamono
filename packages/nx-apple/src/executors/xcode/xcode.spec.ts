import { logger } from '@nx/devkit';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import runXcode, {
  appleXcodeArguments,
  buildFolders,
  selectAppleTestDestination,
  type AppleXcodeOptions,
} from './xcode';
import type { ExecutorContext, TargetConfiguration } from '@nx/devkit';
import { NEVER_THE_SAME } from '../../lib/outputs';
import { defaultAppleDestination } from '../../lib/platforms';

const iphone = '00000000-0000-0000-0000-000000000001';
const ipad = '00000000-0000-0000-0000-000000000002';
const watch = '00000000-0000-0000-0000-000000000003';
const inventory = {
  devices: {
    'com.apple.CoreSimulator.SimRuntime.iOS-17-0': [
      {
        udid: iphone,
        name: 'Renamed Phone',
        deviceTypeIdentifier: 'com.apple.CoreSimulator.SimDeviceType.iPhone-17',
        state: 'Shutdown',
        isAvailable: true,
      },
    ],
    'com.apple.CoreSimulator.SimRuntime.iOS-27-2': [
      {
        udid: ipad,
        name: 'My tablet',
        deviceTypeIdentifier: 'com.apple.CoreSimulator.SimDeviceType.iPad-Pro',
        state: 'Booted',
        isAvailable: true,
      },
    ],
    'com.apple.CoreSimulator.SimRuntime.watchOS-27-2': [
      { udid: watch, name: 'Watch', state: 'Shutdown', isAvailable: true },
    ],
  },
};

describe('platform-aware Xcode destinations', () => {
  it('selects available simulator ids and respects iPad/iPhone families', () => {
    expect(selectAppleTestDestination('ios', inventory)).toBe(
      `platform=iOS Simulator,id=${ipad}`,
    );
    expect(selectAppleTestDestination('ios', inventory, 'iphone')).toBe(
      `platform=iOS Simulator,id=${iphone}`,
    );
    expect(selectAppleTestDestination('ipados', inventory)).toBe(
      `platform=iOS Simulator,id=${ipad}`,
    );
    expect(selectAppleTestDestination('watchos', inventory)).toBe(
      `platform=watchOS Simulator,id=${watch}`,
    );
    expect(selectAppleTestDestination('macos', null)).toBe('platform=macOS');
  });
  it('compares deployment minimums using the OS version in device-specific runtime identifiers', () => {
    const devices = {
      devices: {
        'com.apple.CoreSimulator.SimRuntime.iOS-27-2-iPhone19-4': [
          {
            udid: iphone,
            name: 'iPhone Duo',
            state: 'Shutdown',
            isAvailable: true,
          },
        ],
      },
    };
    expect(selectAppleTestDestination('ios', devices, 'iphone', '27.2')).toBe(
      `platform=iOS Simulator,id=${iphone}`,
    );
    expect(() =>
      selectAppleTestDestination('ios', devices, 'iphone', '27.2.1'),
    ).toThrow('No available');
  });
  it('does not select unavailable, too-old, malformed or wrong-platform simulators', () => {
    expect(() =>
      selectAppleTestDestination('ios', inventory, 'iphone', '18.0'),
    ).toThrow('No available iOS Simulator');
    expect(() => selectAppleTestDestination('tvos', inventory)).toThrow(
      'Install a simulator runtime',
    );
    expect(() =>
      selectAppleTestDestination('ios', {
        devices: {
          'com.apple.CoreSimulator.SimRuntime.iOS-27-2': [
            {
              udid: iphone,
              name: 'iPhone',
              state: 'Booted',
              isAvailable: false,
            },
            { udid: 'not-a-device-id', name: 'iPhone', isAvailable: true },
          ],
        },
      }),
    ).toThrow('No available');
    expect(() => selectAppleTestDestination('ios', {})).toThrow(
      'device inventory',
    );
  });
  it.each(['ios', 'ipados', 'watchos', 'tvos', 'visionos'] as const)(
    'uses simulator builds and device archives for %s',
    (platform) => {
      expect(defaultAppleDestination(platform, 'build')).toContain(
        'generic/platform=',
      );
      expect(defaultAppleDestination(platform, 'build')).toContain('Simulator');
      expect(defaultAppleDestination(platform, 'archive')).not.toContain(
        'Simulator',
      );
    },
  );
});

describe('Xcode executor arguments', () => {
  const options: AppleXcodeOptions = {
    action: 'build',
    container: 'apps/apple/Example.xcodeproj',
    scheme: 'Example',
    platform: 'ios',
    derivedDataPath: '.nx/apple/example',
  };
  it('passes explicit arguments, unsigned validation, Release archives and destinations without a shell', () => {
    const args = appleXcodeArguments(
      {
        ...options,
        action: 'archive',
        archivePath: '.nx/apple/Example.xcarchive',
        codeSigningAllowed: false,
      },
      'generic/platform=iOS',
    );
    expect(args).toContain('Release');
    expect(args).toContain('CODE_SIGNING_ALLOWED=NO');
    expect(args.at(-1)).toBe('archive');
    expect(args).toContain('generic/platform=iOS');
    expect(
      appleXcodeArguments(
        {
          ...options,
          configuration: 'Profile',
          destination: 'platform=iOS Simulator,id=abc',
        },
        'platform=iOS Simulator,id=abc',
      ),
    ).toContain('Profile');
  });
  it('puts extra arguments just before the action, each as one argument', () => {
    const extra = ['-only-testing:Example Tests/One', '-test-iterations', '2'];
    const plain = appleXcodeArguments(options, 'platform=macOS');
    expect(
      appleXcodeArguments(
        { ...options, xcodebuildArgs: extra },
        'platform=macOS',
      ),
    ).toEqual([...plain.slice(0, -1), ...extra, 'build']);
    expect(
      appleXcodeArguments({ ...options, xcodebuildArgs: [] }, 'platform=macOS'),
    ).toEqual(plain);
  });
  it.each([
    { xcodebuildArgs: '-quiet' },
    { xcodebuildArgs: [''] },
    { xcodebuildArgs: [3] },
    { container: '../Outside.xcodeproj' },
    { derivedDataPath: '/tmp/outside' },
    { action: 'archive', archivePath: '../Outside.xcarchive' },
    { action: 'archive' },
    { productsPath: '../outside' },
    { scheme: '' },
  ])('rejects invalid direct invocations: %j', (invalid) => {
    expect(() =>
      appleXcodeArguments(
        { ...options, ...invalid } as AppleXcodeOptions,
        'platform=macOS',
      ),
    ).toThrow();
  });
});

describe('the folder Xcode builds in', () => {
  const options: AppleXcodeOptions = {
    action: 'build',
    container: 'a.xcodeproj',
    scheme: 'A',
    platform: 'ios',
    derivedDataPath: 'dd',
  };
  const inProject = (
    targets: Record<string, TargetConfiguration>,
    target?: string,
  ) =>
    ({
      projectName: 'app',
      target: target ? targets[target] : undefined,
      targetName: target,
      projectGraph: {
        nodes: {
          app: { name: 'app', type: 'app', data: { root: 'apps/a', targets } },
        },
        dependencies: {},
      },
    }) as unknown as ExecutorContext;

  it('is what the plugin chose, and only a build has products', () => {
    const inferred = {
      ...options,
      derivedDataPath: 'dd/.build',
      productsPath: 'dd',
      products: ['*.app'],
      configuration: 'Release',
    };
    expect(buildFolders(inferred, inProject({}))).toEqual({
      derivedDataPath: 'dd/.build',
      published: {
        from: 'dd/.build',
        to: 'dd',
        files: [
          'Build/Products/Release/*.app',
          expect.stringMatching(
            /^Build\/Products\/Release-\{iphoneos,.*\}\/\*\.app$/,
          ),
        ],
      },
    });
    expect(
      buildFolders({ ...inferred, action: 'test' }, inProject({})),
    ).toEqual({ derivedDataPath: 'dd/.build' });
  });

  it.each([
    ['nothing', undefined],
    ['the whole folder', ['{workspaceRoot}/dd']],
    ['a folder around it', ['{workspaceRoot}/']],
    ['another folder', ['{workspaceRoot}/dd-2/a.app', '{projectRoot}/dd/x']],
  ])('is the one you named when Nx stores %s', (_, outputs) => {
    expect(
      buildFolders(options, inProject({ mine: { outputs } }, 'mine')),
    ).toEqual({ derivedDataPath: 'dd' });
  });

  it.each([
    [
      ['{workspaceRoot}/dd/Build/Products/Debug/A.app'],
      ['Build/Products/Debug/A.app'],
    ],
    [
      ['{workspaceRoot}/dd/Build/Products/{options.configuration}*/*.app/'],
      ['Build/Products/Beta*/*.app'],
    ],
    [['{workspaceRoot}/dd/Build/Products/**/*.app'], ['Build/Products']],
    [['{workspaceRoot}/dd/**/*.app'], ['Build/Products']],
  ])('is another one when a target of yours stores %j', (outputs, files) => {
    const targets = { mine: { outputs }, test: {} };
    const mine = { ...options, configuration: 'Beta' };
    expect(buildFolders(mine, inProject(targets, 'mine'))).toEqual({
      derivedDataPath: 'dd/.build',
      published: { from: 'dd/.build', to: 'dd', files },
    });
    // Your test could load the app that Nx put back.
    expect(
      buildFolders({ ...mine, action: 'test' }, inProject(targets, 'test')),
    ).toEqual({ derivedDataPath: 'dd/.build' });
  });

  it.each([
    ['a configuration', { beta: { derivedDataPath: 'beta' } }],
    ['what someone typed', undefined],
  ])('is another one when %s names it in your outputs', (_, configurations) => {
    const mine = {
      outputs: ['{options.derivedDataPath}/Build/Products'],
      options: { derivedDataPath: 'dd' },
      configurations,
    };
    const beta = { ...options, derivedDataPath: 'beta' };
    const targets = { mine, test: {} };
    expect(buildFolders(beta, inProject(targets, 'mine'))).toEqual({
      derivedDataPath: 'beta/.build',
      published: { from: 'beta/.build', to: 'beta', files: ['Build/Products'] },
    });
    // Nobody can see from another target what someone typed for this one.
    expect(
      buildFolders({ ...beta, action: 'test' }, inProject(targets, 'test')),
    ).toEqual({ derivedDataPath: configurations ? 'beta/.build' : 'beta' });
  });

  it('is the one you named when a configuration of the same target builds inside it', () => {
    const mine = {
      outputs: ['{options.derivedDataPath}'],
      options: { derivedDataPath: 'dd' },
      configurations: { release: { derivedDataPath: 'dd/release' } },
    };
    const targets = { mine, other: mine };
    expect(buildFolders(options, inProject({ mine }, 'mine'))).toEqual({
      derivedDataPath: 'dd',
    });
    // What Nx puts back there for another target could be in the way.
    expect(buildFolders(options, inProject(targets, 'mine'))).toMatchObject({
      derivedDataPath: 'dd/.build',
    });
  });
});

// With a script in place of xcodebuild, so it needs no Xcode.
describe.runIf(process.platform === 'darwin')('the xcode executor', () => {
  let root: string;
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'nx-apple-xcode-'));
    await writeFile(
      join(root, 'xcodebuild'),
      [
        '#!/bin/sh',
        'mkdir -p "$(dirname "$PRODUCT")" "$DATA"',
        'echo v2 > "$PRODUCT"',
        'echo "[\\"$PWD/$PRODUCT\\"]" > "$DATA/manifest.json"',
        'exit "$CODE"',
        '',
      ].join('\n'),
      { mode: 0o755 },
    );
    for (const folder of ['dd', 'dd/.build'])
      await mkdir(join(root, folder, 'Build/Products/Debug'), {
        recursive: true,
      });
    await writeFile(join(root, stored), 'v1\n');
    vi.stubEnv('PATH', `${root}${delimiter}${process.env.PATH}`);
    vi.stubEnv('PRODUCT', 'dd/.build/Build/Products/Debug/tool');
    vi.stubEnv(
      'DATA',
      'dd/.build/Build/Intermediates.noindex/XCBuildData/a.xcbuilddata',
    );
    vi.stubEnv('CODE', '0');
  });
  afterEach(async () => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    await rm(root, { recursive: true, force: true });
  });

  const stored = 'dd/Build/Products/Debug/tool';
  const build = async (
    more: object = {},
    target: TargetConfiguration = {
      cache: true,
      outputs: ['{workspaceRoot}/dd'],
    },
    context: object = {},
  ) => {
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
    const { success } = await runXcode(
      {
        action: 'build',
        container: 'A.xcodeproj',
        scheme: 'A',
        platform: 'macos',
        derivedDataPath: 'dd/.build',
        productsPath: 'dd',
        products: ['tool'],
        ...more,
      },
      { root, target, targetName: 'build', ...context } as ExecutorContext,
    );
    return [
      success,
      await readFile(join(root, stored), 'utf8').catch(() => 'nothing'),
      warn.mock.lastCall?.[0],
    ];
  };

  it('copies the products after a build that passed', async () => {
    expect(await build()).toEqual([true, 'v2\n', undefined]);
  });

  it('leaves them alone after one that failed', async () => {
    vi.stubEnv('CODE', '65');
    expect(await build()).toEqual([false, 'v1\n', undefined]);
    const args = { xcodebuildArgs: ['PRODUCT_NAME=x'] };
    expect(await build(args, {})).toEqual([false, 'v1\n', undefined]);
  });

  it('leaves no older one for Nx when an argument moves them', async () => {
    expect(await build({ xcodebuildArgs: ['SYMROOT=x'] })).toEqual([
      true,
      'nothing',
      expect.stringContaining('because `SYMROOT` can change'),
    ]);
    expect(await build({ xcodebuildArgs: ['CONFIGURATION=x'] })).toEqual([
      true,
      'nothing',
      expect.stringContaining(
        `Look for dd/.build/${stored.slice(3)}. If this came from the cache`,
      ),
    ]);
  });

  it('leaves the new one there when Nx has nothing to store', async () => {
    const target = { cache: false };
    const args = { xcodebuildArgs: ['-configuration', 'Beta'] };
    expect(await build(args, target)).toEqual([true, 'v2\n', undefined]);
    // Also in the folder of another configuration, and no older one.
    vi.stubEnv('PRODUCT', 'dd/.build/Build/Products/Beta/tool');
    expect(await build(args, target)).toEqual([true, 'nothing', undefined]);
    expect(
      await readFile(join(root, 'dd/Build/Products/Beta/tool'), 'utf8'),
    ).toBe('v2\n');
  });

  it("leaves no older one when a setting it can't see moves them", async () => {
    await writeFile(join(root, `dd/.build/${stored.slice(3)}`), 'v1\n');
    vi.stubEnv('PRODUCT', 'out/Debug/tool');
    expect(await build()).toEqual([
      true,
      'nothing',
      expect.stringMatching(
        /Xcode didn't list any products in dd\/\.build\. Look for \/.*\/out\/Debug\/tool\./,
      ),
    ]);
  });

  describe('that uses a library in the build folder', () => {
    beforeEach(async () => {
      const products = join(root, 'dd/.build/Build/Products/Debug');
      await mkdir(join(products, 'PackageFrameworks/Dyn.framework'), {
        recursive: true,
      });
      const script = async (name: string, lines: string[]) =>
        writeFile(join(root, name), ['#!/bin/sh', ...lines, ''].join('\n'), {
          mode: 0o755,
        });
      await script('otool', [
        'echo "         path $PWD/PackageFrameworks (offset 12)"',
        'echo "         name @rpath/Dyn.framework/Versions/A/Dyn (offset 24)"',
      ]);
      await script('xcodebuild', [
        'mkdir -p "$DATA"',
        `printf '\\317\\372\\355\\376' > "$PRODUCT"`,
        'echo "[\\"$PWD/$PRODUCT\\"]" > "$DATA/manifest.json"',
      ]);
    });
    const names = { tasksRunnerOptions: { x: { options: {} } } };
    const listed = {
      tasksRunnerOptions: {
        x: { options: { cacheableOperations: ['build'] } },
      },
    };

    // A build that passes leaves its product, and Nx never stores this one.
    it.each<[TargetConfiguration, object, boolean]>([
      [{ cache: true }, {}, false],
      [{ cache: true, inputs: ['default', { runtime: 'x' }] }, {}, false],
      [{ cache: false }, {}, true],
      [{}, {}, true],
      [{}, names, true],
      [{}, listed, false],
      [{ cache: false }, listed, true],
      [{ cache: true, inputs: ['default', NEVER_THE_SAME] }, {}, true],
    ])(
      'passes with %j and %j: %s',
      async (target, nxJsonConfiguration, passes) => {
        const error = vi
          .spyOn(logger, 'error')
          .mockImplementation(() => undefined);
        const [success, product, warning] = await build({}, target, {
          nxJsonConfiguration,
        });
        expect([success, product !== 'v1\n', warning]).toEqual([
          passes,
          passes,
          undefined,
        ]);
        if (!passes)
          expect(error.mock.lastCall?.[0]).toContain(
            'It uses Dyn.framework in dd/.build',
          );
      },
    );

    it.each<[string, TargetConfiguration, object, boolean]>([
      ['all of DerivedData', {}, {}, false],
      ['a folder around it', { outputs: ['{workspaceRoot}/dd'] }, {}, false],
      ['it after a test', {}, { action: 'test' }, true],
      ['nothing', { cache: false }, {}, true],
      ['another folder', { outputs: ['{projectRoot}/dist'] }, {}, true],
    ])('when a target of yours stores %s', async (_, own, more, passes) => {
      const error = vi
        .spyOn(logger, 'error')
        .mockImplementation(() => undefined);
      const mine = {
        derivedDataPath: 'dd/.build',
        productsPath: undefined,
        products: undefined,
        ...more,
      };
      const target = {
        cache: true,
        outputs: ['{workspaceRoot}/dd/.build'],
        ...own,
      };
      expect((await build(mine, target))[0]).toBe(passes);
      expect(error).toHaveBeenCalledTimes(passes ? 0 : 1);
      if (!passes)
        expect(error.mock.lastCall?.[0]).toContain('It uses Dyn.framework in');
      // An older build left these, and this one has nothing that uses them.
      const folder = join(root, 'dd/.build/Build/Products/Debug');
      await writeFile(join(folder, 'old'), Buffer.from('cffaedfe', 'hex'));
      await writeFile(
        join(folder, 'PackageFrameworks/Dyn.framework/Dyn'),
        Buffer.from('cffaedfe', 'hex'),
      );
      await writeFile(
        join(root, 'xcodebuild'),
        [
          '#!/bin/sh',
          'echo text > "$PRODUCT"',
          `echo "[\\"$PWD/$PRODUCT\\", \\"$PWD/dd/.build/Build/Products/Debug/PackageFrameworks/x\\"]" > "$DATA/manifest.json"`,
        ].join('\n'),
      );
      expect((await build(mine, target))[0]).toBe(true);
    });

    it.each<[string[], string, boolean]>([
      // Nx stores all of the folder, or part of it, with each of these.
      [['{projectRoot}/**/*'], 'dd', false],
      [['{projectRoot}/**'], 'dd', false],
      [['{projectRoot}/*'], 'dd', false],
      [['{workspaceRoot}/*/.build'], 'dd', false],
      [['{workspaceRoot}/**/.build/**'], 'dd', false],
      [['{projectRoot}/{.build,x}'], 'dd', false],
      [['{projectRoot}/@(.build|x)'], 'dd', false],
      [['{projectRoot}/.b*'], 'dd', false],
      [['{projectRoot}/*/Build/Products'], 'dd', false],
      [['{projectRoot}'], '.', false],
      [['{projectRoot}/'], '.', false],
      [['{projectRoot}/*'], '.', false],
      // Everything but this, and Nx still copies the folder around it.
      [['!{projectRoot}/dist'], 'dd', false],
      [['{projectRoot}/**/*', '!{projectRoot}/.build/**'], 'dd', false],
      // Nothing in the folder can match these.
      [['{projectRoot}/dist'], 'dd', true],
      [['{projectRoot}/dist/**/*', '!{projectRoot}/dist/x'], 'dd', true],
      [['{projectRoot}/dist*'], 'dd', true],
      [['{workspaceRoot}/dd-2/*'], 'dd', true],
      [['{projectRoot}/dist'], '.', true],
      [[], 'dd', true],
    ])(
      'when a target of yours stores %j of a project in %s: %s',
      async (outputs, folder, passes) => {
        const error = vi
          .spyOn(logger, 'error')
          .mockImplementation(() => undefined);
        const own = { productsPath: undefined, products: undefined };
        const context = {
          projectName: 'mac',
          projectGraph: { nodes: { mac: { data: { root: folder } } } },
        };
        const [success] = await build(own, { cache: true, outputs }, context);
        expect([success, error.mock.calls.length]).toEqual(
          passes ? [true, 0] : [false, 1],
        );
        if (!passes)
          expect(error.mock.lastCall?.[0]).toContain(
            'It uses Dyn.framework in',
          );
        const uncached = { cache: false, outputs };
        expect((await build(own, uncached, context))[0]).toBe(true);
      },
    );

    it("checks the folder that Nx fills in with a configuration's options", async () => {
      const error = vi
        .spyOn(logger, 'error')
        .mockImplementation(() => undefined);
      const own = { productsPath: undefined, products: undefined };
      const target = {
        cache: true,
        outputs: ['{options.derivedDataPath}'],
        options: { derivedDataPath: 'other' },
        configurations: { beta: { derivedDataPath: 'dd/.build' } },
      };
      expect((await build(own, target))[0]).toBe(false);
      expect(error.mock.lastCall?.[0]).toContain('It uses Dyn.framework in');
    });

    it.each<[string, string, string, TargetConfiguration, boolean]>([
      // Nx has outputs of its own for a target with one of these names.
      ['build', 'app', 'app/build', {}, false],
      ['build', 'app', 'app/dist', {}, false],
      ['build', 'app', 'app/public', {}, false],
      ['build', 'app', 'dist/app', {}, false],
      ['prepare', 'app', 'app/build', {}, false],
      ['build', '.', 'build', {}, false],
      ['build', 'app', 'app/out', {}, true],
      ['build-mac', 'app', 'app/build', {}, true],
      ['build', 'app', 'app/build', { outputs: [] }, true],
      ['build', 'app', 'app/build', { cache: false }, true],
    ])(
      'when %s in %s has no outputs and builds in %s, with %j: %s',
      async (targetName, folder, derivedDataPath, more, passes) => {
        const error = vi
          .spyOn(logger, 'error')
          .mockImplementation(() => undefined);
        const debug = `${derivedDataPath}/Build/Products/Debug`;
        await mkdir(join(root, debug, 'PackageFrameworks/Dyn.framework'), {
          recursive: true,
        });
        vi.stubEnv('PRODUCT', `${debug}/tool`);
        vi.stubEnv(
          'DATA',
          `${derivedDataPath}/Build/Intermediates.noindex/XCBuildData/a.xcbuilddata`,
        );
        const [success] = await build(
          { derivedDataPath, productsPath: undefined, products: undefined },
          { cache: true, ...more },
          {
            targetName,
            projectName: 'mac',
            projectGraph: { nodes: { mac: { data: { root: folder } } } },
          },
        );
        expect([success, error.mock.calls.length]).toEqual(
          passes ? [true, 0] : [false, 1],
        );
        if (!passes)
          expect(error.mock.lastCall?.[0]).toContain(
            'It uses Dyn.framework in',
          );
      },
    );

    it('says what to add, and where', async () => {
      const error = vi
        .spyOn(logger, 'error')
        .mockImplementation(() => undefined);
      const context = {
        projectName: 'mac',
        projectGraph: { nodes: { mac: { data: { root: 'apps/mac' } } } },
      };
      const snippet = async () => {
        await build({}, { cache: true }, context);
        return String(error.mock.lastCall?.[0]).split(
          'Turn caching off for this target, and build again. ',
        )[1];
      };
      const targets = { build: { cache: false } };
      const [does, json] = (await snippet()).split(':\n\n');
      expect(does).toBe('Create apps/mac/project.json');
      expect(JSON.parse(json)).toEqual({ name: 'mac', targets });
      await mkdir(join(root, 'apps/mac'), { recursive: true });
      await writeFile(join(root, 'apps/mac/project.json'), '{}');
      const [adds, setting] = (await snippet()).split(':\n\n');
      expect(adds).toBe('Add this to apps/mac/project.json');
      expect(JSON.parse(setting)).toEqual({ targets });
      // Someone turned caching on there.
      const own = { targets: { build: { cache: true } } };
      for (const [file, contents, expected] of [
        ['package.json', { nx: own }, { nx: { targets } }],
        ['project.json', own, { targets }],
      ] as const) {
        await writeFile(join(root, 'apps/mac', file), JSON.stringify(contents));
        const [changes, change] = (await snippet()).split(':\n\n');
        expect(changes).toBe(
          `Change \`cache\` to \`false\` in apps/mac/${file}`,
        );
        expect(JSON.parse(change)).toEqual(expected);
      }
    });
  });

  it("fails when Nx would put anything into Xcode's folder", async () => {
    vi.spyOn(logger, 'error').mockImplementation(() => undefined);
    const outputs = ['{options.derivedDataPath}/Build/Products'];
    const options = { derivedDataPath: 'dd/.build' };
    expect((await build({}, { outputs, options }))[0]).toBe(false);
  });
});
