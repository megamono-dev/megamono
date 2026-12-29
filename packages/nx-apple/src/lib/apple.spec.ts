import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { DependencyType, type ProjectConfiguration } from '@nx/devkit';
import {
  collectAppleManifests,
  createNodes,
  dependenciesFromAppleManifests,
  parsePbxLocalPackagePaths,
  parseWorkspaceProjectPaths,
  projectsFromAppleManifests,
  swiftPackageDumpArguments,
  type AppleManifestRecord,
  type ApplePluginOptions,
  type SwiftPackageDumpRunner,
} from './apple';
import type { ProjectNotesMetadata } from './project-notes';

describe('Apple createNodes compatibility', () => {
  it('adapts the Nx 18/19 single-file createNodes contract', async () => {
    const workspaceRoot = await mkdtemp(resolve(tmpdir(), 'nx-apple-v1-node-'));
    const singleFileCallback = createNodes[1] as unknown as (
      configFile: string,
      options: Record<string, never>,
      context: { workspaceRoot: string },
    ) => Promise<{ projects: Record<string, ProjectConfiguration> }>;

    const result = await singleFileCallback(
      'missing/Package.swift',
      {},
      {
        workspaceRoot,
      },
    );

    expect(Array.isArray(result)).toBe(false);
    expect(result.projects.missing).toMatchObject({
      name: 'missing',
      root: 'missing',
      projectType: 'library',
    });
  }, 30_000);

  it('ignores an Xcode project internal workspace under the single-file contract', async () => {
    const workspaceRoot = await mkdtemp(
      resolve(tmpdir(), 'nx-apple-v1-internal-workspace-'),
    );
    const manifest =
      'apps/Quickzones/Quickzones.xcodeproj/project.xcworkspace/contents.xcworkspacedata';
    await mkdir(resolve(workspaceRoot, manifest, '..'), { recursive: true });
    await writeFile(
      resolve(workspaceRoot, manifest),
      '<Workspace version="1.0" />',
    );
    const singleFileCallback = createNodes[1] as unknown as (
      configFile: string,
      options: Record<string, never>,
      context: { workspaceRoot: string },
    ) => Promise<{ projects: Record<string, ProjectConfiguration> }>;

    await expect(
      singleFileCallback(manifest, {}, { workspaceRoot }),
    ).resolves.toEqual({ projects: {} });
  });
});

describe('Apple manifest parsers', () => {
  it('isolates SwiftPM caches and scratch output outside the repository', () => {
    expect(
      swiftPackageDumpArguments(
        '/workspace/Packages/Core',
        '/tmp/megamono-cache',
      ),
    ).toEqual([
      'package',
      '--cache-path',
      '/tmp/megamono-cache/cache',
      '--config-path',
      '/tmp/megamono-cache/config',
      '--security-path',
      '/tmp/megamono-cache/security',
      '--scratch-path',
      '/tmp/megamono-cache/scratch',
      'dump-package',
      '--package-path',
      '/workspace/Packages/Core',
    ]);
  });

  it('parses quoted and unquoted local Swift package references', () => {
    const source = `
/* Begin XCLocalSwiftPackageReference section */
  A = { isa = XCLocalSwiftPackageReference; relativePath = ../StudioKit; };
  B = { isa = XCLocalSwiftPackageReference; relativePath = "../Shared Packages/Core"; };
/* End XCLocalSwiftPackageReference section */
`;
    expect(parsePbxLocalPackagePaths(source)).toEqual([
      '../Shared Packages/Core',
      '../StudioKit',
    ]);
  });

  it('parses only Xcode project references from workspace XML', () => {
    expect(
      parseWorkspaceProjectPaths(`
<Workspace version="1.0">
  <FileRef location="group:Apps/Studio.xcodeproj" />
  <FileRef location="container:Apps/Memo.xcodeproj" />
  <FileRef location="group:README.md" />
</Workspace>
`),
    ).toEqual(['Apps/Memo.xcodeproj', 'Apps/Studio.xcodeproj']);
  });
});

describe("what swift says about a package that it can't load", () => {
  const { errors } = JSON.parse(
    readFileSync(
      resolve(__dirname, '../../e2e/recordings/swift-errors.json'),
      'utf8',
    ),
  ) as { errors: Record<string, string> };

  it.each([
    ['unknown-name', "Package.swift:4:9: error: cannot find 'X' in scope"],
    [
      'unclosed-call',
      "Package.swift:4:1: error: expected ')' in expression list",
    ],
    [
      'no-package',
      "error: 'nopkg': Invalid manifest: Missing or empty JSON output from manifest compilation for nopkg",
    ],
    // The package can print anything after this.
    [
      'fatal-error',
      "error: 'crash': Invalid manifest: main/Package.swift:3: Fatal error",
    ],
    [
      'failed-precondition',
      "error: 'crash': Invalid manifest: main/Package.swift:3: Precondition failed",
    ],
    [
      'failed-assert',
      "error: 'crash': Invalid manifest: main/Package.swift:3: Assertion failed",
    ],
    [
      'newer-tools',
      "error: 'future': package 'future' is using Swift tools version 99.0.0 but the installed version is 6.4.4",
    ],
  ])('gives the reason in one line: %s', async (name, reason) => {
    const root = await mkdtemp(resolve(tmpdir(), 'nx-apple-swift-'));
    const { diagnostics } = await collectAppleManifests(
      ['Kit/Package.swift'],
      root,
      (folder) =>
        Promise.reject(
          new Error(
            errors[name]
              .replaceAll('<package>', folder)
              .replaceAll('<caches>', `${tmpdir()}/megamono-swiftpm/0123`),
          ),
        ),
    );
    expect(diagnostics.map(({ message }) => message)).toEqual([
      `swift package dump-package failed for ${resolve(root, 'Kit/Package.swift')}: ${reason}`,
    ]);
  });

  it('leaves out temporary paths, which differ on each run', async () => {
    const reasons = await Promise.all(
      ['a1B2c3', 'd4E5f6'].map(async (run) => {
        const { diagnostics } = await collectAppleManifests(
          ['Package.swift'],
          '/workspace',
          () =>
            Promise.reject(
              new Error(
                `error: couldn't open '/var/folders/zz/T/TemporaryDirectory.${run}/kit-manifest'`,
              ),
            ),
        );
        return diagnostics[0].message;
      }),
    );
    expect(reasons[0]).toBe(
      "swift package dump-package failed for /workspace/Package.swift: error: couldn't open 'a temporary file'",
    );
    expect(reasons[1]).toBe(reasons[0]);
  });

  // The recordings are only as good as the swift that they came from.
  it.runIf(spawnSync('swift', ['--version']).status === 0)(
    'gives the same reason with the swift on this machine',
    async () => {
      const root = await mkdtemp(resolve(tmpdir(), 'nx-apple-real-swift-'));
      await writeFile(
        resolve(root, 'Package.swift'),
        '// swift-tools-version: 5.9\nimport PackageDescription\nlet token = "do-not-print"\nlet p = X(name: token)\n',
      );
      const { diagnostics } = await collectAppleManifests(
        ['Package.swift'],
        root,
      );
      expect(diagnostics.map(({ message }) => message)).toEqual([
        `swift package dump-package failed for ${resolve(root, 'Package.swift')}: Package.swift:4:9: error: cannot find 'X' in scope`,
      ]);
    },
    120_000,
  );
});

it.each([
  [
    '{ "schemes": do-not-print }',
    'Invalid JSON in megamono.apple.json at line 1, column 14.',
  ],
  ['[]', 'megamono.apple.json must be an object.'],
])(
  'names megamono.apple.json when that file is broken: %s',
  async (source, reason) => {
    const root = await mkdtemp(resolve(tmpdir(), 'nx-apple-config-'));
    await mkdir(resolve(root, 'ios/App.xcodeproj'), { recursive: true });
    await writeFile(
      resolve(root, 'ios/App.xcodeproj/project.pbxproj'),
      'isa = PBXProject;',
    );
    const config = resolve(root, 'ios/megamono.apple.json');
    await writeFile(config, source);
    const { records, diagnostics } = await collectAppleManifests(
      ['ios/App.xcodeproj/project.pbxproj'],
      root,
    );
    expect(diagnostics).toEqual([
      {
        manifest: config,
        message: `Apple manifest parsing failed for ${config}: ${reason}`,
      },
    ]);
    // And that's the only problem. The schemes weren't looked at.
    const { metadata } = projectsFromAppleManifests(records, root)[0][1]
      .projects.ios;
    expect(metadata?.['megamono:preflight']).toMatchObject({
      diagnostics: [
        { code: 'apple-manifest', path: 'ios/megamono.apple.json' },
      ],
    });
  },
);

it('reports an Xcode project with a section that never ends', async () => {
  const root = await mkdtemp(resolve(tmpdir(), 'nx-apple-cut-off-'));
  const project = resolve(root, 'App.xcodeproj/project.pbxproj');
  await mkdir(resolve(root, 'App.xcodeproj'));
  const whole = `isa = PBXProject;
/* Begin XCLocalSwiftPackageReference section */
  A = { isa = XCLocalSwiftPackageReference; relativePath = Kit; };
/* End XCLocalSwiftPackageReference section */
`;
  const collect = () =>
    collectAppleManifests(['App.xcodeproj/project.pbxproj'], root);
  await writeFile(project, whole);
  expect((await collect()).diagnostics).toEqual([]);
  await writeFile(project, whole.slice(0, whole.indexOf('/* End')));
  const { records, diagnostics } = await collect();
  expect(records[0].localPaths).toEqual([]);
  expect(diagnostics.map(({ message }) => message)).toEqual([
    `Malformed Xcode project file: ${project} has no end for its XCLocalSwiftPackageReference section, so part of it may be missing.`,
  ]);
});

async function fixture() {
  const root = await mkdtemp(resolve(tmpdir(), 'nx-apple-'));
  await Promise.all([
    mkdir(resolve(root, 'Apps/Portfolio.xcworkspace'), { recursive: true }),
    mkdir(resolve(root, 'Apps/Portfolio.xcworkspace/xcshareddata/xcschemes'), {
      recursive: true,
    }),
    mkdir(resolve(root, 'Apps/Portfolio.xcodeproj'), { recursive: true }),
    mkdir(resolve(root, 'Apps/Portfolio.xcodeproj/project.xcworkspace'), {
      recursive: true,
    }),
    mkdir(resolve(root, 'Apps/Studio/Studio.xcodeproj'), { recursive: true }),
    mkdir(resolve(root, 'Packages/Core'), { recursive: true }),
  ]);
  await writeFile(resolve(root, 'Apps/Package.swift'), '// aggregate package');
  await writeFile(
    resolve(root, 'Apps/Portfolio.xcworkspace/contents.xcworkspacedata'),
    '<Workspace><FileRef location="group:Studio/Studio.xcodeproj" /></Workspace>',
  );
  await writeFile(
    resolve(
      root,
      'Apps/Portfolio.xcworkspace/xcshareddata/xcschemes/Portfolio.xcscheme',
    ),
    '<Scheme />',
  );
  await writeFile(
    resolve(root, 'Apps/Portfolio.xcodeproj/project.pbxproj'),
    'isa = PBXProject;',
  );
  await writeFile(
    resolve(
      root,
      'Apps/Portfolio.xcodeproj/project.xcworkspace/contents.xcworkspacedata',
    ),
    '<Workspace version="1.0" />',
  );
  await writeFile(
    resolve(root, 'Apps/Studio/Studio.xcodeproj/project.pbxproj'),
    `isa = PBXProject;
/* Begin XCLocalSwiftPackageReference section */
  A = { isa = XCLocalSwiftPackageReference; relativePath = ../../Packages/Core; };
/* End XCLocalSwiftPackageReference section */`,
  );
  await writeFile(resolve(root, 'Packages/Core/Package.swift'), '// core');
  const runner: SwiftPackageDumpRunner = async (packageRoot) => ({
    name: packageRoot.endsWith('/Apps') ? 'AppsPackage' : 'Core',
    dependencies: [],
    targets: [
      {
        name: packageRoot.endsWith('/Apps') ? 'Apps' : 'Core',
        type: packageRoot.endsWith('/Apps') ? 'executable' : 'regular',
      },
    ],
  });
  return { root, runner };
}

describe('collectAppleManifests', () => {
  it('applies workspace then project then package precedence per directory', async () => {
    const { root, runner } = await fixture();
    const collected = await collectAppleManifests(
      [
        'Apps/Package.swift',
        'Apps/Portfolio.xcodeproj/project.pbxproj',
        'Apps/Portfolio.xcodeproj/project.xcworkspace/contents.xcworkspacedata',
        'Apps/Portfolio.xcworkspace/contents.xcworkspacedata',
        'Apps/Studio/Studio.xcodeproj/project.pbxproj',
        'Packages/Core/Package.swift',
      ],
      root,
      runner,
    );
    expect(
      collected.records
        .filter(({ selected }) => selected)
        .map(({ kind, root: projectRoot }) => [projectRoot, kind]),
    ).toEqual([
      ['Apps', 'workspace'],
      ['Apps/Studio', 'project'],
      ['Packages/Core', 'package'],
    ]);
    expect(collected.diagnostics).toEqual([]);
    expect(collected.records.map(({ name }) => name)).not.toContain('project');
    expect(
      collected.records.find(({ kind }) => kind === 'workspace')?.schemes,
    ).toEqual(['Portfolio']);
  });

  it('retains a package node and diagnostic when Swift is unavailable', async () => {
    const root = await mkdtemp(resolve(tmpdir(), 'nx-apple-missing-swift-'));
    await writeFile(resolve(root, 'Package.swift'), '// package');
    const collected = await collectAppleManifests(
      ['Package.swift'],
      root,
      async () => {
        throw new Error('spawn swift ENOENT');
      },
    );
    expect(collected.records[0]).toMatchObject({
      root: '.',
      kind: 'package',
      selected: true,
    });
    expect(collected.diagnostics[0].message).toContain('spawn swift ENOENT');
  });

  it("keeps swift's reason, not the long command before it", async () => {
    const root = await mkdtemp(resolve(tmpdir(), 'nx-apple-reason-'));
    await writeFile(resolve(root, 'Package.swift'), '// package');
    for (const [message, kept] of [
      [
        `Command failed: swift package ${'/long/path '.repeat(100)}\nerror: the reason\n`,
        /failed for \S+: error: the reason$/,
      ],
      ['Command failed: swift package\n', /: Command failed: swift package$/],
    ] as const) {
      const { diagnostics } = await collectAppleManifests(
        ['Package.swift'],
        root,
        async () => {
          throw new Error(message);
        },
      );
      expect(diagnostics[0].message).toMatch(kept);
    }
  });

  it('bounds Swift diagnostics emitted during graph inference', async () => {
    const root = await mkdtemp(resolve(tmpdir(), 'nx-apple-bounded-swift-'));
    await writeFile(resolve(root, 'Package.swift'), '// package');
    const collected = await collectAppleManifests(
      ['Package.swift'],
      root,
      async () => {
        throw new Error('x'.repeat(2_000));
      },
    );
    expect(collected.diagnostics[0].message.length).toBeLessThan(1_000);
    expect(collected.diagnostics[0].message).toMatch(/\.\.\.$/);
  });
});

describe('projects and dependencies', () => {
  it('omits ambiguous Xcode targets without a scheme and emits them when configured', () => {
    const record: AppleManifestRecord = {
      manifest: 'apps/Studio/Studio.xcodeproj/project.pbxproj',
      root: 'apps/Studio',
      kind: 'project',
      name: 'Studio',
      localPaths: [],
      application: true,
      schemes: ['Studio', 'Studio Debug'],
      swiftLint: true,
      selected: true,
    };
    const [[, withoutScheme]] = projectsFromAppleManifests(
      [record],
      '/workspace',
    );
    expect(
      Object.keys(withoutScheme.projects['apps/Studio'].targets ?? {}),
    ).toEqual(['lint']);
    const [[, configured]] = projectsFromAppleManifests(
      [record],
      '/workspace',
      {
        scheme: 'Studio',
        destination: 'platform=iOS Simulator,name=iPhone 17',
        fastlaneLane: 'beta',
        fastlanePlatform: 'ios',
      },
    );
    expect(
      Object.keys(configured.projects['apps/Studio'].targets ?? {}).sort(),
    ).toEqual(['archive', 'build', 'deploy', 'lint', 'test']);
    expect(
      configured.projects['apps/Studio'].targets?.build.options?.command,
    ).toContain("'-scheme' 'Studio'");
    expect(configured.projects['apps/Studio'].targets?.deploy).toMatchObject({
      cache: false,
      dependsOn: ['archive'],
    });
  });

  it('maps multiple shared schemes to explicit named Nx targets', () => {
    const record: AppleManifestRecord = {
      manifest: 'apps/Quickzones/Quickzones.xcodeproj/project.pbxproj',
      root: 'apps/Quickzones',
      kind: 'project',
      name: 'Quickzones',
      localPaths: [],
      application: true,
      schemes: [
        'Quickzones',
        'Quickzones Mac App Store',
        'Quickzones Mac Direct',
        'Quickzones Performance',
      ],
      swiftLint: false,
      selected: true,
    };
    const [[, result]] = projectsFromAppleManifests([record], '/workspace', {
      targets: {
        'archive-app-store': {
          action: 'archive',
          scheme: 'Quickzones Mac App Store',
          configuration: 'Release',
        },
        'build-direct': {
          action: 'build',
          scheme: 'Quickzones Mac Direct',
        },
        'test-ios': {
          action: 'test',
          scheme: 'Quickzones',
          destination: 'platform=iOS Simulator,name=iPhone 17',
        },
        performance: {
          action: 'test',
          scheme: 'Quickzones Performance',
        },
      },
    });
    const project = result.projects['apps/Quickzones'];
    expect(Object.keys(project.targets ?? {}).sort()).toEqual([
      'archive-app-store',
      'build-direct',
      'performance',
      'test-ios',
    ]);
    expect(project.targets?.['archive-app-store'].options?.command).toContain(
      "'-scheme' 'Quickzones Mac App Store'",
    );
    expect(project.targets?.['archive-app-store'].options?.command).toContain(
      "'-configuration' 'Release'",
    );
    expect(project.targets?.['test-ios'].options?.command).toContain(
      "'-destination' 'platform=iOS Simulator,name=iPhone 17'",
    );
    expect(project.metadata?.['megamono:preflight']).toMatchObject({
      diagnostics: [],
    });
  });

  it('reports invalid named scheme mappings without emitting partial targets', () => {
    const record: AppleManifestRecord = {
      manifest: 'apps/Studio/Studio.xcodeproj/project.pbxproj',
      root: 'apps/Studio',
      kind: 'project',
      name: 'Studio',
      localPaths: [],
      application: true,
      schemes: ['Studio Debug', 'Studio Release'],
      swiftLint: false,
      selected: true,
    };
    const [[, result]] = projectsFromAppleManifests([record], '/workspace', {
      targets: {
        release: { action: 'archive', scheme: 'Missing' },
        'deploy-beta': { action: 'deploy', scheme: 'Studio Release' },
      },
    });
    const project = result.projects['apps/Studio'];
    expect(project.targets).toEqual({});
    expect(
      project.metadata?.['megamono:preflight'].diagnostics.map(
        ({ code }: { code: string }) => code,
      ),
    ).toEqual(['apple-target', 'apple-target']);
  });

  it('creates static workspace and local-package edges with source manifests', async () => {
    const { root, runner } = await fixture();
    const { records } = await collectAppleManifests(
      [
        'Apps/Portfolio.xcworkspace/contents.xcworkspacedata',
        'Apps/Studio/Studio.xcodeproj/project.pbxproj',
        'Packages/Core/Package.swift',
      ],
      root,
      runner,
    );
    const projects = Object.fromEntries(
      projectsFromAppleManifests(records, root).flatMap(([, result]) =>
        Object.values(result.projects).map((project) => [
          project.name,
          project,
        ]),
      ),
    ) as Record<string, ProjectConfiguration>;
    expect(dependenciesFromAppleManifests(records, projects, root)).toEqual([
      {
        source: 'Portfolio',
        target: 'Studio',
        sourceFile: 'Apps/Portfolio.xcworkspace/contents.xcworkspacedata',
        type: DependencyType.static,
      },
      {
        source: 'Studio',
        target: 'Core',
        sourceFile: 'Apps/Studio/Studio.xcodeproj/project.pbxproj',
        type: DependencyType.static,
      },
    ]);
  });

  it("says which files Xcode and SwiftPM write, for the project's AGENTS.md", async () => {
    const { root, runner } = await fixture();
    const { records } = await collectAppleManifests(
      [
        'Apps/Portfolio.xcworkspace/contents.xcworkspacedata',
        'Apps/Studio/Studio.xcodeproj/project.pbxproj',
        'Packages/Core/Package.swift',
      ],
      root,
      runner,
    );
    const notes = Object.fromEntries(
      projectsFromAppleManifests(records, root).flatMap(([, result]) =>
        Object.values(result.projects).map(({ name, metadata }) => {
          const { found, tools, generated, graph } = metadata?.[
            'megamono:notes'
          ] as ProjectNotesMetadata;
          const paths = [generated, graph].map((files) =>
            files.map(({ path }) => path),
          );
          const [{ what, from }] = found;
          return [name, [what, from, tools.join(), ...paths]];
        }),
      ),
    );
    expect(notes).toEqual({
      Portfolio: [
        'Xcode app',
        'Portfolio.xcworkspace',
        'xcodebuild',
        [
          'Portfolio.xcworkspace/contents.xcworkspacedata',
          'Studio/Studio.xcodeproj/project.pbxproj',
          'Portfolio.xcworkspace/xcshareddata/swiftpm/Package.resolved',
        ],
        ['Portfolio.xcworkspace/contents.xcworkspacedata'],
      ],
      Studio: [
        'Xcode app',
        'Studio.xcodeproj',
        'xcodebuild',
        [
          'Studio.xcodeproj/project.pbxproj',
          'Studio.xcodeproj/project.xcworkspace/xcshareddata/swiftpm/Package.resolved',
        ],
        ['Studio.xcodeproj/project.pbxproj'],
      ],
      Core: [
        'Swift package',
        'Package.swift',
        'swift',
        ['Package.resolved'],
        ['Package.swift'],
      ],
    });
  });

  it('says nothing about a package that Swift could not read', async () => {
    const { root } = await fixture();
    const { records } = await collectAppleManifests(
      [
        'Apps/Studio/Studio.xcodeproj/project.pbxproj',
        'Packages/Core/Package.swift',
      ],
      root,
      () => Promise.reject(new Error('spawn swift ENOENT')),
    );
    // Xcode's own files need no tool to read, so Linux knows the same.
    const told = projectsFromAppleManifests(records, root).flatMap(
      ([, result]) =>
        Object.values(result.projects).map(({ root, metadata }) => [
          root,
          metadata?.['megamono:notes'] !== undefined,
        ]),
    );
    expect(Object.fromEntries(told)).toEqual({
      'Apps/Studio': true,
      'Packages/Core': false,
    });
  });

  it('creates package-scoped Swift build and test targets', () => {
    const record: AppleManifestRecord = {
      manifest: 'Packages/Core/Package.swift',
      root: 'Packages/Core',
      kind: 'package',
      name: 'Core',
      localPaths: [],
      application: false,
      schemes: [],
      swiftLint: true,
      selected: true,
    };
    const [[, result]] = projectsFromAppleManifests([record], '/workspace', {
      scope: 'portfolio',
      derivedDataPath: 'dist/apple',
    });
    expect(result.projects['Packages/Core']).toMatchObject({
      projectType: 'library',
      tags: ['platform:apple', 'scope:portfolio', 'type:util'],
    });
    expect(result.projects['Packages/Core'].targets?.build).toMatchObject({
      cache: true,
      outputs: expect.not.arrayContaining(['{workspaceRoot}/dist/apple/Core']),
    });
    expect(
      result.projects['Packages/Core'].targets?.build.options?.command,
    ).toContain("'--package-path' 'Packages/Core'");
    expect(result.projects['Packages/Core'].targets?.test.dependsOn).toEqual([
      'build',
    ]);
    expect(result.projects['Packages/Core'].targets?.lint).toBeDefined();
    expect(
      result.projects['Packages/Core'].metadata?.['megamono:preflight'],
    ).toEqual({
      diagnostics: [],
      requiredTools: [
        {
          executable: 'swift',
          reason: 'Swift package build and test targets',
        },
        {
          executable: 'swiftlint',
          reason: 'the project has a SwiftLint configuration',
        },
      ],
    });
  });

  const linted: AppleManifestRecord = {
    manifest: 'Packages/My Core/Package.swift',
    root: 'Packages/My Core',
    kind: 'package',
    name: 'Core',
    localPaths: [],
    application: false,
    schemes: [],
    swiftLint: true,
    selected: true,
  };
  const lintOf = (record: AppleManifestRecord) =>
    projectsFromAppleManifests([record], '/workspace')[0][1].projects[
      record.root
    ].targets?.lint?.options as { command: string; cwd: string };

  it.each([
    ['a Swift package', linted],
    [
      'an Xcode project',
      {
        ...linted,
        manifest: 'Packages/My Core/Core.xcodeproj/project.pbxproj',
        kind: 'project' as const,
      },
    ],
  ])('gives SwiftLint the folder of %s without --path', (_kind, record) => {
    expect(lintOf(record)).toEqual({
      command: "'swiftlint' 'lint' '--strict' 'Packages/My Core'",
      cwd: '{workspaceRoot}',
    });
  });

  it.runIf(spawnSync('swiftlint', ['version']).status === 0)(
    "lints with the SwiftLint on this machine, by the project's own config",
    async () => {
      const root = await mkdtemp(resolve(tmpdir(), 'nx-apple-real-swiftlint-'));
      const write = async (path: string, content: string) => {
        await mkdir(resolve(root, path, '..'), { recursive: true });
        await writeFile(resolve(root, path), content);
      };
      const forced = 'let first = [1].first!\n';
      await write('Packages/My Core/Sources/Core/Core.swift', forced);
      // Another project's problems aren't this one's.
      await write('Packages/Other/Other.swift', 'let other = [1].first!;\n');
      const lint = () =>
        spawnSync('sh', ['-c', lintOf(linted).command], {
          cwd: root,
          encoding: 'utf8',
        });
      const config = 'Packages/My Core/.swiftlint.yml';
      await write(config, 'only_rules: [trailing_semicolon]\n');
      expect(lint()).toMatchObject({ status: 0, stdout: '' });
      await write(config, 'only_rules: [force_unwrapping]\n');
      const { status, stdout } = lint();
      expect(status).toBe(2);
      expect(stdout.trim().split('\n')).toEqual([
        expect.stringMatching(
          /My Core\/Sources\/Core\/Core\.swift:1:\d+: error: .*\(force_unwrapping\)$/,
        ),
      ]);
    },
    120_000,
  );

  it('infers a sole shared scheme and omits SwiftLint without configuration', () => {
    const record: AppleManifestRecord = {
      manifest: 'apps/Studio/Studio.xcodeproj/project.pbxproj',
      root: 'apps/Studio',
      kind: 'project',
      name: 'Studio',
      localPaths: [],
      application: true,
      schemes: ['Studio'],
      swiftLint: false,
      selected: true,
    };
    const [[, result]] = projectsFromAppleManifests([record], '/workspace');
    const targets = result.projects['apps/Studio'].targets ?? {};
    expect(targets.build.options?.command).toContain("'-scheme' 'Studio'");
    expect(targets.test.options?.command).toContain(
      "'-destination' 'platform=macOS'",
    );
    expect(targets.test.dependsOn).toEqual(['build']);
    expect(targets.test).toBeDefined();
    expect(targets.archive).toBeDefined();
    expect(targets.lint).toBeUndefined();
    expect(
      result.projects['apps/Studio'].metadata?.['megamono:preflight'],
    ).toMatchObject({
      diagnostics: [],
      requiredTools: [
        {
          executable: 'xcodebuild',
          reason: 'Xcode build, test, and archive targets',
        },
      ],
    });
  });

  it('publishes ambiguous schemes as project preflight diagnostics', () => {
    const record: AppleManifestRecord = {
      manifest: 'apps/Studio/Studio.xcodeproj/project.pbxproj',
      root: 'apps/Studio',
      kind: 'project',
      name: 'Studio',
      localPaths: [],
      application: true,
      schemes: ['Studio Debug', 'Studio Release'],
      swiftLint: false,
      selected: true,
    };
    const [[, result]] = projectsFromAppleManifests([record], '/workspace');
    expect(
      result.projects['apps/Studio'].metadata?.['megamono:preflight'],
    ).toMatchObject({
      diagnostics: [
        {
          severity: 'error',
          code: 'apple-scheme',
          path: 'apps/Studio/Studio.xcodeproj/project.pbxproj',
        },
      ],
    });
  });
});

describe('extra xcodebuild arguments', () => {
  const xcode: AppleManifestRecord = {
    manifest: 'apps/apple/Studio.xcodeproj/project.pbxproj',
    root: 'apps/apple',
    kind: 'project',
    name: 'Studio',
    localPaths: [],
    application: true,
    schemes: ['studio-mac', 'studio-ios'],
    swiftLint: false,
    selected: true,
  };
  const configured: AppleManifestRecord = {
    ...xcode,
    appleConfiguration: {
      schemaVersion: 1,
      platforms: ['ios', 'macos'],
      targetLayout: 'separate',
      deviceFamily: 'universal',
      deploymentTargets: { ios: '17.0', macos: '14.0' },
      schemes: { ios: 'studio-ios', macos: 'studio-mac' },
    },
  };
  const swift: AppleManifestRecord = {
    ...xcode,
    manifest: 'packages/Core/Package.swift',
    root: 'packages/Core',
    kind: 'package',
    name: 'Core',
    application: false,
    schemes: [],
  };
  const workers = ['-parallel-testing-worker-count', '3'];
  const infer = (record: AppleManifestRecord, options: ApplePluginOptions) => {
    const [[, { projects }]] = projectsFromAppleManifests(
      [record],
      '/workspace',
      options,
    );
    return projects[record.root];
  };
  const problems = (project: ProjectConfiguration) =>
    project.metadata?.['megamono:preflight'].diagnostics;
  // Options come from nx.json, so they can have any shape.
  const untyped = (options: object) => options as ApplePluginOptions;

  const base: ApplePluginOptions = {
    scheme: 'studio-mac',
    targets: {
      'test-ios': { action: 'test', scheme: 'studio-ios' },
      'archive-ios': { action: 'archive', scheme: 'studio-ios' },
    },
  };

  it('leaves every command as it was without them', () => {
    expect(infer(xcode, base).targets?.test.options?.command).toBe(
      "'xcodebuild' '-project' 'apps/apple/Studio.xcodeproj' '-scheme' 'studio-mac' '-configuration' 'Debug' '-destination' 'platform=macOS' '-derivedDataPath' '.nx/apple/Studio/.build' 'test'",
    );
    for (const record of [xcode, configured, swift])
      expect(
        infer(record, {
          ...base,
          xcodebuildArgs: { build: [], test: [], archive: [] },
        }),
      ).toEqual(infer(record, base));
  });

  it('puts them just before the action, in that action only', () => {
    const plain = infer(xcode, base).targets;
    const targets = infer(xcode, {
      ...base,
      xcodebuildArgs: { test: workers },
    }).targets;
    expect(targets?.test.options?.command).toBe(
      "'xcodebuild' '-project' 'apps/apple/Studio.xcodeproj' '-scheme' 'studio-mac' '-configuration' 'Debug' '-destination' 'platform=macOS' '-derivedDataPath' '.nx/apple/Studio/.build' '-parallel-testing-worker-count' '3' 'test'",
    );
    expect({ ...targets, test: null }).toEqual({ ...plain, test: null });
  });

  it('keeps a named target and the default targets apart', () => {
    const plain = infer(xcode, base).targets;
    const targets = infer(xcode, {
      ...base,
      targets: {
        ...base.targets,
        'archive-ios': {
          action: 'archive',
          scheme: 'studio-ios',
          xcodebuildArgs: ['-skipPackageUpdates'],
        },
      },
    }).targets;
    expect(targets?.['archive-ios'].options?.command).toMatch(
      /'-archivePath' '\S+' '-skipPackageUpdates' 'archive'$/,
    );
    expect({ ...targets, 'archive-ios': null }).toEqual({
      ...plain,
      'archive-ios': null,
    });
  });

  it('quotes each entry as one argument', () => {
    const command = infer(xcode, {
      ...base,
      xcodebuildArgs: { build: ["-only-testing:It's one", '$(whoami)'] },
    }).targets?.build.options?.command;
    expect(command).toContain(
      "'-only-testing:It'\\''s one' '$(whoami)' 'build'",
    );
  });

  it('passes them to the executor for apps with known platforms', () => {
    const targets = infer(configured, {
      ...base,
      xcodebuildArgs: { test: workers },
      targets: {
        'test-quick': {
          action: 'test',
          scheme: 'studio-ios',
          xcodebuildArgs: ['-quiet'],
        },
        'test-plain': { action: 'test', scheme: 'studio-ios' },
      },
    }).targets;
    for (const name of ['test', 'test-ios', 'test-macos'])
      expect(targets?.[name].options.xcodebuildArgs).toEqual(workers);
    expect(targets?.['test-quick'].options.xcodebuildArgs).toEqual(['-quiet']);
    for (const name of ['test-plain', 'build', 'archive-macos'])
      expect(targets?.[name].options).not.toHaveProperty('xcodebuildArgs');
  });

  it.each([
    [{ test: '-quiet' }, 'xcodebuildArgs.test must be a list'],
    [{ test: ['-test-iterations', 2] }, 'xcodebuildArgs.test must be a list'],
    [{ build: [''] }, 'xcodebuildArgs.build must be a list'],
    [{ deploy: ['-quiet'] }, 'no action named deploy'],
    [['-quiet'], 'must map build, test or archive'],
    [null, 'must map build, test or archive'],
  ])('reports %j and leaves out the default targets', (args, message) => {
    for (const record of [xcode, configured]) {
      const project = infer(
        record,
        untyped({ ...base, fastlaneLane: 'beta', xcodebuildArgs: args }),
      );
      // No deploy either: it would run without the archive it depends on.
      expect(Object.keys(project.targets ?? {}).sort()).toEqual([
        'archive-ios',
        'test-ios',
      ]);
      expect(problems(project)).toEqual([
        {
          severity: 'error',
          code: 'apple-target',
          message: expect.stringContaining(message),
          path: record.manifest,
        },
      ]);
    }
    const kit = infer(swift, untyped({ xcodebuildArgs: args }));
    expect(Object.keys(kit.targets ?? {})).toEqual(['build', 'test']);
    expect(problems(kit)).toEqual([]);
  });

  it('reports a named target that has a bad list or runs Fastlane', () => {
    const project = infer(
      xcode,
      untyped({
        scheme: 'studio-mac',
        targets: {
          beta: {
            action: 'deploy',
            scheme: 'studio-ios',
            fastlaneLane: 'beta',
            xcodebuildArgs: ['-quiet'],
          },
          'test-ios': {
            action: 'test',
            scheme: 'studio-ios',
            xcodebuildArgs: '-quiet',
          },
        },
      }),
    );
    expect(Object.keys(project.targets ?? {})).toEqual([
      'build',
      'test',
      'archive',
    ]);
    expect(
      problems(project).map(({ message }: { message: string }) => message),
    ).toEqual([
      expect.stringContaining('beta runs Fastlane'),
      expect.stringContaining('test-ios needs xcodebuildArgs to be a list'),
    ]);
  });
});

describe('platform-aware Apple inference', () => {
  const record: AppleManifestRecord = {
    manifest: 'apps/apple/Indie.xcodeproj/project.pbxproj',
    root: 'apps/apple',
    kind: 'project',
    name: 'Indie',
    localPaths: [],
    application: true,
    schemes: ['Indie'],
    swiftLint: false,
    selected: true,
    appleConfiguration: {
      schemaVersion: 1,
      platforms: ['ios'],
      targetLayout: 'multiplatform',
      deviceFamily: 'universal',
      deploymentTargets: { ios: '17.0' },
      schemes: { ios: 'Indie' },
    },
  };
  it('infers simulator-aware build/test execution and Release device archives', () => {
    const project = projectsFromAppleManifests([record], '/workspace')[0][1]
      .projects['apps/apple'];
    expect(project.targets?.build.executor).toBe('@megamono/nx-apple:xcode');
    expect(project.targets?.build.options).toMatchObject({
      platform: 'ios',
      scheme: 'Indie',
      action: 'build',
      minimumVersion: '17.0',
    });
    expect(project.targets?.test.dependsOn).toEqual(['build']);
    expect(project.targets?.test.options).not.toHaveProperty('destination');
    expect(project.targets?.archive.options).toMatchObject({
      action: 'archive',
      platform: 'ios',
      configuration: 'Release',
    });
  });
  it('exposes platform-specific tasks for shared and separate schemes with isolated outputs', () => {
    const multi: AppleManifestRecord = {
      ...record,
      schemes: ['Indie', 'Watch'],
      appleConfiguration: {
        ...({ ...record.appleConfiguration } as NonNullable<
          AppleManifestRecord['appleConfiguration']
        >),
        platforms: ['ios', 'macos', 'watchos'],
        deploymentTargets: { ios: '17.0', macos: '14.0', watchos: '10.0' },
        schemes: { ios: 'Indie', macos: 'Indie', watchos: 'Watch' },
      },
    };
    const project = projectsFromAppleManifests([multi], '/workspace')[0][1]
      .projects['apps/apple'];
    expect(project.targets?.['build-macos'].options).toMatchObject({
      platform: 'macos',
      scheme: 'Indie',
    });
    expect(project.targets?.['test-watchos'].options).toMatchObject({
      platform: 'watchos',
      scheme: 'Watch',
    });
    expect(project.targets?.['test-watchos'].dependsOn).toEqual([
      'build-watchos',
    ]);
    expect(project.targets?.build.outputs).not.toEqual(
      project.targets?.['build-ios'].outputs,
    );
  });
  it('retains explicit destination and named-task overrides', () => {
    const project = projectsFromAppleManifests([record], '/workspace', {
      destination: 'platform=iOS Simulator,id=my-device',
      targets: {
        'release-candidate': {
          scheme: 'Indie',
          action: 'archive',
          configuration: 'Candidate',
        },
      },
    })[0][1].projects['apps/apple'];
    expect(project.targets?.test.options.destination).toBe(
      'platform=iOS Simulator,id=my-device',
    );
    expect(project.targets?.['release-candidate'].options).toMatchObject({
      scheme: 'Indie',
      action: 'archive',
      configuration: 'Candidate',
    });
  });
  it('infers an existing iOS project from SDK settings without adding a manifest', async () => {
    const root = await mkdtemp(resolve(tmpdir(), 'nx-apple-ios-inference-'));
    const pbx = 'apps/ios/Indie.xcodeproj/project.pbxproj';
    await mkdir(
      resolve(root, 'apps/ios/Indie.xcodeproj/xcshareddata/xcschemes'),
      { recursive: true },
    );
    await writeFile(
      resolve(root, pbx),
      'isa = PBXProject; SDKROOT = iphoneos; IPHONEOS_DEPLOYMENT_TARGET = 18.0; TARGETED_DEVICE_FAMILY = 2;',
    );
    await writeFile(
      resolve(
        root,
        'apps/ios/Indie.xcodeproj/xcshareddata/xcschemes/Indie.xcscheme',
      ),
      '<Scheme />',
    );
    const collected = await collectAppleManifests([pbx], root);
    expect(collected.diagnostics).toEqual([]);
    expect(collected.records[0].appleConfiguration).toMatchObject({
      platforms: ['ios'],
      deviceFamily: 'ipad',
      deploymentTargets: { ios: '18.0' },
    });
  });
  it('tags an Xcode app as one, unless it builds no app or has a type already', async () => {
    const root = await mkdtemp(resolve(tmpdir(), 'nx-apple-type-'));
    const appTags = async (
      name: string,
      product: string,
      project: object = {},
    ) => {
      const pbx = `apps/${name}/App.xcodeproj/project.pbxproj`;
      await mkdir(resolve(root, `apps/${name}/App.xcodeproj`), {
        recursive: true,
      });
      await writeFile(
        resolve(root, pbx),
        `isa = PBXProject; productType = "com.apple.product-type.${product}";`,
      );
      await writeFile(
        resolve(root, `apps/${name}/project.json`),
        JSON.stringify(project),
      );
      const { records } = await collectAppleManifests([pbx], root);
      const [[, { projects }]] = projectsFromAppleManifests(records, root);
      return projects[`apps/${name}`].tags?.filter((tag) =>
        tag.startsWith('app:'),
      );
    };
    expect(await appTags('mac', 'application')).toEqual(['app:apple']);
    expect(await appTags('kit', 'framework')).toEqual([]);
    expect(
      await appTags('tagged', 'application', { tags: ['app:desktop'] }),
    ).toEqual([]);
  });
  it('fails closed on an invalid platform manifest and does not invent a Swift project for the metadata file', async () => {
    const root = await mkdtemp(resolve(tmpdir(), 'nx-apple-invalid-platform-'));
    const pbx = 'apps/Indie.xcodeproj/project.pbxproj';
    await mkdir(resolve(root, 'apps/Indie.xcodeproj/xcshareddata/xcschemes'), {
      recursive: true,
    });
    await writeFile(
      resolve(root, pbx),
      'isa = PBXProject; SDKROOT = iphoneos;',
    );
    await writeFile(
      resolve(
        root,
        'apps/Indie.xcodeproj/xcshareddata/xcschemes/Indie.xcscheme',
      ),
      '<Scheme />',
    );
    await writeFile(
      resolve(root, 'apps/megamono.apple.json'),
      '{"schemaVersion":1,"platforms":["android"]}',
    );
    const collected = await collectAppleManifests(
      [pbx, 'apps/megamono.apple.json'],
      root,
    );
    expect(collected.records).toHaveLength(1);
    expect(collected.diagnostics[0].message).toContain(
      'Unknown Apple platform',
    );
    const project = projectsFromAppleManifests(collected.records, root)[0][1]
      .projects.apps;
    expect(project.targets).toEqual({});
  });

  it("says on stderr which packages it can't read, for `megamono explain`", async () => {
    const root = await mkdtemp(resolve(tmpdir(), 'nx-apple-stderr-'));
    await writeFile(resolve(root, 'Package.swift'), '// package');
    vi.stubEnv('PATH', root);
    const written = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    try {
      const infer = createNodes[1] as unknown as (
        files: readonly string[],
        options: object,
        context: { workspaceRoot: string },
      ) => Promise<[unknown, { projects: Record<string, unknown> }][]>;
      const results = await infer(
        ['Package.swift'],
        {},
        {
          workspaceRoot: root,
        },
      );
      expect(results).toHaveLength(1);
      expect(written.mock.calls).toEqual([
        [
          `@megamono/nx-apple: swift package dump-package failed for ${resolve(root, 'Package.swift')}: spawn swift ENOENT\n`,
        ],
      ]);
    } finally {
      written.mockRestore();
      vi.unstubAllEnvs();
    }
  });
});
