import { readJson, writeJson, type Tree } from '@nx/devkit';
import { createTreeWithEmptyWorkspace } from '@nx/devkit/testing';
import { appleApplicationGenerator } from './application';

const options = {
  name: 'Acme Tools Apple',
  directory: 'apps/apple',
  displayName: 'Acme Tools',
  bundleIdentifier: 'com.acme-tools.apple',
  deploymentTarget: '14.0',
  scope: 'acme-tools',
  tags: 'visibility:internal,type:app,scope:acme-tools,platform:apple',
  skipFormat: true,
};

function generatedFiles(tree: Tree): Record<string, string> {
  return Object.fromEntries(
    tree
      .listChanges()
      .filter((change) => change.type !== 'DELETE')
      .map((change) => [change.path, change.content?.toString() ?? '']),
  );
}

describe('appleApplicationGenerator', () => {
  it('ignores native derived data once while retaining repository ignore rules', async () => {
    const tree = createTreeWithEmptyWorkspace();
    const existing = '# Repository rules\nprivate/\n!keep.txt\n';
    tree.write('.gitignore', existing);
    await appleApplicationGenerator(tree, options);
    await appleApplicationGenerator(tree, options);
    const ignored = tree.read('.gitignore', 'utf8') ?? '';
    expect(ignored.startsWith(existing)).toBe(true);
    expect(
      ignored.split('\n').filter((line) => line === '.nx/apple/'),
    ).toHaveLength(1);
    expect(ignored.split('\n')).not.toContain('.nx/');
  });
  it('retains an existing broader Nx ignore without duplicating native rules', async () => {
    const tree = createTreeWithEmptyWorkspace();
    tree.write('.gitignore', '# Existing cache policy\n/.nx/\n');
    await appleApplicationGenerator(tree, options);
    expect(tree.read('.gitignore', 'utf8')).toBe(
      '# Existing cache policy\n/.nx/\n',
    );
  });
  it('preserves a native project name independently of the Nx name and app root', async () => {
    const tree = createTreeWithEmptyWorkspace();
    await appleApplicationGenerator(tree, {
      ...options,
      deploymentTarget: undefined,
      platforms: 'ios,macos',
      xcodeProjectName: 'Indie',
    });
    expect(tree.exists('apps/apple/Indie.xcodeproj/project.pbxproj')).toBe(
      true,
    );
    expect(
      tree.exists('apps/apple/acme-tools-apple.xcodeproj/project.pbxproj'),
    ).toBe(false);
    expect(readJson(tree, 'apps/apple/project.json').name).toBe(
      'acme-tools-apple',
    );
    expect(readJson(tree, 'apps/apple/megamono.apple.json').schemes).toEqual({
      ios: 'Indie',
      macos: 'Indie',
    });
    expect(
      tree.read(
        'apps/apple/Indie.xcodeproj/xcshareddata/xcschemes/Indie.xcscheme',
        'utf8',
      ),
    ).toContain('ReferencedContainer="container:Indie.xcodeproj"');
    expect(
      tree.read('apps/apple/Indie.xcodeproj/project.pbxproj', 'utf8'),
    ).toContain('PRODUCT_MODULE_NAME = Indie;');
    expect(tree.read('apps/apple/Tests/IndieTests.swift', 'utf8')).toContain(
      '@testable import Indie',
    );
    const before = generatedFiles(tree);
    await appleApplicationGenerator(tree, {
      ...options,
      deploymentTarget: undefined,
      platforms: 'ios,macos',
      xcodeProjectName: 'Indie',
    });
    expect(generatedFiles(tree)).toEqual(before);
  });

  it('keeps separate native platform targets within the named Xcode project', async () => {
    const tree = createTreeWithEmptyWorkspace();
    await appleApplicationGenerator(tree, {
      ...options,
      deploymentTarget: undefined,
      platforms: 'ios,macos',
      targetLayout: 'separate',
      xcodeProjectName: 'Indie',
    });
    expect(readJson(tree, 'apps/apple/megamono.apple.json').schemes).toEqual({
      ios: 'Indie-ios',
      macos: 'Indie-macos',
    });
    for (const scheme of ['Indie-ios', 'Indie-macos'])
      expect(
        tree.read(
          `apps/apple/Indie.xcodeproj/xcshareddata/xcschemes/${scheme}.xcscheme`,
          'utf8',
        ),
      ).toContain('container:Indie.xcodeproj');
  });

  it.each(['', '../Indie', 'Indie.xcodeproj', 'Indie&Co', 'Indie\nApp'])(
    'rejects unsafe native project names before mutation: %j',
    async (xcodeProjectName) => {
      const tree = createTreeWithEmptyWorkspace();
      const before = generatedFiles(tree);
      await expect(
        appleApplicationGenerator(tree, { ...options, xcodeProjectName }),
      ).rejects.toThrow('Xcode project name');
      expect(generatedFiles(tree)).toEqual(before);
    },
  );

  it('creates a deterministic SwiftUI app, unit tests, and shared scheme', async () => {
    const first = createTreeWithEmptyWorkspace();
    const second = createTreeWithEmptyWorkspace();

    await appleApplicationGenerator(first, options);
    await appleApplicationGenerator(second, options);

    expect(generatedFiles(first)).toEqual(generatedFiles(second));
    const beforeRerun = generatedFiles(first);
    await appleApplicationGenerator(first, options);
    expect(generatedFiles(first)).toEqual(beforeRerun);
    expect(
      first.exists('apps/apple/acme-tools-apple.xcodeproj/project.pbxproj'),
    ).toBe(true);
    expect(
      first.exists(
        'apps/apple/acme-tools-apple.xcodeproj/xcshareddata/xcschemes/acme-tools-apple.xcscheme',
      ),
    ).toBe(true);
    expect(
      first.read('apps/apple/App/AcmeToolsAppleApp.swift', 'utf8'),
    ).toContain('@main');
    expect(
      first.read('apps/apple/Tests/AcmeToolsAppleTests.swift', 'utf8'),
    ).toContain('@testable import AcmeToolsApple');

    expect(readJson(first, 'apps/apple/project.json')).toEqual({
      name: 'acme-tools-apple',
      projectType: 'application',
      sourceRoot: 'apps/apple/App',
      tags: [
        'app:apple',
        'platform:apple',
        'scope:acme-tools',
        'type:app',
        'visibility:internal',
      ],
    });
    expect(readJson(first, 'nx.json').plugins).toContainEqual({
      plugin: '@megamono/nx-apple',
      options: { scope: 'acme-tools' },
    });

    const pbx = first.read(
      'apps/apple/acme-tools-apple.xcodeproj/project.pbxproj',
      'utf8',
    );
    expect(pbx).toContain('PRODUCT_BUNDLE_IDENTIFIER = com.acme-tools.apple;');
    expect(pbx).toContain('productType = com.apple.product-type.application;');
    expect(pbx).toContain(
      'productType = com.apple.product-type.bundle.unit-test;',
    );
    expect(pbx).toContain(
      'TEST_HOST = "$(BUILT_PRODUCTS_DIR)/acme-tools-apple.app',
    );
  });

  it('refuses to overwrite a populated application directory', async () => {
    const tree = createTreeWithEmptyWorkspace();
    tree.write('apps/apple/owned.txt', 'keep');

    await expect(appleApplicationGenerator(tree, options)).rejects.toThrow(
      'directory is not empty',
    );
    expect(tree.read('apps/apple/owned.txt', 'utf8')).toBe('keep');
  });

  it('keeps an app made before app tags existed', async () => {
    const tree = createTreeWithEmptyWorkspace();
    await appleApplicationGenerator(tree, options);
    const path = 'apps/apple/project.json';
    const project = readJson(tree, path);
    expect(project.tags).toContain('app:apple');
    writeJson(tree, path, {
      ...project,
      tags: project.tags.filter((tag: string) => tag !== 'app:apple'),
    });
    const before = generatedFiles(tree);
    await appleApplicationGenerator(tree, options);
    expect(generatedFiles(tree)).toEqual(before);
  });

  it('normalizes a numeric deployment target produced by the Nx CLI', async () => {
    const tree = createTreeWithEmptyWorkspace();
    await appleApplicationGenerator(tree, {
      ...options,
      deploymentTarget: 14,
    });
    expect(
      tree.read(
        'apps/apple/acme-tools-apple.xcodeproj/project.pbxproj',
        'utf8',
      ),
    ).toContain('MACOSX_DEPLOYMENT_TARGET = 14.0;');
  });

  it.each([
    [{ ...options, directory: '../apple' }, 'workspace-relative'],
    [{ ...options, bundleIdentifier: 'not-a-bundle-id' }, 'reverse-DNS'],
    [{ ...options, deploymentTarget: 'latest' }, 'dotted version'],
  ])('rejects invalid options', async (invalid, message) => {
    const tree = createTreeWithEmptyWorkspace();
    await expect(appleApplicationGenerator(tree, invalid)).rejects.toThrow(
      message,
    );
  });
});

describe('Apple platform application contracts', () => {
  it.each([
    ['ios', 'iphoneos', 'IPHONEOS_DEPLOYMENT_TARGET = 17.0;', '"1,2"'],
    ['ipados', 'iphoneos', 'IPHONEOS_DEPLOYMENT_TARGET = 17.0;', '2'],
    ['macos', 'macosx', 'MACOSX_DEPLOYMENT_TARGET = 14.0;', undefined],
    ['watchos', 'watchos', 'WATCHOS_DEPLOYMENT_TARGET = 10.0;', '4'],
    ['tvos', 'appletvos', 'TVOS_DEPLOYMENT_TARGET = 17.0;', '3'],
    ['visionos', 'xros', 'XROS_DEPLOYMENT_TARGET = 1.0;', '7'],
  ])(
    'generates %s with its SDK, deployment target, device family and test host',
    async (platform, sdk, minimum, family) => {
      const tree = createTreeWithEmptyWorkspace();
      await appleApplicationGenerator(tree, {
        ...options,
        deploymentTarget: undefined,
        platforms: platform,
      });
      const pbx =
        tree.read(
          'apps/apple/acme-tools-apple.xcodeproj/project.pbxproj',
          'utf8',
        ) ?? '';
      expect(pbx).toContain(`SDKROOT = ${sdk};`);
      expect(pbx).toContain(minimum);
      if (family) expect(pbx).toContain(`TARGETED_DEVICE_FAMILY = ${family};`);
      expect(pbx.includes('Contents/MacOS/')).toBe(platform === 'macos');
      expect(pbx.includes('ENABLE_HARDENED_RUNTIME')).toBe(
        platform === 'macos',
      );
      expect(
        readJson(tree, 'apps/apple/megamono.apple.json').platforms,
      ).toEqual([platform]);
      if (platform === 'watchos')
        expect(pbx).toContain('INFOPLIST_KEY_WKApplication = YES;');
    },
  );

  it('shares supported platforms while keeping watchOS in its own target', async () => {
    const tree = createTreeWithEmptyWorkspace();
    await appleApplicationGenerator(tree, {
      ...options,
      deploymentTarget: undefined,
      platforms: 'ios,macos,tvos,visionos,watchos',
      iosDeploymentTarget: '18.0',
    });
    const config = readJson(tree, 'apps/apple/megamono.apple.json');
    expect(config.schemes).toEqual({
      ios: 'acme-tools-apple-ios',
      macos: 'acme-tools-apple-ios',
      tvos: 'acme-tools-apple-ios',
      visionos: 'acme-tools-apple-ios',
      watchos: 'acme-tools-apple-watchos',
    });
    const pbx =
      tree.read(
        'apps/apple/acme-tools-apple.xcodeproj/project.pbxproj',
        'utf8',
      ) ?? '';
    expect(pbx).toContain('SDKROOT = auto;');
    expect(pbx).toContain('"TEST_HOST[sdk=macosx*]"');
    expect(pbx).toContain('"ENABLE_HARDENED_RUNTIME[sdk=macosx*]"');
    expect(pbx).toContain('IPHONEOS_DEPLOYMENT_TARGET = 18.0;');
    expect(
      tree.exists(
        'apps/apple/acme-tools-apple.xcodeproj/xcshareddata/xcschemes/acme-tools-apple-watchos.xcscheme',
      ),
    ).toBe(true);
  });

  it('creates one scheme and bundle per platform when separate targets are requested', async () => {
    const tree = createTreeWithEmptyWorkspace();
    await appleApplicationGenerator(tree, {
      ...options,
      deploymentTarget: undefined,
      platforms: 'ios,macos',
      targetLayout: 'separate',
      deviceFamily: 'iphone',
    });
    const config = readJson(tree, 'apps/apple/megamono.apple.json');
    expect(config.schemes).toEqual({
      ios: 'acme-tools-apple-ios',
      macos: 'acme-tools-apple-macos',
    });
    const pbx =
      tree.read(
        'apps/apple/acme-tools-apple.xcodeproj/project.pbxproj',
        'utf8',
      ) ?? '';
    expect(pbx).toContain(
      'PRODUCT_BUNDLE_IDENTIFIER = com.acme-tools.apple.ios;',
    );
    expect(pbx).toContain(
      'PRODUCT_BUNDLE_IDENTIFIER = com.acme-tools.apple.macos;',
    );
    expect(pbx).not.toContain('SDKROOT = auto;');
  });

  it('preserves a configured plugin when adding an application', async () => {
    const tree = createTreeWithEmptyWorkspace();
    const { writeJson } = await import('@nx/devkit');
    const configured = {
      plugin: '@megamono/nx-apple',
      options: {
        scope: 'acme-tools',
        destination: 'platform=macOS',
        archiveTargetName: 'release',
      },
    };
    writeJson(tree, 'nx.json', { plugins: [configured] });
    await appleApplicationGenerator(tree, options);
    expect(readJson(tree, 'nx.json').plugins).toEqual([configured]);
  });

  it.each([
    { platforms: 'android' },
    { platforms: 'ios,ios' },
    { platforms: '' },
    { platforms: 'ios,macos', deploymentTarget: '17.0' },
    { platforms: 'ipados', deviceFamily: 'iphone' },
    { platforms: 'macos', deviceFamily: 'ipad' },
    { platforms: 'ios', iosDeploymentTarget: 'latest' },
  ])('rejects invalid platform choices before writing: %j', async (invalid) => {
    const tree = createTreeWithEmptyWorkspace();
    const before = generatedFiles(tree);
    await expect(
      appleApplicationGenerator(tree, {
        ...options,
        deploymentTarget: undefined,
        ...invalid,
      } as Parameters<typeof appleApplicationGenerator>[1]),
    ).rejects.toThrow();
    expect(generatedFiles(tree)).toEqual(before);
  });
});
