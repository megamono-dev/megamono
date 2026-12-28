import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { packageLibraries } from './xcode-packages';

let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'nx-apple-packages-'));
});
afterEach(() => rm(root, { recursive: true, force: true }));

interface Target {
  type?: string;
  uses?: string[];
  links?: string[];
  needs?: string[];
  /** MACH_O_TYPE in each configuration. */
  kinds?: string[];
}
const FRAMEWORK = 'framework';

/** A project file with the parts that matter, as Xcode writes them. */
function project(
  targets: Record<string, Target>,
  more = '',
  projectKinds?: string[],
): string {
  const objects: string[] = [];
  const list = (ids: string[]) =>
    `(\n${ids.map((id) => `\t\t\t\t${id} /* it's "${id}" */,\n`).join('')}\t\t\t)`;
  const add = (id: string, isa: string, body: string) => {
    objects.push(
      `\t\t${id} /* ${id} */ = {\n\t\t\tisa = ${isa};\n${body}\t\t};`,
    );
    return id;
  };
  const configure = (id: string, kinds: string[] = ['', '']) => {
    const ids = kinds.map((kind, index) => {
      objects.push(
        `\t\tC${index}${id} /* Debug */ = {\n\t\t\tisa = XCBuildConfiguration;\n\t\t\tbuildSettings = {\n${kind && `\t\t\t\tMACH_O_TYPE = ${kind};\n`}\t\t\t\tPRODUCT_NAME = "$(TARGET_NAME)";\n\t\t\t};\n\t\t\tname = Debug;\n\t\t};`,
      );
      return `C${index}${id}`;
    });
    add(
      `CL${id}`,
      'XCConfigurationList',
      `\t\t\tbuildConfigurations = ${list(ids)};\n`,
    );
    return `\t\t\tbuildConfigurationList = CL${id} /* "${id}" */;\n`;
  };
  // As Xcode nests them.
  const attributes =
    '\t\t\tattributes = {\n\t\t\t\tLastUpgradeCheck = 2700;\n\t\t\t\tTargetAttributes = {\n\t\t\t\t\tTM = {\n\t\t\t\t\t\tCreatedOnToolsVersion = 27.3;\n\t\t\t\t\t};\n\t\t\t\t};\n\t\t\t};\n';
  add('Project', 'PBXProject', attributes + configure('Project', projectKinds));
  for (const [name, target] of Object.entries(targets)) {
    const { type = 'application', uses = [], links = [], needs = [] } = target;
    const files = [
      ...uses.map((library) => {
        const product = add(
          `P${name}${library}`,
          'XCSwiftPackageProductDependency',
          `\t\t\tproductName = ${library};\n`,
        );
        objects.push(
          `\t\tF${name}${library} = {isa = PBXBuildFile; productRef = ${product} /* ${library} */; };`,
        );
        return `F${name}${library}`;
      }),
      ...links.map((other) => {
        objects.push(
          `\t\tF${name}${other} = {isa = PBXBuildFile; fileRef = R${other}; settings = {ATTRIBUTES = (Weak, ); }; };`,
        );
        return `F${name}${other}`;
      }),
    ];
    add(
      `L${name}`,
      'PBXFrameworksBuildPhase',
      `\t\t\tfiles = ${list(files)};\n`,
    );
    const dependencies = needs.map((other) =>
      add(
        `D${name}${other}`,
        'PBXTargetDependency',
        `\t\t\ttarget = T${other} /* ${other} */;\n`,
      ),
    );
    add(
      `T${name}`,
      'PBXNativeTarget',
      `${configure(name, target.kinds)}\t\t\tbuildPhases = ${list([`S${name}`, `L${name}`])};\n\t\t\tdependencies = ${list(dependencies)};\n\t\t\tname = "${name}";\n\t\t\tproductReference = R${name};\n\t\t\tproductType = "com.apple.product-type.${type}";\n`,
    );
  }
  return `// !$*UTF8*$!\n{\n\tobjects = {\n${objects.join('\n')}\n${more}\n\t};\n}\n`;
}
const reasons = (source: string, schemes = {}) =>
  packageLibraries(root, source, schemes);
/** Writes a local package, and returns what the project says about it. */
const declare = async (name: string, contents: string) => {
  const file = join(root, 'packages', name, 'Package.swift');
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, `let p = Package(${contents})`);
  return `R${name} = {isa = XCLocalSwiftPackageReference; relativePath = "packages/${name}"; };`;
};
const P =
  'products: [.library(name: "P", targets: ["P"])], targets: [.target(name: "P")]';
const K = { type: FRAMEWORK, uses: ['P'] };

describe('a package library that Xcode keeps in its build folder', () => {
  // Each one is what Xcode 27.3 does with the same targets.
  it.each<[string, Record<string, Target>, boolean]>([
    ['a framework it links', { M: { uses: ['P'], links: ['K'] }, K }, true],
    [
      'a dynamic library it links',
      {
        M: { uses: ['P'], links: ['K'] },
        K: { ...K, type: 'library.dynamic' },
      },
      true,
    ],
    [
      'two frameworks it links',
      { M: { links: ['K', 'L'] }, K, L: { ...K } },
      true,
    ],
    [
      'an extension and a framework that one links',
      {
        M: { needs: ['X'] },
        K,
        X: { type: 'app-extension', uses: ['P'], links: ['K'] },
      },
      true,
    ],
    [
      'nothing, when its framework shares it with another',
      {
        M: { links: ['K'] },
        K: { ...K, links: ['L'] },
        L: { ...K },
      },
      true,
    ],
    [
      'an extension',
      {
        M: { uses: ['P'], needs: ['X'] },
        X: { type: 'app-extension', uses: ['P'] },
      },
      false,
    ],
    [
      'a framework that it only needs',
      { M: { uses: ['P'], needs: ['K'] }, K },
      false,
    ],
    [
      'a framework that its framework links',
      {
        M: { uses: ['P'], links: ['K'] },
        K: { type: FRAMEWORK, links: ['L'] },
        L: { ...K },
      },
      false,
    ],
    [
      'a static library it links',
      {
        M: { uses: ['P'], links: ['K'] },
        K: { ...K, type: 'library.static' },
      },
      false,
    ],
    ['nothing else', { M: { links: ['K'] }, K }, false],
    ['an app of its own', { M: { uses: ['P'] }, N: { uses: ['P'] } }, false],
  ])(
    'is one that a target shares with %s: %#',
    async (_, targets, isShared) => {
      const found = reasons(project(targets, await declare('P', P)), {
        Beta: ['TM'],
        Other: ['gone'],
      });
      expect(Boolean(found.M)).toBe(isShared);
      expect(found.Beta).toBe(found.M);
      expect(found.Other).toBeUndefined();
      if (isShared) expect(found.M).toMatch(/both use the package library P,/);
    },
  );

  const MAYBE =
    'keeps in its build folder, unless its package only has a prebuilt framework. If so, set `"cache": true` on this target to cache it';

  // Also measured with Xcode 27.3, apart from the ones that nobody can tell.
  it.each<[string, string, boolean | string]>([
    ['its own code', P, true],
    [
      'its own code around a binary framework',
      'products: [.library(name: "P", targets: ["P", "B"])], targets: [.target(name: "P", dependencies: ["B"]), .binaryTarget(name: "B", path: "B.xcframework")]',
      true,
    ],
    [
      'only a binary framework',
      'products: [.library(name: "P", targets: ["P"])], targets: [.binaryTarget(name: "P", path: "P.xcframework")]',
      false,
    ],
    [
      '`type: .static`',
      P.replace('"P", targets', '"P", type: .static, targets'),
      false,
    ],
    [
      'a type that something decides',
      P.replace('"P", targets', '"P", type: linking, targets'),
      MAYBE,
    ],
    ['targets that something decides', P.replace('["P"]', 'all'), MAYBE],
    [
      'targets that something adds to',
      'products: [.library(name: "P", targets: ["B"] + more)], targets: [.binaryTarget(name: "B", path: "B.xcframework")]',
      MAYBE,
    ],
    [
      'a target that something makes',
      P.replace('.target(name: "P")', 'target("P")'),
      MAYBE,
    ],
    ['no such library', 'products: []', MAYBE],
  ])('is a shared one with %s: %#', async (_, contents, isShared) => {
    const targets = { M: { uses: ['P'], links: ['K'] }, K };
    const source = project(targets, await declare('P', contents));
    expect(reasons(source).M).toEqual(
      isShared
        ? expect.stringMatching(
            isShared === MAYBE ? /set `"cache": true` on/ : /build folder$/,
          )
        : undefined,
    );
    if (isShared === MAYBE) expect(reasons(source).M).toContain(MAYBE);
  });

  it('could be one when the package comes from a URL', () => {
    const targets = { M: { uses: ['P'], links: ['K'] }, K };
    const more =
      'RP = {isa = XCRemoteSwiftPackageReference; repositoryURL = "https://example.com/P"; };';
    expect(reasons(project(targets, more))).toEqual({
      M: `M and K both use the package library P, which Xcode then ${MAYBE}`,
    });
    // With nothing to share it with, only the build can tell.
    expect(reasons(project({ M: { uses: ['P'] } }, more))).toEqual({});
  });

  it('names a library that certainly is one first', async () => {
    const uses = ['Remote', 'P'];
    const targets = { M: { uses, links: ['K'] }, K: { ...K, uses } };
    expect(reasons(project(targets, await declare('P', P))).M).toMatch(
      /library P, .* folder$/,
    );
  });

  it('is found when the ids have quotes', async () => {
    const targets = { M: { uses: ['P'], links: ['K'] }, K };
    const source = project(targets, await declare('P', P));
    expect(
      reasons(source.replace(/\b[A-Z]\w+(?= (?:\/\*.*?\*\/ )?= \{)/g, '"$&"')),
    ).toEqual(reasons(source));
  });

  it('goes by what a scheme builds, whatever its name is', async () => {
    const targets = { M: { uses: ['P'], links: ['K'] }, K, N: {} };
    const source = project(targets, await declare('P', P));
    expect(reasons(source, { M: ['TN'], N: ['TM'] })).toEqual({
      N: expect.stringContaining('M and K both use'),
    });
  });

  it('depends on whether the framework is static', async () => {
    const local = await declare('P', P);
    const reason = (kinds?: string[], inProject?: string[]) =>
      reasons(
        project(
          { M: { uses: ['P'], links: ['K'] }, K: { ...K, kinds } },
          local,
          inProject,
        ),
      ).M;
    const maybe = expect.stringContaining('unless one of them is static. If');
    expect(reason(['staticlib', '"staticlib"'])).toBeUndefined();
    expect(reason(['mh_dylib', 'mh_dylib'])).toMatch(/build folder$/);
    expect(reason(['staticlib', 'mh_dylib'])).toEqual(maybe);
    expect(reason(undefined, ['staticlib', ''])).toEqual(maybe);
  });

  it('is one that a local package makes dynamic', async () => {
    const more = [
      await declare('Dyn', '.library(\n name: "Dyn",\n type: .dynamic, '),
      await declare('Stat', '.library(name: "Stat", type: .static, '),
      await declare('Old', '/* .library(name: "Old", type: .dynamic, */ '),
      'RGone = {isa = XCLocalSwiftPackageReference; relativePath = gone; };',
    ].join('\n');
    const targets = {
      App: { needs: ['X'] },
      X: { type: 'app-extension', uses: ['Dyn'] },
      Plain: { uses: ['Stat', 'Old', 'Remote'] },
    };
    const because =
      'X uses the dynamic package library Dyn, which Xcode keeps in its build folder';
    expect(reasons(project(targets, more))).toEqual({
      App: because,
      X: because,
    });
  });

  it('is nothing for a file that it cannot read', () => {
    expect(reasons('')).toEqual({});
    expect(
      reasons('{ objects = { T1 = {isa = PBXNativeTarget; }; }; }'),
    ).toEqual({});
  });
});
