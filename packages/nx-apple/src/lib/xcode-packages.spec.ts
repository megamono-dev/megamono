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
}
const FRAMEWORK = 'framework';

/** A project file with the parts that matter, as Xcode writes them. */
function project(targets: Record<string, Target>, more = ''): string {
  const objects: string[] = [];
  const list = (ids: string[]) =>
    `(\n${ids.map((id) => `\t\t\t\t${id} /* it's "${id}" */,\n`).join('')}\t\t\t)`;
  const add = (id: string, isa: string, body: string) => {
    objects.push(
      `\t\t${id} /* ${id} */ = {\n\t\t\tisa = ${isa};\n${body}\t\t};`,
    );
    return id;
  };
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
      `\t\t\tbuildPhases = ${list([`S${name}`, `L${name}`])};\n\t\t\tdependencies = ${list(dependencies)};\n\t\t\tname = "${name}";\n\t\t\tproductReference = R${name};\n\t\t\tproductType = "com.apple.product-type.${type}";\n`,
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

  // Also measured with Xcode 27.3, apart from the last three.
  it.each([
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
      false,
    ],
    ['targets that something decides', P.replace('["P"]', 'all'), false],
    ['no such library', 'products: []', false],
  ])('is a shared one with %s: %#', async (_, contents, isShared) => {
    const targets = { M: { uses: ['P'], links: ['K'] }, K };
    const source = project(targets, await declare('P', contents));
    expect(Boolean(reasons(source).M)).toBe(isShared);
  });

  it("isn't guessed for a package from a URL", () => {
    const targets = { M: { uses: ['P'], links: ['K'] }, K };
    const more =
      'RP = {isa = XCRemoteSwiftPackageReference; repositoryURL = "https://example.com/P"; };';
    expect(reasons(project(targets, more))).toEqual({});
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

  it("isn't guessed when a framework could be static", async () => {
    const targets = { M: { uses: ['P'], links: ['K'] }, K };
    const more =
      'B1 = {isa = XCBuildConfiguration; buildSettings = {MACH_O_TYPE = staticlib; }; name = Debug; };';
    const source = project(targets, more + (await declare('P', P)));
    expect(reasons(source)).toEqual({});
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
