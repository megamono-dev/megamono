import {
  formatFiles,
  names,
  normalizePath,
  updateJson,
  writeJson,
  type Tree,
} from '@nx/devkit';
import { createHash } from 'node:crypto';
import {
  APPLE_PLATFORM_PROFILES,
  appleSdkPlatform,
  normalizeApplePlatforms,
  normalizeAppleVersion,
  type AppleApplicationConfiguration,
  type ApplePlatform,
  type AppleSdkPlatform,
} from '../../lib/platforms';
import { updatesAgentsMap } from '../../lib/agents-map';
import { appTypeTag, withAppTypeTag } from '../../lib/app-type';
import type { AppleApplicationGeneratorSchema } from './schema';

interface AppTarget {
  name: string;
  platforms: ApplePlatform[];
  bundleIdentifier: string;
}
interface NormalizedOptions {
  projectName: string;
  xcodeProjectName: string;
  moduleName: string;
  appTypeName: string;
  directory: string;
  displayName: string;
  scope: string;
  tags: string[];
  skipFormat: boolean;
  configuration: AppleApplicationConfiguration;
  targets: AppTarget[];
}

function normalizeOptions(
  options: AppleApplicationGeneratorSchema,
): NormalizedOptions {
  const projectName = names(options.name?.trim() ?? '').fileName;
  if (!projectName || !/^[a-z0-9][a-z0-9-]*$/.test(projectName))
    throw new Error('Apple application name must contain letters or numbers.');
  const xcodeProjectName = options.xcodeProjectName?.trim() ?? projectName;
  if (!/^[A-Za-z0-9][A-Za-z0-9 _-]*$/.test(xcodeProjectName))
    throw new Error(
      'Xcode project name must contain letters, numbers, spaces, underscores or hyphens, without a path or .xcodeproj extension.',
    );
  const directory = normalizePath(options.directory?.trim() || 'apps/apple')
    .replace(/^\.\//, '')
    .replace(/\/$/, '');
  if (
    !directory ||
    directory.startsWith('/') ||
    directory.split('/').some((part) => part === '..' || part === '.')
  )
    throw new Error('Apple application directory must be workspace-relative.');
  const rawModule = names(xcodeProjectName).className;
  const moduleName = /^[A-Za-z_]/.test(rawModule)
    ? rawModule
    : `App${rawModule}`;
  const scope = options.scope?.trim() || 'shared';
  const bundleIdentifier =
    options.bundleIdentifier?.trim() || `com.${projectName}.app`;
  if (!/^[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+$/.test(bundleIdentifier))
    throw new Error(
      'Apple bundle identifier must use reverse-DNS components containing letters, numbers, or hyphens.',
    );
  const platforms = normalizeApplePlatforms(options.platforms);
  const targetLayout = options.targetLayout ?? 'multiplatform';
  if (!['multiplatform', 'separate'].includes(targetLayout))
    throw new Error('Apple targetLayout must be multiplatform or separate.');
  const deviceFamily =
    options.deviceFamily ??
    (platforms.includes('ipados') ? 'ipad' : 'universal');
  if (
    !['universal', 'iphone', 'ipad'].includes(deviceFamily) ||
    (platforms.includes('ipados') && deviceFamily !== 'ipad')
  )
    throw new Error(
      'Apple deviceFamily must be universal, iphone, or ipad; iPadOS requires ipad.',
    );
  if (
    options.deviceFamily !== undefined &&
    !platforms.some((platform) => appleSdkPlatform(platform) === 'ios')
  )
    throw new Error('Apple deviceFamily applies only to iOS/iPadOS targets.');
  if (options.deploymentTarget !== undefined && platforms.length !== 1)
    throw new Error(
      'deploymentTarget requires one platform; use the per-platform deployment options for multiple platforms.',
    );
  const deploymentTargets: Partial<Record<AppleSdkPlatform, string>> = {};
  for (const platform of platforms) {
    const sdk = appleSdkPlatform(platform);
    deploymentTargets[sdk] = normalizeAppleVersion(
      options[`${sdk}DeploymentTarget`] ??
        options.deploymentTarget ??
        APPLE_PLATFORM_PROFILES[sdk].deploymentTarget,
      `${sdk} deployment target`,
    );
  }
  const groups =
    targetLayout === 'separate'
      ? platforms.map((platform) => [platform])
      : [
          platforms.filter((platform) => platform !== 'watchos'),
          ...(platforms.includes('watchos') ? [['watchos' as const]] : []),
        ].filter((group) => group.length > 0);
  const targets: AppTarget[] = groups.map((group) => {
    const suffix = groups.length > 1 ? `-${group[0]}` : '';
    return {
      name: `${xcodeProjectName}${suffix}`,
      platforms: group,
      bundleIdentifier: `${bundleIdentifier}${groups.length > 1 ? `.${group[0]}` : ''}`,
    };
  });
  const configuration: AppleApplicationConfiguration = {
    schemaVersion: 1,
    platforms,
    targetLayout,
    deviceFamily,
    deploymentTargets,
    schemes: Object.fromEntries(
      targets.flatMap((target) =>
        target.platforms.map((platform) => [platform, target.name]),
      ),
    ),
  };
  return {
    projectName,
    xcodeProjectName,
    moduleName,
    appTypeName: `${moduleName}App`,
    directory,
    displayName: options.displayName?.trim() || xcodeProjectName,
    scope,
    tags: [
      ...new Set(
        withAppTypeTag(
          (
            options.tags ||
            `platform:apple,scope:${scope},type:app,visibility:internal`
          )
            .split(',')
            .map((tag) => tag.trim())
            .filter(Boolean),
          'apple',
        ),
      ),
    ].sort(),
    skipFormat: options.skipFormat ?? false,
    configuration,
    targets,
  };
}

// OpenStep project objects are deterministic and shared sources can belong to
// several native targets without duplicating application code.
type PbxValue = string | number | PbxValue[] | { [key: string]: PbxValue };
function pbxString(value: string): string {
  return `"${value.replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`;
}
function serialize(value: PbxValue): string {
  if (typeof value === 'number') return String(value);
  if (typeof value === 'string')
    return /^[A-Za-z0-9_./-]+$/.test(value) ? value : pbxString(value);
  if (Array.isArray(value))
    return `(${value.map(serialize).join(', ')}${value.length ? ',' : ''})`;
  return `{ ${Object.entries(value)
    .map(([key, entry]) => `${serialize(key)} = ${serialize(entry)};`)
    .join(' ')} }`;
}
function objectId(key: string): string {
  return createHash('sha256')
    .update(`megamono-apple:${key}`)
    .digest('hex')
    .slice(0, 24)
    .toUpperCase();
}

function platformSettings(
  options: NormalizedOptions,
  target: AppTarget,
): Record<string, PbxValue> {
  const sdks = target.platforms.map(appleSdkPlatform);
  const settings: Record<string, PbxValue> = {
    SDKROOT: sdks.length === 1 ? APPLE_PLATFORM_PROFILES[sdks[0]].sdk : 'auto',
    SUPPORTED_PLATFORMS: sdks
      .flatMap((sdk) => {
        const profile = APPLE_PLATFORM_PROFILES[sdk];
        return [
          profile.sdk,
          ...(profile.simulatorSdk ? [profile.simulatorSdk] : []),
        ];
      })
      .join(' '),
  };
  for (const sdk of sdks) {
    const profile = APPLE_PLATFORM_PROFILES[sdk];
    settings[profile.deploymentKey] = options.configuration.deploymentTargets[
      sdk
    ] as string;
    const family =
      sdk === 'ios'
        ? ({ universal: '1,2', iphone: '1', ipad: '2' } as const)[
            options.configuration.deviceFamily
          ]
        : profile.family;
    if (family)
      settings[
        sdks.length > 1
          ? `TARGETED_DEVICE_FAMILY[sdk=${sdk === 'visionos' ? 'xr' : sdk === 'ios' ? 'iphone' : profile.sdk.replace(/os$/, '')}*]`
          : 'TARGETED_DEVICE_FAMILY'
      ] = family;
  }
  return settings;
}

function renderProject(options: NormalizedOptions): string {
  const objects: Record<string, PbxValue> = {};
  const add = (
    key: string,
    isa: string,
    value: Record<string, PbxValue>,
  ): string => {
    const id = objectId(key);
    objects[id] = { isa, ...value };
    return id;
  };
  const source = (key: string, path: string) =>
    add(key, 'PBXFileReference', {
      lastKnownFileType: 'sourcecode.swift',
      path,
      sourceTree: '<group>',
    });
  const appFile = source('app-source', `${options.appTypeName}.swift`);
  const contentFile = source('content-source', 'ContentView.swift');
  const testFile = source('tests-source', `${options.moduleName}Tests.swift`);
  const appGroup = add('app-group', 'PBXGroup', {
    children: [appFile, contentFile],
    path: 'App',
    sourceTree: '<group>',
  });
  const testsGroup = add('tests-group', 'PBXGroup', {
    children: [testFile],
    path: 'Tests',
    sourceTree: '<group>',
  });
  const products: string[] = [];
  const targets: string[] = [];
  const attributes: Record<string, PbxValue> = {};
  const configurations = (key: string, settings: Record<string, PbxValue>) => {
    const configs = ['Debug', 'Release'].map((name) =>
      add(`${key}-${name}`, 'XCBuildConfiguration', {
        buildSettings: {
          ...settings,
          ...(name === 'Debug'
            ? {
                ENABLE_TESTABILITY: 'YES',
                SWIFT_OPTIMIZATION_LEVEL: '-Onone',
                SWIFT_ACTIVE_COMPILATION_CONDITIONS: 'DEBUG $(inherited)',
                GCC_OPTIMIZATION_LEVEL: '0',
                ONLY_ACTIVE_ARCH: 'YES',
              }
            : {
                SWIFT_COMPILATION_MODE: 'wholemodule',
                SWIFT_OPTIMIZATION_LEVEL: '-O',
                DEBUG_INFORMATION_FORMAT: 'dwarf-with-dsym',
              }),
        },
        name,
      }),
    );
    return add(`${key}-configurations`, 'XCConfigurationList', {
      buildConfigurations: configs,
      defaultConfigurationIsVisible: 0,
      defaultConfigurationName: 'Release',
    });
  };
  const phases = (key: string, files: string[]) => [
    add(`${key}-sources`, 'PBXSourcesBuildPhase', {
      buildActionMask: 2147483647,
      files: files.map((file) =>
        add(`${key}-${file}`, 'PBXBuildFile', { fileRef: file }),
      ),
      runOnlyForDeploymentPostprocessing: 0,
    }),
    add(`${key}-frameworks`, 'PBXFrameworksBuildPhase', {
      buildActionMask: 2147483647,
      files: [],
      runOnlyForDeploymentPostprocessing: 0,
    }),
    add(`${key}-resources`, 'PBXResourcesBuildPhase', {
      buildActionMask: 2147483647,
      files: [],
      runOnlyForDeploymentPostprocessing: 0,
    }),
  ];
  for (const target of options.targets) {
    const appProduct = add(`${target.name}-product`, 'PBXFileReference', {
      explicitFileType: 'wrapper.application',
      includeInIndex: 0,
      path: `${target.name}.app`,
      sourceTree: 'BUILT_PRODUCTS_DIR',
    });
    const testsName = `${target.name}Tests`;
    const testProduct = add(`${testsName}-product`, 'PBXFileReference', {
      explicitFileType: 'wrapper.cfbundle',
      includeInIndex: 0,
      path: `${testsName}.xctest`,
      sourceTree: 'BUILT_PRODUCTS_DIR',
    });
    products.push(appProduct, testProduct);
    const platform = platformSettings(options, target);
    const mac = target.platforms.includes('macos');
    const onlyMac = mac && target.platforms.length === 1;
    const appSettings: Record<string, PbxValue> = {
      ...platform,
      CODE_SIGN_STYLE: 'Automatic',
      CURRENT_PROJECT_VERSION: '1',
      GENERATE_INFOPLIST_FILE: 'YES',
      INFOPLIST_KEY_CFBundleDisplayName: options.displayName,
      LD_RUNPATH_SEARCH_PATHS: '$(inherited) @executable_path/Frameworks',
      MARKETING_VERSION: '1.0',
      PRODUCT_BUNDLE_IDENTIFIER: target.bundleIdentifier,
      PRODUCT_MODULE_NAME: options.moduleName,
      PRODUCT_NAME: '$(TARGET_NAME)',
      SWIFT_EMIT_LOC_STRINGS: 'YES',
      SKIP_INSTALL: 'NO',
      ...(mac
        ? {
            [onlyMac
              ? 'COMBINE_HIDPI_IMAGES'
              : 'COMBINE_HIDPI_IMAGES[sdk=macosx*]']: 'YES',
            [onlyMac
              ? 'ENABLE_HARDENED_RUNTIME'
              : 'ENABLE_HARDENED_RUNTIME[sdk=macosx*]']: 'YES',
            [onlyMac
              ? 'LD_RUNPATH_SEARCH_PATHS'
              : 'LD_RUNPATH_SEARCH_PATHS[sdk=macosx*]']:
              '$(inherited) @executable_path/../Frameworks',
          }
        : {}),
      ...(target.platforms.some((p) => appleSdkPlatform(p) === 'ios')
        ? {
            INFOPLIST_KEY_UILaunchScreen_Generation: 'YES',
            INFOPLIST_KEY_UIApplicationSceneManifest_Generation: 'YES',
            SUPPORTS_MACCATALYST: 'NO',
            SUPPORTS_MAC_DESIGNED_FOR_IPHONE_IPAD: 'NO',
            SUPPORTS_XR_DESIGNED_FOR_IPHONE_IPAD: 'NO',
          }
        : {}),
      ...(target.platforms.includes('watchos')
        ? {
            INFOPLIST_KEY_WKApplication: 'YES',
            INFOPLIST_KEY_WKRunsIndependentlyOfCompanionApp: 'YES',
          }
        : {}),
    };
    const appId = add(`${target.name}-app-target`, 'PBXNativeTarget', {
      buildConfigurationList: configurations(target.name, appSettings),
      buildPhases: phases(target.name, [appFile, contentFile]),
      buildRules: [],
      dependencies: [],
      name: target.name,
      productName: target.name,
      productReference: appProduct,
      productType: 'com.apple.product-type.application',
    });
    const proxy = add(`${target.name}-test-proxy`, 'PBXContainerItemProxy', {
      containerPortal: objectId('project'),
      proxyType: 1,
      remoteGlobalIDString: appId,
      remoteInfo: target.name,
    });
    const dependency = add(
      `${target.name}-test-dependency`,
      'PBXTargetDependency',
      { target: appId, targetProxy: proxy },
    );
    const testSettings = {
      ...platform,
      BUNDLE_LOADER: '$(TEST_HOST)',
      CODE_SIGN_STYLE: 'Automatic',
      GENERATE_INFOPLIST_FILE: 'YES',
      ENABLE_TESTING_SEARCH_PATHS: 'YES',
      PRODUCT_BUNDLE_IDENTIFIER: `${target.bundleIdentifier}.tests`,
      PRODUCT_MODULE_NAME: `${options.moduleName}Tests`,
      PRODUCT_NAME: '$(TARGET_NAME)',
      SKIP_INSTALL: 'YES',
      TEST_HOST: `$(BUILT_PRODUCTS_DIR)/${target.name}.app/${onlyMac ? 'Contents/MacOS/' : ''}${target.name}`,
      ...(mac && !onlyMac
        ? {
            'TEST_HOST[sdk=macosx*]': `$(BUILT_PRODUCTS_DIR)/${target.name}.app/Contents/MacOS/${target.name}`,
          }
        : {}),
    };
    const testId = add(`${target.name}-tests-target`, 'PBXNativeTarget', {
      buildConfigurationList: configurations(testsName, testSettings),
      buildPhases: phases(testsName, [testFile]),
      buildRules: [],
      dependencies: [dependency],
      name: testsName,
      productName: testsName,
      productReference: testProduct,
      productType: 'com.apple.product-type.bundle.unit-test',
    });
    targets.push(appId, testId);
    attributes[appId] = { CreatedOnToolsVersion: '26.0' };
    attributes[testId] = { CreatedOnToolsVersion: '26.0', TestTargetID: appId };
  }
  const productsGroup = add('products-group', 'PBXGroup', {
    children: products,
    name: 'Products',
    sourceTree: '<group>',
  });
  const mainGroup = add('main-group', 'PBXGroup', {
    children: [appGroup, testsGroup, productsGroup],
    sourceTree: '<group>',
  });
  const projectId = add('project', 'PBXProject', {
    attributes: {
      BuildIndependentTargetsInParallel: 1,
      LastSwiftUpdateCheck: '2660',
      LastUpgradeCheck: '2660',
      TargetAttributes: attributes,
    },
    buildConfigurationList: configurations('project', {
      ALWAYS_SEARCH_USER_PATHS: 'NO',
      CLANG_ENABLE_MODULES: 'YES',
      CLANG_ENABLE_OBJC_ARC: 'YES',
      GCC_C_LANGUAGE_STANDARD: 'gnu17',
      SWIFT_VERSION: '6.0',
    }),
    compatibilityVersion: 'Xcode 16.0',
    developmentRegion: 'en',
    hasScannedForEncodings: 0,
    knownRegions: ['en', 'Base'],
    mainGroup,
    productRefGroup: productsGroup,
    projectDirPath: '',
    projectRoot: '',
    targets,
  });
  return `// !$*UTF8*$!\n${serialize({ archiveVersion: 1, classes: {}, objectVersion: 77, objects, rootObject: projectId })}\n`;
}

function renderScheme(options: NormalizedOptions, target: AppTarget): string {
  const container = `container:${options.xcodeProjectName}.xcodeproj`;
  const ref = (test = false) =>
    `<BuildableReference BuildableIdentifier="primary" BlueprintIdentifier="${objectId(`${target.name}-${test ? 'tests' : 'app'}-target`)}" BuildableName="${target.name}${test ? 'Tests.xctest' : '.app'}" BlueprintName="${target.name}${test ? 'Tests' : ''}" ReferencedContainer="${container}"></BuildableReference>`;
  return `<?xml version="1.0" encoding="UTF-8"?>
<Scheme LastUpgradeVersion="2660" version="1.7">
  <BuildAction parallelizeBuildables="YES" buildImplicitDependencies="YES"><BuildActionEntries><BuildActionEntry buildForTesting="YES" buildForRunning="YES" buildForProfiling="YES" buildForArchiving="YES" buildForAnalyzing="YES">${ref()}</BuildActionEntry></BuildActionEntries></BuildAction>
  <TestAction buildConfiguration="Debug" selectedDebuggerIdentifier="Xcode.DebuggerFoundation.Debugger.LLDB" selectedLauncherIdentifier="Xcode.DebuggerFoundation.Launcher.LLDB" shouldUseLaunchSchemeArgsEnv="YES"><Testables><TestableReference skipped="NO" parallelizable="YES">${ref(true)}</TestableReference></Testables><MacroExpansion>${ref()}</MacroExpansion></TestAction>
  <LaunchAction buildConfiguration="Debug" selectedDebuggerIdentifier="Xcode.DebuggerFoundation.Debugger.LLDB" selectedLauncherIdentifier="Xcode.DebuggerFoundation.Launcher.LLDB" launchStyle="0" useCustomWorkingDirectory="NO" ignoresPersistentStateOnLaunch="NO" debugDocumentVersioning="YES" allowLocationSimulation="YES"><BuildableProductRunnable runnableDebuggingMode="0">${ref()}</BuildableProductRunnable></LaunchAction>
  <ProfileAction buildConfiguration="Release" shouldUseLaunchSchemeArgsEnv="YES" savedToolIdentifier="" useCustomWorkingDirectory="NO" debugDocumentVersioning="YES"><BuildableProductRunnable runnableDebuggingMode="0">${ref()}</BuildableProductRunnable></ProfileAction>
  <AnalyzeAction buildConfiguration="Debug"></AnalyzeAction><ArchiveAction buildConfiguration="Release" revealArchiveInOrganizer="YES"></ArchiveAction>
</Scheme>\n`;
}

function registerPlugin(tree: Tree, scope: string): void {
  updateJson(tree, 'nx.json', (nxJson: Record<string, unknown>) => {
    const plugins = Array.isArray(nxJson.plugins) ? [...nxJson.plugins] : [];
    const index = plugins.findIndex(
      (entry) =>
        entry === '@megamono/nx-apple' ||
        (typeof entry === 'object' &&
          entry !== null &&
          (entry as { plugin?: unknown }).plugin === '@megamono/nx-apple'),
    );
    if (index === -1)
      plugins.push({ plugin: '@megamono/nx-apple', options: { scope } });
    else if (typeof plugins[index] === 'string')
      plugins[index] = { plugin: '@megamono/nx-apple', options: { scope } };
    // An existing configured plugin owns its destinations, target names and scope.
    return { ...nxJson, plugins };
  });
}

function ignoreDerivedData(tree: Tree): void {
  const current = tree.read('.gitignore', 'utf8') ?? '';
  if (
    current
      .split(/\r?\n/)
      .some((line) => /^\/?\.nx(?:\/apple)?\/?$/.test(line.trim()))
  )
    return;
  tree.write(
    '.gitignore',
    `${current}${current && !current.endsWith('\n') ? '\n' : ''}\n# Xcode derived data from @megamono/nx-apple targets\n.nx/apple/\n`,
  );
}

async function generateAppleApplication(
  tree: Tree,
  schema: AppleApplicationGeneratorSchema,
): Promise<void> {
  if (!tree.exists('nx.json'))
    throw new Error('nx.json is required before generating an Apple app.');
  const options = normalizeOptions(schema);
  const root = options.directory;
  const files: Record<string, string> = {
    [`${root}/${options.xcodeProjectName}.xcodeproj/project.pbxproj`]:
      renderProject(options),
    ...Object.fromEntries(
      options.targets.map((target) => [
        `${root}/${options.xcodeProjectName}.xcodeproj/xcshareddata/xcschemes/${target.name}.xcscheme`,
        renderScheme(options, target),
      ]),
    ),
    [`${root}/App/${options.appTypeName}.swift`]: `import SwiftUI\n\n@main\nstruct ${options.appTypeName}: App {\n    var body: some Scene {\n        WindowGroup { ContentView() }\n    }\n}\n`,
    [`${root}/App/ContentView.swift`]: `import SwiftUI\n\nenum AppFeature {\n    static let title = ${JSON.stringify(options.displayName)}\n}\n\nstruct ContentView: View {\n    var body: some View {\n        VStack(spacing: 12) {\n            Image(systemName: "shippingbox").font(.largeTitle)\n            Text(AppFeature.title).font(.title)\n        }\n        .padding()\n#if os(macOS)\n        .frame(minWidth: 420, minHeight: 280)\n#endif\n    }\n}\n`,
    [`${root}/Tests/${options.moduleName}Tests.swift`]: `import XCTest\n@testable import ${options.moduleName}\n\nfinal class ${options.moduleName}Tests: XCTestCase {\n    func testApplicationTitleIsConfigured() {\n        XCTAssertFalse(AppFeature.title.isEmpty)\n    }\n}\n`,
    [`${root}/megamono.apple.json`]: `${JSON.stringify(options.configuration, null, 2)}\n`,
  };
  const configuration = {
    name: options.projectName,
    projectType: 'application',
    sourceRoot: `${root}/App`,
    tags: options.tags,
  };
  if (tree.children(root).length > 0) {
    const filesMatch = Object.entries(files).every(
      ([path, content]) => tree.read(path, 'utf8') === content,
    );
    let projectMatches = false;
    try {
      const existing = JSON.stringify(
        JSON.parse(tree.read(`${root}/project.json`, 'utf8') ?? ''),
      );
      // Apps from before `app:` tags are still the same app.
      const untagged = options.tags.filter(
        (tag) => tag !== appTypeTag('apple'),
      );
      projectMatches = [options.tags, untagged].some(
        (tags) => existing === JSON.stringify({ ...configuration, tags }),
      );
    } catch {
      /* Occupied or malformed projects remain application-owned. */
    }
    if (!filesMatch || !projectMatches)
      throw new Error(`Apple application directory is not empty: ${root}.`);
    registerPlugin(tree, options.scope);
    ignoreDerivedData(tree);
    return;
  }
  for (const [path, content] of Object.entries(files))
    tree.write(path, content);
  writeJson(tree, `${root}/project.json`, configuration);
  registerPlugin(tree, options.scope);
  ignoreDerivedData(tree);
  if (!options.skipFormat) await formatFiles(tree);
}
export const appleApplicationGenerator = updatesAgentsMap(
  generateAppleApplication,
);

export default appleApplicationGenerator;
