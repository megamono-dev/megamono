import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  collectAppleManifests,
  projectsFromAppleManifests,
  type ApplePluginOptions,
  type SwiftPackageDump,
} from './apple';
import {
  movesProducts,
  parsePbxProducts,
  parseSchemeProducts,
  swiftOutputs,
  xcodeOutputs,
} from './products';
import { forConfiguration } from './publish';

const reference = (path: string, tree = 'BUILT_PRODUCTS_DIR') =>
  `AA /* x */ = {isa = PBXFileReference; explicitFileType = "x"; path = ${path}; sourceTree = ${tree}; };`;
const PROJECT = `// !$*UTF8*$!
{
/* Begin PBXFileReference section */
${reference('Studio.app')}
${reference('"Studio Kit.framework"')}
${reference('studioctl')}
${reference('StudioTests.xctest')}
${reference('Sources/App.swift', '"<group>"')}
/* End PBXFileReference section */
BB = {isa = PBXProject; };
}
`;
const scheme = (built: string, tested = 'StudioTests.xctest') => `<Scheme>
  <BuildAction><BuildActionEntries><BuildActionEntry>
    <BuildableReference BuildableName = "${built}" BlueprintName = "x"/>
  </BuildActionEntry></BuildActionEntries></BuildAction>
  <TestAction><Testables><TestableReference>
    <BuildableReference BuildableName = "${tested}"/>
  </TestableReference></Testables></TestAction>
</Scheme>
`;
const DATA = '{workspaceRoot}/.nx/apple/Studio/Build/Products';
const SDKS =
  '{iphoneos,iphonesimulator,appletvos,appletvsimulator,watchos,watchsimulator,xros,xrsimulator,maccatalyst,driverkit}';

const folders: string[] = [];
// Nothing here starts a tool. If that changes, it still can't use yours.
beforeAll(async () => {
  const home = await mkdtemp(join(tmpdir(), 'nx-apple-home-'));
  folders.push(home);
  for (const name of [
    ...['HOME', 'USERPROFILE', 'CFFIXED_USER_HOME', 'CARGO_HOME'],
    ...['NX_CACHE_DIRECTORY', 'NX_WORKSPACE_DATA_DIRECTORY'],
  ])
    vi.stubEnv(name, home);
});
afterAll(async () => {
  vi.unstubAllEnvs();
  for (const folder of folders)
    await rm(folder, { recursive: true, force: true });
});

async function infer(
  files: Record<string, string>,
  manifests: string[],
  options: ApplePluginOptions = {},
  dump: SwiftPackageDump = { name: 'x' },
) {
  const root = await mkdtemp(join(tmpdir(), 'nx-apple-products-'));
  folders.push(root);
  for (const [path, source] of Object.entries(files)) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), source);
  }
  const { records } = await collectAppleManifests(
    manifests,
    root,
    async () => dump,
  );
  const [[, { projects }]] = projectsFromAppleManifests(records, root, options);
  return Object.values(projects)[0].targets ?? {};
}

const studio = {
  'app/Studio.xcodeproj/project.pbxproj': PROJECT,
  'app/Studio.xcodeproj/xcshareddata/xcschemes/Studio.xcscheme':
    scheme('Studio.app'),
};
const manifest = 'app/Studio.xcodeproj/project.pbxproj';

describe('what an Xcode build stores', () => {
  it('is the app that the scheme builds, and not DerivedData', async () => {
    const targets = await infer(studio, [manifest]);
    expect(targets.build.outputs).toEqual([
      `${DATA}/Debug/*.app`,
      `${DATA}/Debug-${SDKS}/*.app`,
    ]);
    expect(targets.build.cache).toBe(true);
    expect(targets.archive.outputs).toEqual([
      '{workspaceRoot}/.nx/apple/Studio/Studio.xcarchive',
    ]);
  });

  it('is the right product for named targets, and nothing for a test', async () => {
    const targets = await infer(
      {
        ...studio,
        'app/Studio.xcodeproj/xcshareddata/xcschemes/ctl.xcscheme':
          scheme('studioctl'),
      },
      [manifest],
      {
        targets: {
          'build-ctl': {
            action: 'build',
            scheme: 'ctl',
            configuration: 'Release',
          },
          'test-ctl': { action: 'test', scheme: 'ctl' },
        },
      },
    );
    const data = `{workspaceRoot}/.nx/apple/Studio/build-ctl/Build/Products`;
    // The tool crashes without the bundles and frameworks beside it.
    expect(targets['build-ctl'].outputs).toEqual(
      ['*.bundle', '*.dylib', '*.framework', 'studioctl']
        .map((file) => [
          `${data}/Release/${file}`,
          `${data}/Release-${SDKS}/${file}`,
        ])
        .flat(),
    );
    expect(targets['test-ctl']).not.toHaveProperty('outputs');
  });

  it.each([
    [['Studio.app', 'studioctl'], true],
    [['libShared.dylib'], true],
    [['studio.ctl'], true],
    [['Studio.app', 'Kit.framework', 'libS.a', 'Share.appex'], false],
  ])('adds what a tool needs for a scheme with %j: %s', (names, beside) => {
    const outputs = xcodeOutputs(
      'dd',
      'Debug',
      { schemes: { x: names }, all: [] },
      'x',
    ).map((path) => path.split('/').at(-1));
    expect(outputs.includes('*.bundle')).toBe(beside);
    if (names[0] === 'Studio.app') expect(outputs).toContain('*.app');
  });

  it('follows the configuration of an app with known platforms', async () => {
    const files = {
      ...studio,
      'app/megamono.apple.json': JSON.stringify({
        schemaVersion: 1,
        platforms: ['ios'],
        targetLayout: 'multiplatform',
        deviceFamily: 'universal',
        deploymentTargets: { ios: '17.0' },
        schemes: { ios: 'Studio' },
      }),
    };
    expect((await infer(files, [manifest])).build.outputs).toEqual([
      `${DATA}/{options.configuration}/*.app`,
      `${DATA}/{options.configuration}-${SDKS}/*.app`,
    ]);
    // Nx would read these brackets as part of a pattern.
    const { build } = await infer(files, [manifest], {
      configuration: 'Debug (QA)',
    });
    expect(build.outputs?.[0]).toBe(`${DATA}/Debug ?QA?/*.app`);
  });

  it('finds the schemes and products of the projects in a workspace', async () => {
    const files = {
      ...studio,
      'app/All.xcworkspace/contents.xcworkspacedata':
        '<Workspace><FileRef location = "group:Studio.xcodeproj"/></Workspace>',
    };
    const outputs = async (name: string) =>
      (
        await infer(files, ['app/All.xcworkspace/contents.xcworkspacedata'], {
          scheme: name,
        })
      ).build.outputs?.map((path) => path.split('/').at(-1));
    expect(await outputs('Studio')).toEqual(['*.app', '*.app']);
    // Without the scheme's file, it's all that the projects can build.
    expect(new Set(await outputs('Unshared'))).toEqual(
      new Set([
        ...['*.app', '*.framework', 'studioctl'],
        ...['*.bundle', '*.dylib'],
      ]),
    );
  });

  it('never stores nothing for a project it cannot read', () => {
    for (const products of [undefined, { schemes: {}, all: [] }])
      expect(xcodeOutputs('dd', 'Debug', products, 'x')).toContain(
        '{workspaceRoot}/dd/Build/Products/Debug/*.app',
      );
  });
});

describe('the folder a tool builds in', () => {
  const platforms = {
    'app/megamono.apple.json': JSON.stringify({
      schemaVersion: 1,
      platforms: ['ios', 'macos'],
      targetLayout: 'multiplatform',
      deviceFamily: 'universal',
      deploymentTargets: { ios: '17.0', macos: '14.0' },
      schemes: { ios: 'Studio', macos: 'Studio' },
    }),
  };
  const named = {
    targets: {
      'build-qa': { action: 'build', scheme: 'Studio', configuration: 'Q*A' },
      'test-qa': { action: 'test', scheme: 'Studio' },
      'archive-qa': { action: 'archive', scheme: 'Studio' },
    },
  } satisfies ApplePluginOptions;

  it.each([
    ['a Swift package', { 'kit/Package.swift': '' }, 'kit/Package.swift', {}],
    ['an Xcode project', studio, manifest, named],
    [
      'an app with known platforms',
      { ...studio, ...platforms },
      manifest,
      named,
    ],
  ])(
    'is apart from what Nx stores for %s',
    async (_, sources, file, options) => {
      const targets = await infer(sources, [file], options);
      const run = Object.entries(targets).filter(([name]) => name !== 'lint');
      expect(run.length).toBeGreaterThan(1);
      const outputs = run.flatMap(([, target]) => target.outputs ?? []);
      for (const [name, { options, outputs: own }] of run) {
        const words = [
          ...String(options.command ?? '').matchAll(/'([^']*)'/g),
        ].map(([, word]) => word);
        const flag = words.findIndex((word) =>
          ['-derivedDataPath', '--scratch-path'].includes(word),
        );
        const folder = options.command
          ? words[flag + 1]
          : options.derivedDataPath;
        expect(folder, name).toMatch(/\/\.build$/);
        // Nx must never put anything where a tool builds.
        for (const output of outputs)
          expect(`${output}/`, name).not.toContain(`/${folder}/`);
        const products = options.products;
        if (/^build/.test(name))
          expect(options.productsPath ?? products.to, name).toBe(
            folder.replace(/\/\.build$/, ''),
          );
        else expect(products, name).toBeUndefined();
        if (/^build/.test(name) && options.command) {
          expect(products.from).toBe(folder);
          // The same files that Nx stores, though Nx can't name a * itself.
          const stored = ['debug', 'release'].flatMap((configuration) =>
            forConfiguration(products.files, configuration).map(
              (path) =>
                `{workspaceRoot}/${products.to}/${path.replace(/\[.\]/g, '?')}`,
            ),
          );
          expect(new Set(stored)).toEqual(new Set(own));
        }
      }
    },
  );

  it('is one for each project when several share derivedDataPath', async () => {
    const root = await mkdtemp(join(tmpdir(), 'nx-apple-products-'));
    folders.push(root);
    const paths = ['One', 'Two'].map(
      (name) => `${name}/${name}.xcodeproj/project.pbxproj`,
    );
    for (const path of paths) {
      const folder = dirname(join(root, path));
      await mkdir(join(folder, 'xcshareddata/xcschemes'), { recursive: true });
      await writeFile(join(root, path), PROJECT);
      await writeFile(
        join(folder, 'xcshareddata/xcschemes/App.xcscheme'),
        scheme('App.app'),
      );
    }
    const { records } = await collectAppleManifests(paths, root);
    const folderOf = (all: typeof records, isAlone?: boolean) =>
      projectsFromAppleManifests(
        all,
        root,
        { derivedDataPath: 'out' },
        isAlone,
      ).map(
        ([, { projects }]) =>
          Object.values(projects)[0].targets?.build.options.products.to,
      );
    expect(folderOf(records)).toEqual(['out/One', 'out/Two']);
    expect(folderOf(records.slice(0, 1))).toEqual(['out']);
    expect(folderOf(records.slice(0, 1), false)).toEqual(['out/One']);
  });

  it('skips a product name that is empty or a path', () => {
    const outputs = (names: string[]) =>
      xcodeOutputs('dd', 'Debug', { schemes: { x: names }, all: [] }, 'x');
    expect(outputs(['', ' ', '..', '../A.app', 'tool'])).toEqual(
      outputs(['tool']),
    );
    expect(
      swiftOutputs('s', { executables: ['', 'a/b'], staticLibraries: [] }),
    ).toEqual(swiftOutputs('s', { executables: [], staticLibraries: [] }));
  });
});

describe('products that nobody can find', () => {
  it.each([
    [['-derivedDataPath', 'x'], '-derivedDataPath'],
    [['-quiet', 'SYMROOT=/tmp/x'], 'SYMROOT'],
    [['-xcconfig', 'a.xcconfig'], '-xcconfig'],
    [['-quiet', 'clean', 'OTHER_FLAGS=-DSYMROOT', '-c', 'release'], undefined],
  ])('are moved by %j: %s', (args, moved) => {
    expect(movesProducts(args)).toBe(moved);
  });

  const isCached = async (
    files: Record<string, string> = {},
    options: ApplePluginOptions = {},
    targetDefaults?: Record<string, object>,
  ) => {
    const root = await mkdtemp(join(tmpdir(), 'nx-apple-products-'));
    folders.push(root);
    for (const [path, source] of Object.entries({ ...studio, ...files })) {
      await mkdir(dirname(join(root, path)), { recursive: true });
      await writeFile(join(root, path), source);
    }
    const { records } = await collectAppleManifests([manifest], root);
    const [[, { projects }]] = projectsFromAppleManifests(
      records,
      root,
      options,
      true,
      targetDefaults,
    );
    return Object.fromEntries(
      Object.entries(Object.values(projects)[0].targets ?? {}).map(
        ([name, target]) => {
          // `cache: true` in targetDefaults would win over the plugin's false.
          const isNew = JSON.stringify(target.inputs).includes('timeOrigin');
          expect(isNew).toBe(!target.cache);
          return [name, target.cache || target.metadata?.description];
        },
      ),
    );
  };
  const ALL = { build: true, test: true, archive: true };

  it("aren't cached because of an argument or a build setting", async () => {
    expect(await isCached()).toEqual(ALL);
    expect(
      await isCached({}, { xcodebuildArgs: { build: ['SYMROOT=x'] } }),
    ).toEqual({
      ...ALL,
      build:
        'Build Xcode scheme Studio. Not cached: SYMROOT decides where its products are.',
    });
    expect(
      await isCached(
        {},
        {
          targets: Object.fromEntries(
            (['build', 'test', 'archive'] as const).map((action) => [
              `${action}-qa`,
              {
                scheme: 'Studio',
                action,
                xcodebuildArgs: ['SYMROOT=x'],
              },
            ]),
          ),
        },
      ),
    ).toEqual({
      ...ALL,
      'build-qa': expect.stringContaining('SYMROOT'),
      // It only stores that it passed.
      'test-qa': true,
      'archive-qa': expect.stringContaining('SYMROOT'),
    });
    const inProject = PROJECT.replace(
      'BB =',
      'CONFIGURATION_BUILD_DIR = x; BB =',
    );
    expect(
      await isCached({ [Object.keys(studio)[0]]: inProject }),
    ).toMatchObject({
      build: expect.stringContaining('CONFIGURATION_BUILD_DIR'),
      archive: true,
    });
  });

  it.each([
    [{ options: { command: 'make' } }, 'project.json sets `command` for it'],
    [{ options: { args: '-derivedDataPath x' } }, '`-derivedDataPath`'],
    [{ configurations: { qa: { cwd: 'x' } } }, '`cwd`'],
    [{ options: { args: ['-quiet'] }, dependsOn: ['x'] }, undefined],
    [{ outputs: ['{projectRoot}/x'] }, 'the `outputs` in project.json'],
    [{ outputs: ['{projectRoot}/x', '...'] }, undefined],
    [{ outputs: ['{workspaceRoot}/.nx/apple'] }, undefined],
    [{ outputs: ['{workspaceRoot}/.nx/app'] }, 'leave out what it builds'],
    [{ executor: 'nx:noop', options: { command: 'x' } }, undefined],
  ])("aren't cached because of a project's own %j: %s", async (build, why) => {
    const file = { 'app/project.json': JSON.stringify({ targets: { build } }) };
    expect(await isCached(file)).toEqual({
      ...ALL,
      build: why ? expect.stringContaining(why) : true,
    });
  });

  it('are stored after all when project.json says where they are', async () => {
    const outputs = ['{projectRoot}/dist'];
    const products = ['{workspaceRoot}/.nx/apple/Studio/Build/Products'];
    const own = (build: object) => ({
      'app/project.json': JSON.stringify({ targets: { build } }),
    });
    for (const [files, why] of [
      [{}, 'nx.json'],
      [own({ outputs: products }), undefined],
      // `...` stands for the ones in nx.json here.
      [own({ outputs: ['...', '{projectRoot}/x'] }), 'project.json'],
      [
        {
          ...own({ outputs: products }),
          'app/package.json': JSON.stringify({
            nx: { targets: { build: { outputs } } },
          }),
        },
        undefined,
      ],
    ] as const)
      expect((await isCached(files, {}, { build: { outputs } })).build).toEqual(
        why ? expect.stringContaining(`\`outputs\` in ${why}`) : true,
      );
  });

  it('counts only the entry of targetDefaults that Nx uses', async () => {
    const own = { options: { command: 'make' } };
    const cached = async (defaults: Record<string, object>) =>
      (await isCached({}, {}, defaults)).build === true;
    expect(await cached({ 'e2e-ci--**/*': own, 'deploy-*': own })).toBe(true);
    expect(await cached({ 'b*': own, build: {} })).toBe(true);
    expect(await cached({ 'b*': own, 'bui*': {} })).toBe(true);
    expect(await cached({ 'b*': {}, 'bui*': own })).toBe(false);
    // The filter can leave this project out, and then the next key counts.
    expect(await cached({ 'b*': own, build: [{ filter: {} }] })).toBe(false);
  });

  it("aren't cached when the scheme's app needs a library in Xcode's folder", async () => {
    const linked = (id: string, name: string, more = '') =>
      `L${id} = {isa = PBXFrameworksBuildPhase; files = (F${id}${more}); };
      F${id} = {isa = PBXBuildFile; productRef = P${id}; };
      P${id} = {isa = XCSwiftPackageProductDependency; productName = Shared; };
      T${id} = {isa = PBXNativeTarget; buildPhases = (L${id}); name = ${name}; productReference = R${id};`;
    const shared = PROJECT.replace(
      'BB =',
      `S1 = {isa = XCLocalSwiftPackageReference; relativePath = Shared; };
      ${linked('1', 'App', ', K1')} productType = "com.apple.product-type.application"; };
      K1 = {isa = PBXBuildFile; fileRef = R2; };
      ${linked('2', 'Kit')} productType = "com.apple.product-type.framework"; };
      BB =`,
    );
    const schemes = 'app/Studio.xcodeproj/xcshareddata/xcschemes';
    const entry = (id: string, running = 'YES') =>
      `<BuildActionEntry buildForTesting = "YES" buildForRunning = "${running}"><BuildableReference BlueprintIdentifier = "${id}" BuildableName = "Studio.app"/></BuildActionEntry>`;
    const builds = (...entries: string[]) =>
      `<Scheme><BuildAction>${entries.join('')}</BuildAction></Scheme>`;
    const files = {
      [Object.keys(studio)[0]]: shared,
      'app/Shared/Package.swift':
        '.library(name: "Shared", targets: ["Shared"]) .target(name: "Shared")',
      [`${schemes}/Studio.xcscheme`]: builds(entry('T2', 'NO'), entry('T1')),
      // Xcode only builds the app for its tests here.
      [`${schemes}/Alone.xcscheme`]: builds(entry('T1', 'NO'), entry('T2')),
    };
    const named = (scheme: string) => ({ action: 'build' as const, scheme });
    const options = {
      scheme: 'Studio',
      targets: { alone: named('Alone'), again: named('Studio') },
    };
    const because = expect.stringContaining(
      'Not cached: App and Kit both use the package library Shared',
    );
    expect(await isCached(files, options)).toEqual({
      ...ALL,
      build: because,
      alone: true,
      again: because,
    });
    // Then the build decides, with what Xcode really made.
    const cached = (cache: boolean) =>
      JSON.stringify({ targets: { build: { cache } } });
    const inPackage = `{"nx":${cached(true)}}`;
    for (const [own, isOn] of [
      [{ 'app/project.json': cached(true) }, true],
      [{ 'app/package.json': inPackage }, true],
      [
        {
          'app/project.json': '{"targets":{"build":{}}}',
          'app/package.json': inPackage,
        },
        true,
      ],
      [{ 'app/project.json': cached(false) }, false],
      [
        { 'app/project.json': cached(false), 'app/package.json': inPackage },
        false,
      ],
    ] as const)
      expect(await isCached({ ...files, ...own }, options)).toEqual({
        ...ALL,
        build: isOn || because,
        alone: true,
        again: because,
      });
    // One setting for every project says nothing about this app.
    expect(
      (await isCached(files, options, { build: { cache: true } })).build,
    ).toEqual(because);
    // It can't change where the products are.
    expect(
      (
        await isCached(
          { ...files, 'app/project.json': cached(true) },
          { ...options, xcodebuildArgs: { build: ['SYMROOT=x'] } },
        )
      ).build,
    ).toContain('SYMROOT');
  });

  it("aren't copied after a command of your own for a Swift package", async () => {
    const unknown = async (build: object) => {
      const files = {
        'kit/Package.swift': '',
        'kit/project.json': JSON.stringify({ targets: { build } }),
      };
      const targets = await infer(files, ['kit/Package.swift']);
      return targets.build.options.products.unknown;
    };
    expect(await unknown({ options: { command: 'swift build' } })).toContain(
      'project.json sets `command`',
    );
    expect(await unknown({ options: { args: '-c release' } })).toBeUndefined();
    expect(await unknown({ options: { args: '--arch x' } })).toContain(
      '--arch',
    );
    expect(await unknown({ outputs: ['x'] })).toBeUndefined();
  });

  it("aren't cached because of targetDefaults", async () => {
    const own = { options: { command: 'make' } };
    for (const key of ['build', '@megamono/nx-apple:run', 'b*'])
      expect((await isCached({}, {}, { [key]: own })).build).toContain(
        'nx.json sets `command`',
      );
    expect(await isCached({}, {}, { deploy: own })).toEqual(ALL);
    const outputs = { cache: true, outputs: ['{projectRoot}/dist'] };
    expect((await isCached({}, {}, { build: outputs })).build).toContain(
      'the `outputs` in nx.json leave out what it builds',
    );
  });
});

describe('reading Xcode products', () => {
  it('takes them from the build action, without test bundles', () => {
    expect(parseSchemeProducts(scheme('R&amp;D.app', 'TestHost.app'))).toEqual([
      'R&D.app',
    ]);
    expect(parseSchemeProducts(scheme('Only.xctest'))).toEqual([]);
    expect(parseSchemeProducts('')).toEqual([]);
  });

  it('takes them from the built products of a project', () => {
    expect(parsePbxProducts(PROJECT)).toEqual([
      'Studio.app',
      'Studio Kit.framework',
      'studioctl',
    ]);
  });
});

describe('what a Swift package build stores', () => {
  it('is its products and what they need to run, not the scratch folder', async () => {
    const { build, test } = await infer(
      { 'kit/Package.swift': '' },
      ['kit/Package.swift'],
      {},
      {
        name: 'Kit',
        products: [
          { name: 'kitctl', targets: ['ctl'], type: { executable: null } },
          { name: 'Kit', targets: ['Kit'], type: { library: ['automatic'] } },
          { name: 'Dyn', targets: ['Dyn'], type: { library: ['dynamic'] } },
        ],
        targets: [
          { name: 'ctl', type: 'executable' },
          { name: 'demo', type: 'executable' },
          { name: 'Kit', type: 'regular' },
        ],
      },
    );
    const newer = '{workspaceRoot}/.nx/apple/Kit/out/Products/Debug';
    const older = '{workspaceRoot}/.nx/apple/Kit/*-*/debug';
    for (const folder of [newer, older])
      expect(build.outputs).toEqual(
        expect.arrayContaining(
          ['kitctl', 'demo'].map((file) => `${folder}/${file}`),
        ),
      );
    // kitctl is what the ctl target is called once it's built.
    expect(build.outputs).not.toContain(`${newer}/ctl`);
    expect(build.outputs).not.toContain('{workspaceRoot}/.nx/apple/Kit');
    expect(test).not.toHaveProperty('outputs');
  });

  it.each([
    ['darwin', ['tool', 'libS.a', '*.bundle', '*.framework', 'lib*.dylib']],
    ['linux', ['tool', 'libS.a', '*.resources', 'lib*.so']],
    ['win32', ['tool.exe', 'S.lib', '*.dll', '*.resources']],
  ])('uses the names on %s', (host, files) => {
    const outputs = swiftOutputs(
      'scratch',
      { executables: ['tool'], staticLibraries: ['S'] },
      host,
    );
    expect(outputs.filter((path) => path.includes('/*-*/debug/'))).toEqual(
      files.map((file) => `{workspaceRoot}/scratch/*-*/debug/${file}`),
    );
  });
});
