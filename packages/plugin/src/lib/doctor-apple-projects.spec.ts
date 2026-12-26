// @vitest-environment node
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createDependencies,
  createNodes,
  readSwiftPackage,
} from './doctor-apple-projects';
import { appleProjects, doctorPlugins } from './doctor-graph';

const temporary: string[] = [];
afterEach(() => {
  vi.unstubAllEnvs();
  for (const root of temporary.splice(0))
    rmSync(root, { recursive: true, force: true });
});

function repository(files: Readonly<Record<string, string>>): string {
  const root = mkdtempSync(join(tmpdir(), 'megamono-doctor-apple-'));
  temporary.push(root);
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }
  return root;
}

const PACKAGE = `// swift-tools-version: 6.0
import PackageDescription
// Package(name: "Commented", dependencies: [.package(path: "../No")])
let package = Package(
  name: "Phone", // the app
  platforms: [.iOS(.v17)],
  products: [.plugin(name: "Lint", targets: ["Lint"])],
  dependencies: [
    .package(url: "https://example.com/a.git", from: "1.0.0"),
    .package(path: "../Kit"),
    .package(name: "Other", path: "../Other"),
  ],
  targets: [.executableTarget(name: "Phone")]
)
`;

describe('reading a Swift package without running it', () => {
  it('finds the name, the local packages and whether it is an app', () => {
    expect(readSwiftPackage(PACKAGE, 'folder')).toEqual({
      name: 'Phone',
      dependencies: [
        { fileSystem: [{ path: '../Kit' }] },
        { fileSystem: [{ path: '../Other' }] },
      ],
      targets: [{ name: '', type: 'executable' }],
    });
    // A library that only offers a plugin product or uses one.
    expect(
      readSwiftPackage(
        'let package = Package(name: "Kit", targets: [.target(name: "Kit", plugins: [.plugin(name: "Lint", package: "Lint")])])',
        'folder',
      ).targets,
    ).toEqual([]);
    expect(
      readSwiftPackage(
        'let package = Package(name: "Kit", targets: [.plugin(name: "Lint", capability: .buildTool())])',
        'folder',
      ).targets,
    ).toHaveLength(1);
  });

  it("uses the folder's name when the package computes its own", () => {
    expect(
      readSwiftPackage('let package = Package(name: name)', 'Phone').name,
    ).toBe('Phone');
  });
});

describe('the Apple projects for doctor', () => {
  it('lists what the installed plugin would, and never starts swift', async () => {
    const root = repository({
      'package.json': '{}',
      'apps/Phone/Package.swift': PACKAGE,
      'apps/Kit/Package.swift':
        'let package = Package(name: "Kit", targets: [.target(name: "Kit")])',
      'bin/swift': '',
    });
    writeFileSync(
      join(root, 'bin/swift'),
      `#!/bin/sh\necho ran > "${root}/swift-ran"\nexit 1\n`,
      { mode: 0o755 },
    );
    mkdirSync(join(root, 'node_modules/@megamono'), { recursive: true });
    symlinkSync(
      join(__dirname, '../../../nx-apple'),
      join(root, 'node_modules/@megamono/nx-apple'),
    );
    vi.stubEnv('PATH', `${join(root, 'bin')}:${process.env.PATH}`);
    const files = ['apps/Kit/Package.swift', 'apps/Phone/Package.swift'];
    const results = await createNodes[1](
      files,
      { scope: 'mobile' },
      {
        workspaceRoot: root,
      },
    );
    const projects = Object.assign(
      {},
      ...results.map(([, { projects }]) => projects),
    );
    expect(projects['apps/Phone']).toMatchObject({
      name: 'Phone',
      projectType: 'application',
      tags: expect.arrayContaining(['platform:apple', 'scope:mobile']),
    });
    expect(projects['apps/Kit']).toMatchObject({
      name: 'Kit',
      projectType: 'library',
    });
    expect(
      createDependencies({}, { workspaceRoot: root, projects }),
    ).toMatchObject([{ source: 'apps/Phone', target: 'apps/Kit' }]);
    expect(() => rmSync(join(root, 'swift-ran'))).toThrow();
  });
});

describe('the plugins that doctor loads', () => {
  it("replaces nx-apple, keeps its options, and leaves out other people's", () => {
    expect(
      doctorPlugins([
        '@megamono/nx-apple',
        {
          plugin: '@megamono/nx-apple',
          include: ['apps/**'],
          options: { scope: 'mobile' },
        },
        '@megamono/nx-cargo',
        '@nx/vite/plugin',
        './tools/own.js',
      ]),
    ).toEqual([
      appleProjects,
      {
        plugin: appleProjects,
        include: ['apps/**'],
        options: { scope: 'mobile' },
      },
      '@megamono/nx-cargo',
    ]);
  });
});
