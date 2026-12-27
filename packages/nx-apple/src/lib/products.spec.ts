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
  parsePbxProducts,
  parseSchemeProducts,
  swiftOutputs,
  xcodeOutputs,
} from './products';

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
      `${DATA}/Debug-*/*.app`,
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
      ['*.bundle', '*.dylib', '*.framework', 'PackageFrameworks', 'studioctl']
        .map((file) => [`${data}/Release/${file}`, `${data}/Release-*/${file}`])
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
    expect(outputs.includes('PackageFrameworks')).toBe(beside);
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
      `${DATA}/{options.configuration}-*/*.app`,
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
        ...['*.bundle', '*.dylib', 'PackageFrameworks'],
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
    const older = '{workspaceRoot}/.nx/apple/Kit/*/debug';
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
    expect(outputs.filter((path) => path.includes('/*/debug/'))).toEqual(
      files.map((file) => `{workspaceRoot}/scratch/*/debug/${file}`),
    );
  });
});
