import { packageVersion } from '../../../tools/package-version.mjs';
import { spawn } from 'node:child_process';
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  writeFile,
} from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

const releaseVersion = await packageVersion('@megamono/nx-apple');

const workspaceRoot = resolve(import.meta.dirname, '../../..');
const compatibility = JSON.parse(
  await readFile(
    resolve(workspaceRoot, 'packages/plugin/compatibility.json'),
    'utf8',
  ),
);

function run(command, args, options = {}) {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(command, args, {
      cwd: options.cwd ?? workspaceRoot,
      env: { ...process.env, ...options.env },
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    child.once('error', reject);
    child.once('exit', (code, signal) => {
      if (code === 0) {
        resolvePromise({ stdout, stderr });
        return;
      }
      reject(
        new Error(
          [
            `${command} ${args.join(' ')} exited ${
              code === null ? `after signal ${signal ?? 'unknown'}` : code
            }`,
            stdout.trim(),
            stderr.trim(),
          ]
            .filter(Boolean)
            .join('\n'),
        ),
      );
    });
  });
}

function availablePort() {
  return new Promise((resolvePromise, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (!address || typeof address === 'string') {
        server.close();
        reject(new Error('Unable to allocate a local-registry port.'));
        return;
      }
      server.close((error) => {
        if (error) reject(error);
        else resolvePromise(address.port);
      });
    });
  });
}

async function waitForRegistry(registry, child, log) {
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null)
      throw new Error(`Verdaccio exited before startup.\n${log()}`);
    try {
      const response = await fetch(registry);
      if (response.ok) return;
    } catch {
      // The registry has not bound its socket yet.
    }
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 100));
  }
  throw new Error(`Timed out waiting for Verdaccio at ${registry}.\n${log()}`);
}

/** A command-line tool that uses a dynamic library from a Swift package. */
const TOOL_PROJECT = `// !$*UTF8*$!
{
  archiveVersion = 1;
  objectVersion = 77;
  objects = {
    A01 = {isa = PBXProject; buildConfigurationList = A02; compatibilityVersion = "Xcode 16.0"; mainGroup = A04; packageReferences = (A08); productRefGroup = A05; targets = (A09); };
    A02 = {isa = XCConfigurationList; buildConfigurations = (A03); defaultConfigurationName = Debug; };
    A03 = {isa = XCBuildConfiguration; buildSettings = {ONLY_ACTIVE_ARCH = YES; SDKROOT = macosx; MACOSX_DEPLOYMENT_TARGET = 14.0; SWIFT_VERSION = 5.0; CODE_SIGN_STYLE = Manual; CODE_SIGN_IDENTITY = "-"; PRODUCT_NAME = "$(TARGET_NAME)"; }; name = Debug; };
    A04 = {isa = PBXGroup; children = (A06, A05); sourceTree = "<group>"; };
    A05 = {isa = PBXGroup; children = (A07); name = Products; sourceTree = "<group>"; };
    A06 = {isa = PBXFileSystemSynchronizedRootGroup; path = Sources; sourceTree = "<group>"; };
    A07 = {isa = PBXFileReference; explicitFileType = "compiled.mach-o.executable"; path = ProbeTool; sourceTree = BUILT_PRODUCTS_DIR; };
/* Begin XCLocalSwiftPackageReference section */
    A08 = {isa = XCLocalSwiftPackageReference; relativePath = ../../packages/dynamic; };
/* End XCLocalSwiftPackageReference section */
    A09 = {isa = PBXNativeTarget; buildConfigurationList = A02; buildPhases = (A10, A11); fileSystemSynchronizedGroups = (A06); name = ProbeTool; packageProductDependencies = (A12); productName = ProbeTool; productReference = A07; productType = "com.apple.product-type.tool"; };
    A10 = {isa = PBXSourcesBuildPhase; files = (); };
    A11 = {isa = PBXFrameworksBuildPhase; files = (A13); };
    A12 = {isa = XCSwiftPackageProductDependency; productName = ProbeDynamic; };
    A13 = {isa = PBXBuildFile; productRef = A12; };
  };
  rootObject = A01;
}
`;

async function writeFixture(root) {
  const files = {
    'package.json': `${JSON.stringify(
      {
        name: 'nx-apple-local-registry-fixture',
        private: true,
        devDependencies: {
          '@megamono/nx-apple': releaseVersion,
          nx: compatibility.scaffoldPackages['create-nx-workspace'],
        },
      },
      null,
      2,
    )}\n`,
    'nx.json': `${JSON.stringify(
      {
        $schema: './node_modules/nx/schemas/nx-schema.json',
        plugins: [
          {
            plugin: '@megamono/nx-apple',
            options: { scope: 'probe' },
          },
        ],
      },
      null,
      2,
    )}\n`,
    'packages/core/Package.swift': `// swift-tools-version: 6.0
import PackageDescription

let package = Package(
  name: "ProbeCore",
  products: [.library(name: "ProbeCore", targets: ["ProbeCore"])],
  targets: [
    .target(name: "ProbeCore"),
    .testTarget(name: "ProbeCoreTests", dependencies: ["ProbeCore"])
  ]
)
`,
    'packages/core/Sources/ProbeCore/ProbeCore.swift':
      'public func answer() -> Int { 42 }\n',
    'packages/core/Tests/ProbeCoreTests/ProbeCoreTests.swift': `import XCTest
@testable import ProbeCore

final class ProbeCoreTests: XCTestCase {
  func testAnswer() { XCTAssertEqual(answer(), 42) }
}
`,
    'apps/cli/Package.swift': `// swift-tools-version: 6.0
import PackageDescription

let package = Package(
  name: "ProbeApp",
  dependencies: [.package(path: "../../packages/core")],
  targets: [
    .target(
      name: "ProbeAppCore",
      dependencies: [.product(name: "ProbeCore", package: "core")]
    ),
    .executableTarget(name: "ProbeApp", dependencies: ["ProbeAppCore"]),
    .testTarget(name: "ProbeAppTests", dependencies: ["ProbeAppCore"])
  ]
)
`,
    'apps/cli/Sources/ProbeAppCore/ProbeAppCore.swift': `import ProbeCore

public func appAnswer() -> Int { answer() }
`,
    'apps/cli/Sources/ProbeApp/main.swift': `import ProbeAppCore

print(appAnswer())
`,
    'apps/cli/Tests/ProbeAppTests/ProbeAppTests.swift': `import XCTest
@testable import ProbeAppCore

final class ProbeAppTests: XCTestCase {
  func testAppAnswer() { XCTAssertEqual(appAnswer(), 42) }
}
`,
    'packages/dynamic/Package.swift': `// swift-tools-version: 6.0
import PackageDescription

let package = Package(
  name: "ProbeDynamic",
  products: [
    .library(name: "ProbeDynamic", type: .dynamic, targets: ["ProbeDynamic"])
  ],
  targets: [.target(name: "ProbeDynamic")]
)
`,
    'packages/dynamic/Sources/ProbeDynamic/ProbeDynamic.swift':
      'public func mark() -> String { "" }\n',
    'apps/tool/Sources/main.swift': 'import ProbeDynamic\nprint(mark())\n',
    'apps/tool/ProbeTool.xcodeproj/project.pbxproj': TOOL_PROJECT,
    'apps/tool/ProbeTool.xcodeproj/xcshareddata/xcschemes/ProbeTool.xcscheme': `<?xml version="1.0" encoding="UTF-8"?>
<Scheme version = "1.7">
  <BuildAction buildImplicitDependencies = "YES"><BuildActionEntries><BuildActionEntry buildForRunning = "YES">
    <BuildableReference BuildableIdentifier = "primary" BlueprintIdentifier = "A09" BuildableName = "ProbeTool" BlueprintName = "ProbeTool" ReferencedContainer = "container:ProbeTool.xcodeproj"/>
  </BuildActionEntry></BuildActionEntries></BuildAction>
</Scheme>
`,
  };
  for (const [path, content] of Object.entries(files)) {
    const absolutePath = resolve(root, path);
    await mkdir(dirname(absolutePath), { recursive: true });
    await writeFile(absolutePath, content, 'utf8');
  }
}

/** The versions in the products that Nx stores, apart from the tool's files. */
async function marksIn(folder, product) {
  const marks = new Set();
  for (const entry of await readdir(folder, {
    recursive: true,
    withFileTypes: true,
  })) {
    const path = join(entry.parentPath, entry.name);
    if (!entry.isFile() || path.includes('/.build/') || !product.test(path))
      continue;
    const source = await readFile(path, 'latin1');
    for (const [mark] of source.matchAll(/PROBE-V\d-that-is-not-inlined/g))
      marks.add(mark);
  }
  return [...marks];
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

const temporaryRoot = await mkdtemp(
  join(tmpdir(), 'megamono-nx-apple-registry-e2e-'),
);
const fixtureRoot = resolve(temporaryRoot, 'fixture');
const npmCache = resolve(temporaryRoot, 'npm-cache');
const npmConfig = resolve(temporaryRoot, 'npmrc');
const registryConfig = resolve(temporaryRoot, 'verdaccio.json');
const swiftCache = resolve(temporaryRoot, 'swift-module-cache');
const port = await availablePort();
const registry = `http://127.0.0.1:${port}`;
await mkdir(fixtureRoot, { recursive: true });
await writeFile(
  npmConfig,
  `registry=${registry}\n//127.0.0.1:${port}/:_authToken=local-e2e-token\n`,
  'utf8',
);
await writeFile(
  registryConfig,
  `${JSON.stringify(
    {
      storage: resolve(temporaryRoot, 'registry-storage'),
      uplinks: { npmjs: { url: 'https://registry.npmjs.org/' } },
      packages: {
        // Local packages must never fall through to their published npm versions.
        '@megamono/*': {
          access: '$all',
          publish: '$all',
          unpublish: '$all',
          proxy: [],
        },
        'create-megamono': {
          access: '$all',
          publish: '$all',
          unpublish: '$all',
          proxy: [],
        },
        '**': {
          access: '$all',
          publish: '$all',
          unpublish: '$all',
          proxy: 'npmjs',
        },
      },
      log: { type: 'stdout', format: 'pretty', level: 'warn' },
      publish: { allow_offline: true },
    },
    null,
    2,
  )}\n`,
  'utf8',
);

const verdaccio = spawn(
  process.execPath,
  [
    resolve(workspaceRoot, 'node_modules/verdaccio/bin/verdaccio'),
    '--config',
    registryConfig,
    '--listen',
    `127.0.0.1:${port}`,
  ],
  { cwd: workspaceRoot, shell: false, stdio: ['ignore', 'pipe', 'pipe'] },
);
let registryLog = '';
verdaccio.stdout.on('data', (chunk) => {
  registryLog += chunk;
});
verdaccio.stderr.on('data', (chunk) => {
  registryLog += chunk;
});

let succeeded = false;
try {
  await waitForRegistry(registry, verdaccio, () => registryLog);
  const npmEnvironment = {
    npm_config_cache: npmCache,
    npm_config_userconfig: npmConfig,
  };
  await run(
    'npm',
    [
      'publish',
      './packages/nx-apple',
      '--registry',
      registry,
      '--access',
      'public',
      '--provenance=false',
      '--tag=latest',
    ],
    { env: npmEnvironment },
  );
  await writeFixture(fixtureRoot);
  await run(
    'npm',
    ['install', '--registry', registry, '--audit=false', '--fund=false'],
    { cwd: fixtureRoot, env: npmEnvironment },
  );

  const nxEnvironment = {
    CODE_SIGNING_ALLOWED: 'NO',
    CLANG_MODULE_CACHE_PATH: swiftCache,
    SWIFTPM_MODULECACHE_OVERRIDE: swiftCache,
    NX_DAEMON: 'false',
  };
  await run(
    'npm',
    [
      'exec',
      'nx',
      '--',
      'generate',
      '@megamono/nx-apple:application',
      '--name=Acme Tools Apple',
      '--directory=apps/apple',
      '--displayName=Acme Tools',
      '--bundleIdentifier=com.acme-tools.apple',
      '--deploymentTarget=14.0',
      '--scope=probe',
      '--tags=platform:apple,scope:probe,type:app,visibility:internal',
      '--interactive=false',
      '--skipFormat',
    ],
    { cwd: fixtureRoot, env: nxEnvironment },
  );

  const generatedShow = await run(
    'npm',
    ['exec', 'nx', '--', 'show', 'project', 'acme-tools-apple', '--json'],
    { cwd: fixtureRoot, env: nxEnvironment },
  );
  const generatedProject = JSON.parse(generatedShow.stdout);
  assert(
    generatedProject.root === 'apps/apple',
    'Generated Xcode app project root is incorrect.',
  );
  assert(generatedProject.targets.build, 'Generated build target is missing.');
  assert(generatedProject.targets.test, 'Generated test target is missing.');
  assert(
    generatedProject.targets.archive,
    'Generated archive target is missing.',
  );
  assert(
    generatedProject.tags.includes('platform:apple') &&
      generatedProject.tags.includes('scope:probe'),
    'Generated Apple project tags are incomplete.',
  );
  assert(
    await readFile(
      resolve(
        fixtureRoot,
        'apps/apple/acme-tools-apple.xcodeproj/xcshareddata/xcschemes/acme-tools-apple.xcscheme',
      ),
      'utf8',
    ),
    'Generated shared scheme is missing.',
  );

  for (const target of ['build', 'test', 'archive']) {
    await run(
      'npm',
      [
        'exec',
        'nx',
        '--',
        'run',
        `acme-tools-apple:${target}`,
        '--output-style=static',
      ],
      { cwd: fixtureRoot, env: nxEnvironment },
    );
  }
  assert(
    await readFile(
      resolve(
        fixtureRoot,
        '.nx/apple/acme-tools-apple/acme-tools-apple.xcarchive/Info.plist',
      ),
      'utf8',
    ),
    'Generated Apple archive is missing.',
  );

  const show = await run(
    'npm',
    ['exec', 'nx', '--', 'show', 'project', 'ProbeApp', '--json'],
    { cwd: fixtureRoot, env: nxEnvironment },
  );
  const project = JSON.parse(show.stdout);
  assert(project.root === 'apps/cli', 'Swift app project root is incorrect.');
  assert(
    project.tags.includes('scope:probe'),
    'Configured scope tag is missing.',
  );
  assert(project.targets.build, 'Swift build target is missing.');
  assert(project.targets.test, 'Swift test target is missing.');
  assert(
    !project.targets.lint,
    'SwiftLint target was emitted without a config.',
  );
  assert(
    JSON.stringify(project.metadata?.['megamono:preflight']) ===
      JSON.stringify({
        diagnostics: [],
        requiredTools: [
          {
            executable: 'swift',
            reason: 'Swift package build and test targets',
          },
        ],
      }),
    'Packed plugin did not expose deterministic preflight metadata.',
  );

  await run(
    'npm',
    [
      'exec',
      'nx',
      '--',
      'run-many',
      '-t',
      'build,test',
      '--projects=ProbeCore,ProbeApp',
      '--output-style=static',
    ],
    { cwd: fixtureRoot, env: nxEnvironment },
  );

  // Going back to an older version and forward again. The older product comes
  // from the cache, and the next real build mustn't take it for its own.
  for (const { project, source, write, folder, product } of [
    {
      project: 'ProbeApp',
      source: 'apps/cli/Sources/ProbeApp/main.swift',
      write: (mark) => `print("${mark}")\n`,
      folder: '.nx/apple/ProbeApp',
      product: /\/debug\/ProbeApp$/i,
    },
    {
      project: 'acme-tools-apple',
      source: 'apps/apple/App/ContentView.swift',
      write: (mark) =>
        `import SwiftUI\nenum AppFeature { static let title = "Acme" }\nstruct ContentView: View { var body: some View { Text("${mark}") } }\n`,
      folder: '.nx/apple/acme-tools-apple',
      product: /\/Build\/Products\/Debug\/acme-tools-apple\.app\//,
    },
  ]) {
    const mark = (version) => `PROBE-V${version}-that-is-not-inlined`;
    for (const [step, version, comment, args, isCached] of [
      ['v1', 1, '', [], false],
      ['v2', 2, '', [], false],
      ['v1 again', 1, '', [], true],
      ['v2 with a comment', 2, '// edited\n', [], false],
      ['v1 again', 1, '', [], true],
      ['v2 without the cache', 2, '', ['--skip-nx-cache'], false],
    ]) {
      await writeFile(
        resolve(fixtureRoot, source),
        write(mark(version)) + comment,
        'utf8',
      );
      const { stdout } = await run(
        'npm',
        [
          ...['exec', 'nx', '--', 'run', `${project}:build`],
          ...['--output-style=static', ...args],
        ],
        { cwd: fixtureRoot, env: nxEnvironment },
      );
      assert(
        /local cache|existing outputs match/.test(stdout) === isCached,
        `${project}, ${step}: ${isCached ? 'not from' : 'from'} the cache.\n${stdout}`,
      );
      const found = await marksIn(resolve(fixtureRoot, folder), product);
      assert(
        found.length > 0 && found.every((entry) => entry === mark(version)),
        `${project}, ${step}: expected ${mark(version)} and built ${found.join(', ') || 'nothing'}.`,
      );
    }
  }

  // SwiftPM takes its configuration in several forms, and the older debug
  // product is still in the folder.
  await writeFile(
    resolve(fixtureRoot, 'apps/cli/Sources/ProbeApp/main.swift'),
    'print("PROBE-V3-that-is-not-inlined")\n',
    'utf8',
  );
  await run(
    'npm',
    [
      ...['exec', 'nx', '--', 'run', 'ProbeApp:build'],
      ...['--output-style=static', '--', '--configuration=release'],
    ],
    { cwd: fixtureRoot, env: nxEnvironment },
  );
  const released = await marksIn(
    resolve(fixtureRoot, '.nx/apple/ProbeApp'),
    /\/(?:debug|release)\/ProbeApp$/i,
  );
  assert(
    released.join() === 'PROBE-V3-that-is-not-inlined',
    `--configuration=release stored ${released.join(', ') || 'nothing'}.`,
  );

  // Xcode makes the tool load its library from the build folder, so a tool from
  // the cache would run with the library of a later build. It has to be built
  // every time, and be there after each build that passes.
  const tool = resolve(
    fixtureRoot,
    '.nx/apple/ProbeTool/Build/Products/Debug/ProbeTool',
  );
  const buildTool = async (version) => {
    await writeFile(
      resolve(
        fixtureRoot,
        'packages/dynamic/Sources/ProbeDynamic/ProbeDynamic.swift',
      ),
      `public func mark() -> String { "library ${version}" }\n`,
      'utf8',
    );
    await run(
      'npm',
      [
        ...['exec', 'nx', '--', 'run', 'ProbeTool:build'],
        '--output-style=static',
      ],
      { cwd: fixtureRoot, env: nxEnvironment },
    );
    const { stdout } = await run(tool, []);
    assert(
      stdout.trim() === `library ${version}`,
      `ProbeTool with library ${version} printed ${stdout}.`,
    );
  };
  for (const version of ['v1', 'v2', 'v1']) await buildTool(version);

  // With caching turned on all the same, the build stops and says what to do.
  const setBuild = (build) =>
    writeFile(
      resolve(fixtureRoot, 'apps/tool/project.json'),
      JSON.stringify({ name: 'ProbeTool', targets: { build } }),
      'utf8',
    );
  await setBuild({ cache: true, inputs: ['default'] });
  const refusal = await buildTool('v2').then(
    () => 'nothing, and passed',
    (error) => `${error.stdout ?? ''}${error.stderr ?? ''}${error.message}`,
  );
  assert(
    refusal.includes("Nx can't cache it. It uses ProbeDynamic.framework"),
    `A cached ProbeTool said ${refusal}.`,
  );
  await setBuild({ cache: false });
  await buildTool('v2');

  await run('npm', ['exec', 'nx', '--', 'graph', '--file=graph.json'], {
    cwd: fixtureRoot,
    env: nxEnvironment,
  });
  const graph = JSON.parse(
    await readFile(resolve(fixtureRoot, 'graph.json'), 'utf8'),
  );
  assert(
    graph.graph.dependencies.ProbeApp?.some(
      ({ target, type }) => target === 'ProbeCore' && type === 'static',
    ),
    'SwiftPM local dependency did not produce a static Nx edge.',
  );
  const affected = await run(
    'npm',
    [
      'exec',
      'nx',
      '--',
      'show',
      'projects',
      '--affected',
      '--files=packages/core/Sources/ProbeCore/ProbeCore.swift',
      '--json',
    ],
    { cwd: fixtureRoot, env: nxEnvironment },
  );
  assert(
    JSON.stringify(JSON.parse(affected.stdout).sort()) ===
      JSON.stringify(['ProbeApp', 'ProbeCore']),
    `Unexpected affected projects: ${affected.stdout.trim()}`,
  );
  const installedPlugin = JSON.parse(
    await readFile(
      resolve(fixtureRoot, 'node_modules/@megamono/nx-apple/package.json'),
      'utf8',
    ),
  );
  assert(
    installedPlugin.version === releaseVersion,
    'Fixture did not install the published Apple plugin.',
  );
  succeeded = true;
  process.stdout.write(
    'nx-apple local-registry e2e passed: packed generator build/test/archive, Swift targets, products after going back a version, a release build, a tool with a dynamic library, static edge, and affected propagation verified.\n',
  );
} finally {
  verdaccio.kill('SIGTERM');
  await new Promise((resolvePromise) => {
    if (verdaccio.exitCode !== null) resolvePromise();
    else verdaccio.once('exit', resolvePromise);
  });
  if (succeeded) await rm(temporaryRoot, { recursive: true, force: true });
  else
    process.stderr.write(
      `Retained failed e2e workspace for inspection: ${temporaryRoot}\n`,
    );
}
