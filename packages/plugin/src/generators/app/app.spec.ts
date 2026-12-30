import { createTreeWithEmptyWorkspace } from '@nx/devkit/testing';
import { describe, expect, it, vi } from 'vitest';
import { APP_TYPES, appGenerator, AppGeneratorError } from './app';
import {
  addProjectConfiguration,
  logger,
  readJson,
  readProjectConfiguration,
  updateJson,
  updateProjectConfiguration,
  writeJson,
} from '@nx/devkit';
import { parse } from 'yaml';
import { runInNewContext } from 'node:vm';
import { ModuleKind, transpileModule } from 'typescript';
import compatibility from '../../../compatibility.json';

function workspace() {
  const tree = createTreeWithEmptyWorkspace();
  tree.write('pnpm-lock.yaml', 'lockfileVersion: 9\n');
  tree.write(
    'megamono.json',
    `${JSON.stringify({
      version: 1,
      conventions: {
        nestFeatureLibraries: true,
        docsLocation: 'centralized',
        packageManager: 'pnpm',
        rules: {},
      },
    })}\n`,
  );
  return tree;
}

function snapshot(tree: ReturnType<typeof workspace>): string {
  return tree
    .listChanges()
    .map(
      (change) =>
        `${change.type}:${change.path}:${change.content?.toString('utf8') ?? ''}`,
    )
    .sort()
    .join('\n');
}

/** The generated servers ignore a port that isn't an integer; so must e2e. */
function e2ePortCases(generated: number) {
  return [
    [undefined, 41001, '41001'],
    ['48123', 41001, '48123'],
    [undefined, '41001', String(generated)],
    [undefined, undefined, String(generated)],
  ] as const;
}

/** Run a generated e2e file against a megamono.json with these ports, or none. */
function evaluateGenerated(
  source: string,
  env: Record<string, string | undefined>,
  ports?: Record<string, unknown>,
  waited: number[] = [],
): unknown {
  const module = { exports: {} as unknown };
  const { outputText } = transpileModule(
    source.replace('import.meta.dirname', "'/workspace'"),
    { compilerOptions: { module: ModuleKind.CommonJS } },
  );
  runInNewContext(outputText, {
    module,
    exports: module.exports,
    process: { env },
    console: { log: () => undefined },
    require: (name: string) =>
      ({
        '@nx/devkit': {
          workspaceRoot: '/workspace',
          readJsonFile: () => {
            if (!ports) throw new Error('ENOENT: megamono.json');
            return { ports };
          },
        },
        '@nx/node/utils': {
          waitForPortOpen: async (port: number) => waited.push(port),
        },
        '@nx/playwright/preset': { nxE2EPreset: () => ({}) },
        '@playwright/test': {
          defineConfig: (config: unknown) => config,
          devices: {},
        },
      })[name],
  });
  return module.exports;
}

describe('app generator', () => {
  it('declares framework runtime packages where they are used and adds a production audit', async () => {
    const tree = workspace();
    await appGenerator(tree, {
      type: 'api',
      scope: 'acme',
      port: 4302,
      yes: true,
      interactive: false,
    });
    const api = readJson(tree, 'apps/api/package.json');
    for (const name of [
      '@nestjs/common',
      '@nestjs/core',
      'reflect-metadata',
      'rxjs',
    ])
      expect(api.dependencies).toHaveProperty(name);
    expect(api.dependencies).not.toHaveProperty('axios');
    // Only the generated e2e tests use axios, so no production closure has it.
    expect(
      readJson(tree, 'apps/api-e2e/package.json').devDependencies.axios,
    ).toBe(compatibility.scaffoldPackages.axios);
    expect(readJson(tree, 'package.json').dependencies).not.toHaveProperty(
      'axios',
    );
    expect(
      readJson(tree, 'packages/nest-home/package.json').dependencies,
    ).toHaveProperty('@nestjs/common');
    expect(readJson(tree, 'package.json').dependencies).toHaveProperty(
      '@nestjs/core',
    );
    expect(readProjectConfiguration(tree, 'acme-api').targets?.audit).toEqual({
      executor: '@megamono/plugin:audit-production',
      cache: false,
    });
  });

  it.each([
    ['.eslintrc.json', 'generate @nx/eslint:convert-to-flat-config\n'],
    ['.eslintrc.js', 'replace it with an eslint.config.mjs yourself'],
  ])('says how to replace %s before it writes a web app', async (path, fix) => {
    const tree = workspace();
    tree.write(path, '{}');
    const before = snapshot(tree);
    await expect(
      appGenerator(tree, {
        type: 'web',
        scope: 'acme',
        yes: true,
        interactive: false,
      }),
    ).rejects.toThrow(fix);
    expect(snapshot(tree)).toBe(before);
  });

  it('gives a second API app its own axios and keeps one the workspace already has', async () => {
    const generate = (
      tree: ReturnType<typeof workspace>,
      name: string,
      port: number,
    ) =>
      appGenerator(tree, {
        type: 'api',
        name,
        scope: 'acme',
        port,
        yes: true,
        interactive: false,
      });
    const tree = workspace();
    await generate(tree, 'one', 4302);
    await generate(tree, 'two', 4303);
    for (const name of ['one', 'two'])
      expect(
        readJson(tree, `apps/${name}-e2e/package.json`).devDependencies.axios,
      ).toBe(compatibility.scaffoldPackages.axios);

    const existing = workspace();
    updateJson(existing, 'package.json', (value) => ({
      ...value,
      dependencies: { ...value.dependencies, axios: '1.22.0' },
    }));
    await generate(existing, 'api', 4302);
    expect(readJson(existing, 'package.json').dependencies.axios).toBe(
      '1.22.0',
    );
  });

  it('gives every generated project inferred, project-relative lint', async () => {
    const tree = workspace();
    await appGenerator(tree, {
      type: 'site',
      scope: 'acme',
      styling: 'chakra',
      port: 4301,
      yes: true,
      interactive: false,
    });
    await appGenerator(tree, {
      type: 'api',
      scope: 'acme',
      port: 4302,
      yes: true,
      interactive: false,
    });
    const includes = (
      readJson(tree, 'nx.json').plugins as (
        string | { plugin: string; include?: string[] }
      )[]
    )
      .filter(
        (entry): entry is { plugin: string; include?: string[] } =>
          typeof entry !== 'string' && entry.plugin === '@nx/eslint/plugin',
      )
      .flatMap((entry) => entry.include ?? []);
    for (const root of [
      'packages/theme',
      'apps/site',
      'apps/site-e2e',
      'apps/api',
      'apps/api-e2e',
      'packages/nest-home',
    ])
      expect(includes).toContain(`${root}/**/*`);
    for (const name of [
      'acme-site-e2e',
      'acme-api',
      'acme-api-e2e',
      'acme-nest-home',
    ])
      expect(
        readProjectConfiguration(tree, name).targets?.lint,
      ).toBeUndefined();
  });

  it('uses an existing app-owned SDK without requiring a Root Expo declaration', async () => {
    const tree = workspace();
    updateJson(tree, 'package.json', (manifest) => ({
      ...manifest,
      dependencies: { react: '19.3.1', 'react-dom': '19.3.1' },
    }));
    tree.write(
      'apps/existing/package.json',
      '{"name":"@fixture/existing","dependencies":{"expo":"~54.0.38"}}',
    );
    addProjectConfiguration(tree, 'existing', {
      root: 'apps/existing',
      projectType: 'application',
    });
    await appGenerator(tree, {
      type: 'mobile',
      yes: true,
      interactive: false,
      skipInstall: true,
    });
    expect(readJson(tree, 'package.json').dependencies.expo).toBeUndefined();
    expect(
      readJson(tree, 'apps/mobile/package.json').dependencies,
    ).toMatchObject({
      expo: '~54.0.38',
      react: '19.1.0',
      'react-native': '0.81.5',
    });
    expect(readJson(tree, 'apps/existing/package.json').dependencies.expo).toBe(
      '~54.0.38',
    );
  });

  it('refuses conflicting workspace SDK owners before writes', async () => {
    const tree = workspace();
    for (const version of ['54.0.38', '55.0.32']) {
      const name = `sdk-${version.split('.')[0]}`;
      tree.write(
        `apps/${name}/package.json`,
        JSON.stringify({ name, dependencies: { expo: version } }),
      );
      addProjectConfiguration(tree, name, {
        root: `apps/${name}`,
        projectType: 'application',
      });
    }
    const before = snapshot(tree);
    await expect(
      appGenerator(tree, {
        type: 'mobile',
        yes: true,
        interactive: false,
        skipInstall: true,
      }),
    ).rejects.toMatchObject({ diagnosticCode: 'app-compatibility' });
    expect(snapshot(tree)).toBe(before);
  });
  it('keeps desktop Rust and JavaScript versions compatible after Cargo resolution', async () => {
    const tree = workspace();
    await appGenerator(tree, {
      type: 'desktop',
      yes: true,
      interactive: false,
      skipInstall: true,
    });
    const manifest = readJson(tree, 'apps/desktop/package.json');
    const cargo = tree.read('apps/desktop/src-tauri/Cargo.toml', 'utf8') ?? '';
    const rustCore = cargo.match(
      /^tauri = \{ version = "(~\d+\.\d+\.\d+)"/m,
    )?.[1];

    expect(rustCore).toBeDefined();
    expect(cargo).toContain('rust-version = "1.90"');
    expect(rustCore?.slice(1).split('.').slice(0, 2)).toEqual(
      manifest.dependencies['@tauri-apps/api'].split('.').slice(0, 2),
    );
    expect(cargo).toContain(
      `tauri-plugin-opener = "=${manifest.dependencies['@tauri-apps/plugin-opener']}"`,
    );
  });

  it('uses qualified framework versions instead of older Nx web defaults', async () => {
    const tree = workspace();
    await appGenerator(tree, {
      type: 'site',
      styling: 'css-modules',
      yes: true,
      interactive: false,
      skipInstall: true,
    });
    const root = readJson(tree, 'package.json');
    const app = readJson(tree, 'apps/site/package.json');
    const framework = {
      next: '16.4.6',
      react: '19.3.1',
      'react-dom': '19.3.1',
    };
    expect(root.dependencies).toMatchObject(framework);
    expect(app.dependencies).toMatchObject(framework);
    expect(root.devDependencies['eslint-config-next']).toBe('16.4.6');
  });

  it('retains existing workspace framework declarations when adding a web app', async () => {
    const tree = workspace();
    const framework = {
      next: '^15.5.18',
      react: '^18.3.1',
      'react-dom': '^18.3.1',
    };
    updateJson(tree, 'package.json', (value) => ({
      ...value,
      dependencies: { ...value.dependencies, ...framework },
      devDependencies: {
        ...value.devDependencies,
        'eslint-config-next': '^15.5.18',
      },
    }));
    await appGenerator(tree, {
      type: 'site',
      styling: 'css-modules',
      yes: true,
      interactive: false,
      skipInstall: true,
    });
    expect(readJson(tree, 'package.json').dependencies).toMatchObject(
      framework,
    );
    expect(readJson(tree, 'apps/site/package.json').dependencies).toMatchObject(
      framework,
    );
    expect(
      readJson(tree, 'package.json').devDependencies['eslint-config-next'],
    ).toBe('^15.5.18');
  });

  it('keeps a new mobile app on its Expo React lane without changing web dependencies', async () => {
    const tree = workspace();
    const framework = {
      react: '19.3.1',
      'react-dom': '19.3.1',
      expo: '~54.0.38',
      'react-native': '>=0.81.0 <0.82',
    };
    updateJson(tree, 'package.json', (value) => ({
      ...value,
      dependencies: { ...value.dependencies, ...framework },
    }));
    tree.write(
      'apps/site/package.json',
      JSON.stringify({
        name: '@fixture/site',
        dependencies: {
          next: '16.4.6',
          react: '19.3.1',
          'react-dom': '19.3.1',
        },
      }),
    );
    const web = tree.read('apps/site/package.json', 'utf8');
    await appGenerator(tree, {
      type: 'mobile',
      scope: 'fixture',
      yes: true,
      interactive: false,
      skipInstall: true,
    });
    expect(readJson(tree, 'package.json').dependencies).toMatchObject(
      framework,
    );
    expect(readJson(tree, 'apps/site/package.json')).toEqual(
      JSON.parse(web ?? '{}'),
    );
    expect(
      readJson(tree, 'apps/mobile/package.json').dependencies,
    ).toMatchObject({
      expo: '~54.0.38',
      react: '19.1.0',
      'react-dom': '19.1.0',
      'react-native': '0.81.5',
    });
    expect(readJson(tree, 'apps/mobile/app.json').expo).toMatchObject({
      newArchEnabled: true,
      android: { edgeToEdgeEnabled: true },
    });
    expect(
      readJson(tree, 'apps/mobile/package.json').devDependencies[
        'react-test-renderer'
      ],
    ).toBe('19.1.0');
    for (const name of [
      '@testing-library/react-native',
      'jest-expo',
      'react-test-renderer',
    ]) {
      expect(
        readJson(tree, 'apps/mobile/package.json').dependencies[name],
      ).toBeUndefined();
      expect(
        readJson(tree, 'apps/mobile/package.json').devDependencies[name],
      ).toBeDefined();
      expect(
        readJson(tree, 'package.json').devDependencies[name],
      ).toBeUndefined();
    }
    expect(
      readJson(tree, 'apps/mobile/package.json').dependencies[
        '@expo/vector-icons'
      ],
    ).toBeUndefined();
    expect(
      readJson(tree, 'apps/mobile/package.json').dependencies[
        '@expo/metro-config'
      ],
    ).toBeUndefined();
    expect(
      readJson(tree, 'apps/mobile/package.json').expo.autolinking.exclude,
    ).toEqual(['react', 'react-dom']);
    expect(
      readJson(tree, 'package.json').dependencies['@expo/vector-icons'],
    ).toBeUndefined();
    const calls: unknown[][] = [];
    const defaults = {
      projectRoot: '/fixture/apps/mobile',
      watchFolders: ['/fixture/owned-by-expo'],
      transformer: { assetRegistryPath: 'expo-owned' },
      resolver: {
        nodeModulesPaths: [
          '/fixture/apps/mobile/node_modules',
          '/fixture/node_modules',
        ],
        assetExts: ['png', 'svg'],
        sourceExts: ['ts', 'tsx'],
        resolveRequest: (...args: unknown[]) => {
          calls.push(args);
          return 'expo-resolved';
        },
      },
    };
    const sandbox = {
      __dirname: '/fixture/apps/mobile',
      module: { exports: undefined as unknown },
      require: Object.assign(
        (name: string) => {
          expect(name).toBe('expo/metro-config');
          return { getDefaultConfig: () => defaults };
        },
        {
          resolve: (name: string) =>
            `/fixture/apps/mobile/${name.replace(/^\.\//, '')}`,
        },
      ),
    };
    runInNewContext(
      tree.read('apps/mobile/metro.config.js', 'utf8') ?? '',
      sandbox,
    );
    const metro = sandbox.module.exports as typeof defaults;
    expect(metro.projectRoot).toBe(defaults.projectRoot);
    expect(metro.watchFolders).toEqual(['/fixture/owned-by-expo']);
    expect(metro.resolver.nodeModulesPaths).toEqual(
      defaults.resolver.nodeModulesPaths,
    );
    expect(metro.transformer.assetRegistryPath).toBe('expo-owned');
    const context = {
      originModulePath: '/fixture/node_modules/react-native/index.js',
    };
    expect(
      metro.resolver.resolveRequest(context, 'react/jsx-runtime', 'ios'),
    ).toBe('expo-resolved');
    expect(calls[0]).toEqual([
      { ...context, originModulePath: '/fixture/apps/mobile/index.js' },
      'react/jsx-runtime',
      'ios',
    ]);
    metro.resolver.resolveRequest(context, 'react-native', 'android');
    expect(calls[1]).toEqual([context, 'react-native', 'android']);
    const jestSandbox = {
      module: { exports: undefined as unknown },
      __dirname: '/fixture/apps/mobile',
      require: Object.assign(
        (name: string) => {
          // The project's own lint refuses Node's modules here.
          throw new Error(`jest.config.cts requires ${name}.`);
        },
        {
          resolve: (name: string) =>
            `/fixture/apps/mobile/node_modules/${name}`,
        },
      ),
    };
    runInNewContext(
      tree.read('apps/mobile/jest.config.cts', 'utf8') ?? '',
      jestSandbox,
    );
    const jestConfig = jestSandbox.module.exports as {
      moduleNameMapper: Record<string, string>;
    };
    expect(jestConfig.moduleNameMapper['^react$']).toBe(
      '/fixture/apps/mobile/node_modules/react',
    );
    expect(jestConfig.moduleNameMapper['^react/(.*)$']).toBe(
      '/fixture/apps/mobile/node_modules/react/$1',
    );
    expect(jestConfig.moduleNameMapper['^react-dom/(.*)$']).toBe(
      '/fixture/apps/mobile/node_modules/react-dom/$1',
    );
    expect(jestConfig.moduleNameMapper['^react-test-renderer/(.*)$']).toBe(
      '/fixture/apps/mobile/node_modules/react-test-renderer/$1',
    );
    expect(jestConfig.moduleNameMapper['[.]svg$']).toBe(
      '@nx/expo/plugins/jest/svg-mock',
    );
  });

  it.each([
    ['55.0.32', undefined],
    ['56.0.24', '0.85.3'],
    ['57.0.34', '0.86.3'],
  ])(
    'selects the native Jest preset for Expo %s only when required',
    async (expo, expected) => {
      const tree = workspace();
      const preset = '@react-native/jest-preset';
      updateJson(tree, 'package.json', (manifest) => ({
        ...manifest,
        dependencies: { ...manifest.dependencies, expo },
        devDependencies: { ...manifest.devDependencies, [preset]: '0.85.0' },
      }));
      await appGenerator(tree, {
        type: 'mobile',
        scope: 'fixture',
        yes: true,
        interactive: false,
        skipInstall: true,
      });
      const app = readJson(tree, 'apps/mobile/package.json');
      expect(app.devDependencies[preset]).toBe(expected);
      expect(app.dependencies[preset]).toBeUndefined();
      expect(readJson(tree, 'package.json').devDependencies[preset]).toBe(
        '0.85.0',
      );
    },
  );

  it('uses Expo’s transform rules inside the Bun store without transforming unrelated modules', async () => {
    const tree = workspace();
    tree.delete('pnpm-lock.yaml');
    tree.write('bun.lock', '{}');
    updateJson(tree, 'package.json', (manifest) => ({
      ...manifest,
      packageManager: 'bun@1.4.4',
    }));
    await appGenerator(tree, {
      type: 'mobile',
      scope: 'fixture',
      yes: true,
      interactive: false,
      skipInstall: true,
    });
    const ignore = [
      '/node_modules/(?!(.pnpm|react-native|@react-native|expo))',
      '/node_modules/@react-native/babel-preset/',
    ];
    const sandbox = {
      module: { exports: {} as { transformIgnorePatterns?: string[] } },
      __dirname: '/fixture/apps/mobile',
      require: Object.assign(
        (name: string) => {
          expect(name).toBe('jest-expo/jest-preset');
          return { transformIgnorePatterns: [...ignore] };
        },
        {
          resolve: (name: string) =>
            '/fixture/apps/mobile/node_modules/' + name,
        },
      ),
    };
    runInNewContext(
      tree.read('apps/mobile/jest.config.cts', 'utf8') ?? '',
      sandbox,
    );
    const patterns = sandbox.module.exports.transformIgnorePatterns;
    expect(patterns).toHaveLength(ignore.length);
    const skipped = (file: string) =>
      patterns?.some((pattern) => new RegExp(pattern).test(file));
    const prefix =
      '/node_modules/.bun/@react-native+jest-preset@0.86.3/node_modules/';
    expect(skipped(prefix + '@react-native/jest-preset/jest/setup.js')).toBe(
      false,
    );
    expect(skipped('/node_modules/expo/src/Expo.ts')).toBe(false);
    expect(skipped(prefix + '@react-native/babel-preset/index.js')).toBe(true);
    expect(
      skipped('/node_modules/.bun/other@1/node_modules/other/index.js'),
    ).toBe(true);
    expect(skipped('/node_modules/.bundled/index.js')).toBe(true);
  });

  it('selects the maintained SDK for a new mobile app and retains every pre-existing root declaration', async () => {
    const tree = workspace();
    const owned = {
      dependencies: {
        react: '19.3.1',
        'react-dom': '19.3.1',
        '@nx/react-native': '23.3.1',
        'babel-preset-expo': '99.0.0',
        'expo-splash-screen': '99.0.0',
      },
      devDependencies: {
        '@types/react': '19.3.0',
        'react-test-renderer': '19.3.1',
        'jest-expo': '~55.0.18',
        '@testing-library/react-native': '~13.1.0',
      },
      peerDependencies: { 'some-public-peer': '>=1 <2' },
      optionalDependencies: { 'some-optional-peer': '^1.0.0' },
    };
    updateJson(tree, 'package.json', (manifest) => ({ ...manifest, ...owned }));
    await appGenerator(tree, {
      type: 'mobile',
      scope: 'fixture',
      yes: true,
      interactive: false,
      skipInstall: true,
    });
    expect(readJson(tree, 'package.json')).toMatchObject(owned);
    expect(
      readJson(tree, 'package.json').dependencies['@types/react'],
    ).toBeUndefined();
    expect(
      readJson(tree, 'package.json').devDependencies['babel-preset-expo'],
    ).toBeUndefined();
    const app = readJson(tree, 'apps/mobile/package.json');
    expect(app.dependencies).toMatchObject({
      expo: '57.0.34',
      react: '19.2.3',
      'react-dom': '19.2.3',
      'react-native': '0.86.3',
    });
    expect(app.devDependencies['react-test-renderer']).toBe('19.2.3');
    expect(app.devDependencies['jest-expo']).toBe('~57.0.6');
    expect(app.devDependencies['@react-native/jest-preset']).toBe('0.86.3');
    expect(
      readJson(tree, 'package.json').devDependencies[
        '@react-native/jest-preset'
      ],
    ).toBeUndefined();
    expect(app.devDependencies['babel-preset-expo']).toBe('~57.0.17');
    expect(app.devDependencies['@types/react']).toBe('~19.2.0');
    expect(app.dependencies['expo-splash-screen']).toBe('~57.0.12');
    expect(
      readJson(tree, 'apps/mobile/app.json').expo.android.edgeToEdgeEnabled,
    ).toBeUndefined();
    expect(
      readJson(tree, 'apps/mobile/app.json').expo.newArchEnabled,
    ).toBeUndefined();
    // A strict workspace refuses parameters without a type.
    expect(tree.read('apps/mobile/src/test-setup.ts', 'utf8')).toContain(
      'defineGlobal = (name: string, value: unknown) =>',
    );
    expect(Object.values(app.dependencies)).not.toContain('*');
    expect(app.devDependencies['@testing-library/react-native']).toBe(
      '~13.2.0',
    );
  });

  it('keeps fresh SDK runtime packages local when the existing web app uses React 18', async () => {
    const tree = workspace();
    updateJson(tree, 'package.json', (manifest) => ({
      ...manifest,
      dependencies: { react: '18.3.1', 'react-dom': '18.3.1' },
      devDependencies: { '@types/react': '18.3.23' },
    }));
    await appGenerator(tree, {
      type: 'mobile',
      yes: true,
      interactive: false,
      skipInstall: true,
    });
    const root = readJson(tree, 'package.json');
    expect(root.dependencies).toMatchObject({
      react: '18.3.1',
      'react-dom': '18.3.1',
    });
    expect(root.dependencies.expo).toBeUndefined();
    expect(root.dependencies['react-native']).toBeUndefined();
    expect(root.dependencies['expo-splash-screen']).toBeUndefined();
    expect(root.devDependencies['@expo/cli']).toBeUndefined();
    const app = readJson(tree, 'apps/mobile/package.json');
    expect(app.dependencies).toMatchObject({
      expo: '57.0.34',
      react: '19.2.3',
      'react-native': '0.86.3',
      'expo-splash-screen': '~57.0.12',
    });
    expect(app.devDependencies).toMatchObject({
      'babel-preset-expo': '~57.0.17',
      '@types/react': '~19.2.0',
      '@expo/cli': '^57.0.35',
    });
  });

  it.each(['latest', 'file:../expo', '*', '>=0', '>=54 <57', '^59.0.0'])(
    'refuses an ambiguous or conflicting existing Expo declaration without keeping probe writes: %s',
    async (expo) => {
      const tree = workspace();
      updateJson(tree, 'package.json', (manifest) => ({
        ...manifest,
        dependencies: { expo, react: '19.3.1' },
      }));
      const before = snapshot(tree);
      await expect(
        appGenerator(tree, {
          type: 'mobile',
          yes: true,
          interactive: false,
          skipInstall: true,
        }),
      ).rejects.toMatchObject({ diagnosticCode: 'app-compatibility' });
      expect(snapshot(tree)).toBe(before);
    },
  );

  it('refuses a conflicting native runtime without introducing a second SDK lane', async () => {
    const tree = workspace();
    updateJson(tree, 'package.json', (manifest) => ({
      ...manifest,
      dependencies: { expo: '~54.0.38', 'react-native': '0.85.3' },
    }));
    const before = snapshot(tree);
    await expect(
      appGenerator(tree, {
        type: 'mobile',
        yes: true,
        interactive: false,
        skipInstall: true,
      }),
    ).rejects.toMatchObject({ diagnosticCode: 'app-compatibility' });
    expect(snapshot(tree)).toBe(before);
  });

  it('refuses an unbounded native runtime declaration before writes', async () => {
    const tree = workspace();
    updateJson(tree, 'package.json', (manifest) => ({
      ...manifest,
      dependencies: { expo: '~54.0.38', 'react-native': '*' },
    }));
    const before = snapshot(tree);
    await expect(
      appGenerator(tree, {
        type: 'mobile',
        yes: true,
        interactive: false,
        skipInstall: true,
      }),
    ).rejects.toMatchObject({ diagnosticCode: 'app-compatibility' });
    expect(snapshot(tree)).toBe(before);
  });

  it('registers inference only for the new app without migrating other projects', async () => {
    const tree = workspace();
    const existing = {
      plugin: '@nx/expo/plugin',
      include: ['apps/legacy/**'],
      options: { exportTargetName: 'bundle', buildTargetName: 'cloud-build' },
    };
    updateJson(tree, 'nx.json', (nx) => ({ ...nx, plugins: [existing] }));
    await appGenerator(tree, {
      type: 'mobile',
      scope: 'fixture',
      yes: true,
      interactive: false,
      skipInstall: true,
    });
    expect(readJson(tree, 'nx.json').plugins).toEqual([
      existing,
      {
        plugin: '@nx/expo/plugin',
        options: existing.options,
        include: [
          'apps/mobile/app.json',
          'apps/mobile/app.config.js',
          'apps/mobile/app.config.ts',
        ],
      },
    ]);
    const project = readProjectConfiguration(tree, 'fixture-mobile');
    expect(project.targets?.bundle).toEqual({
      dependsOn: ['^bundle', 'expo-doctor'],
    });
    expect(project.targets?.['cloud-build']).toEqual({
      dependsOn: ['expo-doctor'],
    });
    expect(project.targets?.['sync-deps']).toBeUndefined();
  });

  it('reuses equivalent unscoped Expo policies and refuses conflicting policies before writes', async () => {
    const tree = workspace();
    updateJson(tree, 'nx.json', (nx) => ({
      ...nx,
      plugins: [
        '@nx/expo/plugin',
        {
          plugin: '@nx/expo/plugin',
          include: ['apps/other/**'],
          options: { exportTargetName: 'export' },
        },
      ],
    }));
    await appGenerator(tree, {
      type: 'mobile',
      scope: 'fixture',
      yes: true,
      interactive: false,
      skipInstall: true,
    });
    expect(readJson(tree, 'nx.json').plugins).toHaveLength(2);
    const conflict = workspace();
    updateJson(conflict, 'nx.json', (nx) => ({
      ...nx,
      plugins: [
        '@nx/expo/plugin',
        {
          plugin: '@nx/expo/plugin',
          include: ['apps/other/**'],
          options: { exportTargetName: 'bundle' },
        },
      ],
    }));
    const before = snapshot(conflict);
    await expect(
      appGenerator(conflict, {
        type: 'mobile',
        yes: true,
        interactive: false,
        skipInstall: true,
      }),
    ).rejects.toMatchObject({ diagnosticCode: 'app-compatibility' });
    expect(snapshot(conflict)).toBe(before);
  });

  it.each([
    'devDependencies',
    'peerDependencies',
    'optionalDependencies',
  ] as const)(
    'retains caller-owned Expo declarations in %s while selecting its SDK lane',
    async (section) => {
      const tree = workspace();
      updateJson(tree, 'package.json', (manifest) => ({
        ...manifest,
        dependencies: { react: '19.3.1', 'react-dom': '19.3.1' },
        [section]: { expo: '~54.0.38' },
      }));
      await appGenerator(tree, {
        type: 'mobile',
        yes: true,
        interactive: false,
        skipInstall: true,
      });
      const root = readJson(tree, 'package.json');
      expect(root[section].expo).toBe('~54.0.38');
      expect(root.dependencies.expo).toBeUndefined();
      expect(
        readJson(tree, 'apps/mobile/package.json').dependencies,
      ).toMatchObject({
        expo: '~54.0.38',
        react: '19.1.0',
        'react-dom': '19.1.0',
        'react-native': '0.81.5',
      });
    },
  );

  it('registers desktop packages without changing trailing pnpm policies', async () => {
    const tree = workspace();
    tree.write(
      'pnpm-workspace.yaml',
      "# Reviewed policy\npackages:\n  - 'packages/*'\nallowBuilds:\n  esbuild: true # approved\nminimumReleaseAgeExclude:\n  - '@megamono/plugin@0.0.1'\n",
    );
    await appGenerator(tree, {
      type: 'desktop',
      scope: 'fixture',
      yes: true,
      interactive: false,
      skipInstall: true,
    });
    const source = tree.read('pnpm-workspace.yaml', 'utf8')!;
    expect(parse(source)).toEqual({
      packages: ['packages/*', 'apps/*'],
      allowBuilds: { esbuild: true },
      minimumReleaseAgeExclude: ['@megamono/plugin@0.0.1'],
    });
    expect(source).toContain('# Reviewed policy');
    expect(source).toContain('# approved');
  });
  it.each([undefined, 'Quickzones'])(
    'uses the app basename or explicit extension display name: %s',
    async (displayName) => {
      const tree = workspace();
      await appGenerator(tree, {
        type: 'extension',
        name: 'browser',
        workspaceName: 'quickzones-int-source',
        displayName,
        yes: true,
        interactive: false,
        skipInstall: true,
      });
      expect(tree.read('apps/browser/wxt.config.ts', 'utf8')).toContain(
        `name: '${displayName ?? 'browser'}'`,
      );
      expect(tree.read('apps/browser/wxt.config.ts', 'utf8')).not.toContain(
        'quickzones-int-source',
      );
    },
  );
  it('preserves pnpm policy comments and skips deferred installation on request', async () => {
    const tree = workspace();
    tree.write(
      'pnpm-workspace.yaml',
      "# Reviewed workspace\npackages:\n  - 'apps/*' # app roots\nallowBuilds:\n  prisma: true # reviewed engine\n",
    );
    tree.write('.npmrc', 'store-dir=/existing/store\n');
    const callback = await appGenerator(tree, {
      type: 'site',
      scope: 'fixture',
      styling: 'css-modules',
      yes: true,
      interactive: false,
      skipInstall: true,
    });
    expect(callback()).toBeUndefined();
    expect(tree.read('.npmrc', 'utf8')).toBe('store-dir=/existing/store\n');
    expect(tree.read('pnpm-workspace.yaml', 'utf8')).toContain(
      '# Reviewed workspace',
    );
    expect(tree.read('pnpm-workspace.yaml', 'utf8')).toContain(
      '# reviewed engine',
    );
    expect(tree.exists('apps/site/src/pages/index.tsx')).toBe(true);
  });

  it.each([
    'chakra',
    'emotion',
    'css-modules',
    'inline',
    'tailwind',
    'panda',
    'stylex',
  ] as const)(
    'generates App Router %s behind a client boundary and preserves reruns',
    async (styling) => {
      const tree = workspace();
      const options = {
        type: 'site' as const,
        router: 'app' as const,
        styling,
        scope: 'fixture',
        interactive: false,
        yes: true,
      };
      await appGenerator(tree, options);
      expect(tree.read('apps/site/eslint.config.mjs', 'utf8')).toContain(
        "ignores: ['**/next-env.d.ts', '**/.next/**']",
      );
      if (styling === 'chakra') {
        expect(
          JSON.parse(tree.read('packages/theme/package.json', 'utf8') ?? '{}')
            .exports,
        ).toEqual({
          '.': { types: './src/index.ts', default: './src/index.ts' },
          './config': {
            types: './src/lib/config.ts',
            default: './src/lib/config.ts',
          },
        });
      }
      expect(tree.exists('apps/site/src/pages')).toBe(false);
      const layout = tree.read('apps/site/src/app/layout.tsx', 'utf8') ?? '';
      expect(layout).toContain('export const metadata');
      expect(layout).not.toContain('megamonoSystem');
      expect(layout).not.toContain('use client');
      expect(tree.read('apps/site/src/app/providers.tsx', 'utf8')).toContain(
        'use client',
      );
      expect(
        tree.read('apps/site/src/app/billboard.tsx', 'utf8'),
      ).not.toContain('next/head');
      expect(tree.read('apps/site/src/app/page.tsx', 'utf8')).toContain(
        "from './billboard'",
      );
      if (styling === 'chakra') {
        expect(tree.read('apps/site/src/app/providers.tsx', 'utf8')).toContain(
          'value={megamonoSystem}',
        );
        tree.write(
          'packages/theme/src/lib/config.ts',
          '// application-owned customization\n',
        );
      }
      if (styling === 'panda') {
        expect(tree.read('apps/site/eslint.config.mjs', 'utf8')).toContain(
          "ignores: ['**/styled-system/**']",
        );
      }
      const before = snapshot(tree);
      await appGenerator(tree, options);
      expect(snapshot(tree)).toBe(before);
      await expect(
        appGenerator(tree, { ...options, router: 'pages' }),
      ).rejects.toThrow('different router');
    },
  );

  it('rejects router options on non-web applications before writing', async () => {
    const tree = workspace();
    const before = snapshot(tree);
    await expect(
      appGenerator(tree, {
        type: 'api',
        router: 'app',
        interactive: false,
        yes: true,
      }),
    ).rejects.toThrow('only to web/site');
    expect(snapshot(tree)).toBe(before);
  });

  it('composes the maintained web preset and is idempotent', async () => {
    const tree = workspace();
    writeJson(tree, 'tsconfig.base.json', {
      compilerOptions: { lib: ['es2023'] },
    });
    await appGenerator(tree, {
      type: 'web',
      scope: 'fixture',
      workspaceName: 'Fixture',
      interactive: false,
      yes: true,
    });

    expect(tree.exists('apps/web/src/pages/index.tsx')).toBe(true);
    expect(tree.read('apps/web/src/pages/index.tsx', 'utf8')).toContain(
      'Fixture is ready to build.',
    );
    expect(tree.read('apps/web/src/pages/index.module.css', 'utf8')).toContain(
      '.main',
    );
    expect(tree.children('apps')).toEqual(['web', 'web-e2e']);
    expect(tree.read('apps/web/eslint.config.mjs', 'utf8')).toContain(
      "ignores: ['**/next-env.d.ts', '**/.next/**']",
    );
    expect(tree.read('apps/web-e2e/package.json', 'utf8')).toContain(
      '"name": "fixture-web-e2e"',
    );
    expect(tree.read('apps/web-e2e/playwright.config.mts', 'utf8')).toContain(
      'pnpm exec nx run fixture-web:serve --port=${port}',
    );
    expect(tree.read('apps/web-e2e/playwright.config.mts', 'utf8')).toContain(
      "process.env['PORT'] || String(configuredPort() ?? 45451)",
    );
    for (const [port, configured, expected] of e2ePortCases(45451)) {
      const { default: config } = evaluateGenerated(
        tree.read('apps/web-e2e/playwright.config.mts', 'utf8') ?? '',
        { PORT: port },
        { web: configured },
      ) as { default: { use: { baseURL: string } } };
      expect(config.use.baseURL).toBe(`http://localhost:${expected}`);
    }
    expect(
      evaluateGenerated(
        tree.read('apps/web-e2e/playwright.config.mts', 'utf8') ?? '',
        {},
      ),
    ).toMatchObject({
      default: {
        use: { baseURL: 'http://localhost:45451' },
        // Nx needs up to 6 seconds to stop a server that ignores the signal.
        webServer: { gracefulShutdown: { signal: 'SIGTERM', timeout: 15_000 } },
      },
    });
    // The spec runs code in the page, and the config reads process.env.
    expect(
      readJson(tree, 'apps/web-e2e/tsconfig.json').compilerOptions,
    ).toMatchObject({
      lib: ['es2023', 'DOM', 'DOM.Iterable'],
      types: ['node'],
    });
    // The generated platform boundary rejects Node built-ins in web projects.
    expect(
      tree.read('apps/web-e2e/playwright.config.mts', 'utf8'),
    ).not.toContain("from 'node:");
    expect(
      readProjectConfiguration(tree, 'fixture-web').targets?.serve,
    ).toMatchObject({
      executor: 'nx:run-commands',
      options: { command: 'node scripts/next-server.cjs dev', cwd: 'apps/web' },
    });

    const app = readProjectConfiguration(tree, 'fixture-web');
    expect(app.tags).toContain('app:web');
    expect(
      readProjectConfiguration(tree, 'fixture-web-e2e').tags,
    ).not.toContain('app:web');

    const again = () =>
      appGenerator(tree, {
        type: 'web',
        scope: 'fixture',
        workspaceName: 'Fixture',
        interactive: false,
        yes: true,
      });
    const first = snapshot(tree);
    await again();
    expect(snapshot(tree)).toBe(first);

    // Without the tag, or with one set by hand, it's still the same app.
    const retag = (type?: string) =>
      updateProjectConfiguration(tree, 'fixture-web', {
        ...app,
        tags: [
          ...(app.tags ?? []).filter((tag) => tag !== 'app:web'),
          ...(type ? [type] : []),
        ],
      });
    for (const type of [undefined, 'app:site', 'app:storefront']) {
      retag(type);
      const before = snapshot(tree);
      await again();
      expect(snapshot(tree)).toBe(before);
    }
  });

  it.each(APP_TYPES)('plans one app:%s tag', async (type) => {
    const info = vi.spyOn(logger, 'info').mockImplementation(() => undefined);
    try {
      await appGenerator(workspace(), {
        type,
        interactive: false,
        yes: true,
        dryRun: true,
      });
      const plan = info.mock.calls.flat().join('\n');
      expect(plan.match(/\bapp:[a-z]+/g)).toEqual([`app:${type}`]);
    } finally {
      info.mockRestore();
    }
  });

  it('gives a new Chakra theme peer ownership and bundler typechecking', async () => {
    const tree = workspace();
    await appGenerator(tree, {
      type: 'site',
      scope: 'fixture',
      styling: 'chakra',
      yes: true,
      interactive: false,
      skipInstall: true,
    });
    const theme = readJson(tree, 'packages/theme/package.json');
    const app = readJson(tree, 'apps/site/package.json');
    expect(theme.dependencies?.['@chakra-ui/react']).toBeUndefined();
    expect(theme.dependencies?.['@emotion/react']).toBeUndefined();
    expect(theme.peerDependencies).toMatchObject({
      react: app.dependencies.react,
      '@chakra-ui/react': app.dependencies['@chakra-ui/react'],
      '@emotion/react': app.dependencies['@emotion/react'],
    });
    expect(theme.devDependencies).toMatchObject(theme.peerDependencies);
    expect(theme.exports['./config']).toEqual({
      types: './src/lib/config.ts',
      default: './src/lib/config.ts',
    });
    expect(tree.read('packages/theme/src/lib/config.ts', 'utf8')).toContain(
      'import type { SystemConfig }',
    );
    expect(readJson(tree, 'packages/theme/tsconfig.lib.json')).toMatchObject({
      compilerOptions: {
        module: 'ESNext',
        moduleResolution: 'Bundler',
        skipLibCheck: true,
      },
      exclude: expect.arrayContaining(['src/**/*.spec.*', 'src/**/*.test.*']),
    });
    expect(tree.read('apps/site/next.config.js', 'utf8')).not.toContain(
      'withNx',
    );
    expect(tree.exists('apps/site/index.d.ts')).toBe(false);
    expect(
      readJson(tree, 'apps/site/tsconfig.json').compilerOptions.skipLibCheck,
    ).toBe(true);
    expect(
      readProjectConfiguration(tree, 'fixture-site').targets?.build,
    ).toMatchObject({ dependsOn: ['^build', '^typecheck'] });
    expect(tree.read('apps/site/eslint.config.mjs', 'utf8')).toContain(
      "nodeFiles: ['scripts/next-server.cjs']",
    );
    expect(tree.read('apps/site/scripts/next-server.cjs', 'utf8')).toContain(
      'process.env.PORT',
    );
  });

  it.each(['pages', 'app'] as const)(
    'binds shared theme data to each %s app runtime',
    async (router) => {
      const tree = workspace();
      for (const type of ['site', 'web'] as const)
        await appGenerator(tree, {
          type,
          scope: 'acme',
          styling: 'chakra',
          router,
          yes: true,
          interactive: false,
          skipInstall: true,
        });
      for (const type of ['site', 'web']) {
        const provider =
          tree.read(
            `apps/${type}/src/${router === 'app' ? 'app/providers.tsx' : 'pages/_app.tsx'}`,
            'utf8',
          ) ?? '';
        expect(provider).toContain("from '@acme/theme/config'");
        expect(provider).toContain(
          'createSystem(defaultConfig, megamonoThemeConfig)',
        );
        expect(provider).not.toContain(
          "import { megamonoSystem } from '@acme/theme'",
        );
      }
      const config =
        tree.read('packages/theme/src/lib/config.ts', 'utf8') ?? '';
      expect(config).toContain('satisfies SystemConfig');
      expect(config).not.toMatch(/import\s*\{[^}]*createSystem/);
      expect(tree.read('packages/theme/src/lib/system.ts', 'utf8')).toContain(
        'export const megamonoSystem',
      );
    },
  );

  it('preserves an existing theme root export when it has no shared config contract', async () => {
    const tree = workspace();
    addProjectConfiguration(tree, 'acme-theme', {
      root: 'packages/theme',
      projectType: 'library',
    });
    writeJson(tree, 'packages/theme/package.json', {
      name: '@acme/theme',
      private: true,
      exports: { '.': './src/index.ts' },
    });
    const owned =
      '// Existing customized theme\nexport const megamonoSystem = {};\n';
    tree.write('packages/theme/src/index.ts', owned);
    await appGenerator(tree, {
      type: 'site',
      scope: 'acme',
      styling: 'chakra',
      router: 'pages',
      yes: true,
      interactive: false,
      skipInstall: true,
    });
    expect(tree.read('packages/theme/src/index.ts', 'utf8')).toBe(owned);
    expect(tree.exists('packages/theme/src/lib/config.ts')).toBe(false);
    expect(tree.read('apps/site/src/pages/_app.tsx', 'utf8')).toContain(
      "import { megamonoSystem } from '@acme/theme'",
    );
  });

  it('creates a Nest feature library and keeps the API a composition root', async () => {
    const tree = workspace();
    updateJson(tree, 'package.json', (manifest) => ({
      ...manifest,
      devDependencies: { nx: '23.3.1' },
    }));
    await appGenerator(tree, {
      type: 'api',
      scope: 'fixture',
      interactive: false,
      yes: true,
    });

    expect(tree.read('apps/api/src/app/app.module.ts', 'utf8')).toContain(
      "from '@fixture/nest-home'",
    );
    expect(tree.exists('apps/api/src/app/app.controller.ts')).toBe(false);
    expect(tree.read('packages/nest-home/package.json', 'utf8')).toContain(
      '"type:feature"',
    );
    expect(tree.read('apps/api-e2e/package.json', 'utf8')).toContain(
      'apps/api-e2e/jest.config.cjs',
    );
    expect(
      readProjectConfiguration(tree, 'fixture-api-e2e').targets?.e2e.options
        .jestConfig,
    ).toBe('apps/api-e2e/jest.config.cjs');
    expect(tree.read('apps/api-e2e/jest.config.cjs', 'utf8')).toContain(
      "displayName: 'fixture-api-e2e'",
    );
    expect(readProjectConfiguration(tree, 'fixture-api').tags).toContain(
      'app:api',
    );
    for (const root of ['apps/api-e2e', 'packages/nest-home'])
      expect(tree.read(`${root}/package.json`, 'utf8')).not.toContain(
        'app:api',
      );
    expect(tree.read('apps/api/src/main.ts', 'utf8')).toContain(
      'process.env.PORT || 45449',
    );
    expect(
      readProjectConfiguration(tree, 'fixture-api').targets?.serve,
    ).toMatchObject({
      executor: '@megamono/plugin:serve-node',
      options: { buildTarget: 'fixture-api:build', portName: 'api' },
    });
    // Nx stops the API that it starts. The tests leave any other one alone.
    const teardown = tree.read(
      'apps/api-e2e/src/support/global-teardown.ts',
      'utf8',
    );
    expect(teardown).toContain('__TEARDOWN_MESSAGE__');
    expect(teardown).not.toMatch(/killPort|const port/);
    const setup =
      tree.read('apps/api-e2e/src/support/global-setup.ts', 'utf8') ?? '';
    for (const [port, configured, expected] of e2ePortCases(45449)) {
      const env: Record<string, string | undefined> = { PORT: port };
      const waited: number[] = [];
      const run = evaluateGenerated(setup, env, { api: configured }, waited);
      await (run as () => Promise<void>)();
      expect(env.PORT).toBe(expected);
      expect(waited).toEqual([Number(expected)]);
    }
    const env: Record<string, string | undefined> = {};
    const withoutConfig = evaluateGenerated(setup, env);
    await (withoutConfig as () => Promise<void>)();
    expect(env.PORT).toBe('45449');
    const { compilerOptions } = readJson(tree, 'apps/api-e2e/tsconfig.json');
    expect(compilerOptions.types).toEqual(['jest', 'node']);
    // Nothing here runs in a browser.
    expect(compilerOptions.lib).toBeUndefined();
    // The setup imports it, and pnpm only links what a manifest declares.
    expect(readJson(tree, 'package.json').devDependencies['@nx/devkit']).toBe(
      '23.3.1',
    );
  });

  it("keeps Nx's own teardown for an API before Nx 23", async () => {
    const tree = workspace();
    updateJson(tree, 'package.json', (manifest) => ({
      ...manifest,
      devDependencies: { nx: '22.7.12' },
    }));
    await appGenerator(tree, {
      type: 'api',
      scope: 'fixture',
      port: 4302,
      interactive: false,
      yes: true,
    });
    const teardown = tree.read(
      'apps/api-e2e/src/support/global-teardown.ts',
      'utf8',
    );
    expect(teardown).toContain("import { killPort } from '@nx/node/utils';");
    expect(teardown).toMatch(
      /const port = .* : 4302;\n\s*await killPort\(port\);/,
    );
  });

  it.each([
    [
      'chakra',
      '@chakra-ui/react',
      '@chakra-ui/react',
      'packages/theme/src/lib/system.ts',
    ],
    ['emotion', '@emotion/react', '@jsxImportSource @emotion/react', undefined],
    [
      'tailwind',
      'tailwindcss',
      '[letter-spacing:-0.055em]',
      'apps/web/postcss.config.cjs',
    ],
    [
      'panda',
      '@pandacss/dev',
      "from '../../styled-system/css'",
      'apps/web/panda.config.ts',
    ],
    ['stylex', '@stylexjs/stylex', 'stylex.create', 'apps/web/babel.config.js'],
    [
      'css-modules',
      undefined,
      "from './index.module.css'",
      'apps/web/src/pages/index.module.css',
    ],
    ['inline', undefined, 'satisfies Record<string, CSSProperties>', undefined],
  ] as const)(
    'renders the billboard with %s without enforcing it as a convention',
    async (styling, dependency, sourceMarker, configPath) => {
      const tree = workspace();
      await appGenerator(tree, {
        type: 'web',
        scope: 'fixture',
        styling,
        interactive: false,
        yes: true,
      });
      const manifest = tree.read('apps/web/package.json', 'utf8') ?? '';
      const source = tree.read('apps/web/src/pages/index.tsx', 'utf8') ?? '';
      if (dependency) expect(manifest).toContain(`"${dependency}"`);
      expect(source).toContain(sourceMarker);
      expect(source).toContain('Start with the documentation');
      expect(source).toContain(
        'This page belongs to your application. Make it your own.',
      );
      expect(source).toMatch(/>\s*01\s*<\//);
      expect(source).toMatch(/>\s*04\s*<\//);
      expect(source).not.toContain('rounded-');
      if (styling !== 'chakra') {
        const globalCss = tree.read('apps/web/src/pages/styles.css', 'utf8');
        expect(globalCss).toMatch(/margin:\s*0\s*;/);
        expect(globalCss).toContain('color-scheme: dark');
        if (styling === 'stylex') expect(globalCss).toContain('@stylex;');
      }
      if (styling === 'chakra') {
        expect(source).toContain('<chakra.main');
        expect(tree.read('packages/theme/src/lib/config.ts', 'utf8')).toContain(
          'Helvetica Neue',
        );
      }
      if (configPath) expect(tree.exists(configPath)).toBe(true);
      expect(
        JSON.parse(tree.read('megamono.json', 'utf8') ?? '{}').scaffolding.web
          .styling,
      ).toBe(styling);
    },
  );

  it('keeps dry-run mutation-free and rejects occupied roots', async () => {
    const tree = workspace();
    const before = snapshot(tree);
    await appGenerator(tree, {
      type: 'web',
      interactive: false,
      yes: true,
      dryRun: true,
    });
    expect(snapshot(tree)).toBe(before);

    tree.write('apps/web/README.md', 'owned\n');
    await expect(
      appGenerator(tree, {
        type: 'web',
        interactive: false,
        yes: true,
      }),
    ).rejects.toMatchObject({
      exitCode: 3,
      diagnosticCode: 'app-conflict',
    } satisfies Partial<AppGeneratorError>);
  });

  it('records the scope-stable port for a generated application', async () => {
    const tree = workspace();
    await appGenerator(tree, {
      type: 'web',
      scope: 'fixture',
      interactive: false,
      yes: true,
    });
    expect(readJson(tree, 'megamono.json').ports).toEqual({ web: 45451 });
  });

  it('allocates named instance ports without renumbering configured applications', async () => {
    const tree = workspace();
    // Start from the persisted ledger so each test generates only one complete
    // framework app within its timeout, even on a cold release runner.
    updateJson(tree, 'megamono.json', (config) => ({
      ...config,
      ports: { web: 45451 },
    }));
    await appGenerator(tree, {
      type: 'web',
      name: 'admin',
      scope: 'fixture',
      interactive: false,
      yes: true,
    });
    expect(
      JSON.parse(tree.read('megamono.json', 'utf8') ?? '{}').ports,
    ).toEqual({
      web: 45451,
      admin: 45461,
    });
  });

  it('rejects an occupied port without mutating the workspace', async () => {
    const tree = workspace();
    updateJson(tree, 'megamono.json', (config) => ({
      ...config,
      ports: { web: 45451, admin: 45461 },
    }));
    const before = snapshot(tree);
    await expect(
      appGenerator(tree, {
        type: 'api',
        name: 'internal',
        scope: 'fixture',
        port: 45461,
        interactive: false,
        yes: true,
      }),
    ).rejects.toMatchObject({ diagnosticCode: 'app-port-conflict' });
    expect(snapshot(tree)).toBe(before);
  });

  it('requires initialization and explicit non-interactive choices', async () => {
    const tree = createTreeWithEmptyWorkspace();
    tree.write('package-lock.json', '{"lockfileVersion":3}\n');
    await expect(
      appGenerator(tree, { type: 'api', interactive: false, yes: true }),
    ).rejects.toMatchObject({ diagnosticCode: 'app-not-initialized' });
    await expect(
      appGenerator(workspace(), { interactive: false, yes: true }),
    ).rejects.toMatchObject({ diagnosticCode: 'app-decision-required' });
  });

  it.each([
    ['worker', 'apps/worker/wrangler.jsonc'],
    ['apple', 'apps/apple/project.json'],
    ['mobile', 'apps/mobile/package.json'],
    ['desktop', 'apps/desktop/src-tauri/Cargo.toml'],
    ['extension', 'apps/extension/wxt.config.ts'],
  ] as const)(
    'creates and reruns the %s adapter',
    async (type, expectedPath) => {
      const tree = workspace();
      const options = {
        type,
        ...(type === 'extension'
          ? {
              manifestVersion: 3 as const,
              contentScriptMatches: ['https://example.com/*'],
            }
          : {}),
        scope: 'fixture',
        workspaceName: 'Fixture',
        interactive: false,
        yes: true,
      } as const;
      await appGenerator(tree, options);
      expect(tree.exists(expectedPath)).toBe(true);
      if (type === 'extension') {
        expect(tree.exists('eslint.config.mjs')).toBe(true);
        expect(tree.exists('apps/extension/eslint.config.mjs')).toBe(true);
        expect(
          readProjectConfiguration(tree, 'fixture-extension').targets?.lint,
        ).toBeUndefined();
        expect(tree.read('apps/extension/eslint.config.mjs', 'utf8')).toContain(
          "ignores: ['**/.output/**', '**/.wxt/**']",
        );
        expect(readJson(tree, 'nx.json').plugins).toContainEqual(
          expect.objectContaining({
            plugin: '@nx/eslint/plugin',
            include: expect.arrayContaining(['apps/extension/**/*']),
          }),
        );
        expect(tree.read(expectedPath, 'utf8')).toContain('manifestVersion: 3');
        expect(
          tree.read('apps/extension/entrypoints/content.ts', 'utf8'),
        ).toContain('https://example.com/*');
      }
      if (type === 'mobile') {
        const mobile = readProjectConfiguration(tree, 'fixture-mobile');
        expect(mobile.targets?.['expo-doctor']).toEqual({
          executor: '@megamono/plugin:expo-doctor',
          cache: false,
        });
        expect(mobile.targets?.build?.dependsOn).toContain('expo-doctor');
        expect(mobile.targets?.export?.dependsOn).toContain('expo-doctor');
        expect(tree.read('apps/mobile/package.json', 'utf8')).toContain(
          'platform:mobile',
        );
        expect(tree.read('apps/mobile/package.json', 'utf8')).not.toContain(
          'platform:web',
        );
      }
      if (type === 'desktop') {
        const root = 'apps/desktop/src-tauri';
        const config = JSON.parse(
          tree.read(`${root}/tauri.conf.json`, 'utf8')!,
        );
        for (const icon of config.bundle.icon) {
          expect(tree.read(`${root}/${icon}`)?.length).toBeGreaterThan(100);
        }
        const png = tree.read(`${root}/icons/icon.png`)!;
        expect(png.subarray(0, 8)).toEqual(
          Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
        );
        // Tauri requires an RGBA PNG, rather than an indexed or RGB image.
        expect(png[25]).toBe(6);
      }
      const first = snapshot(tree);
      await appGenerator(tree, options);
      expect(snapshot(tree)).toBe(first);
    },
  );
});

describe('Apple app platform delegation', () => {
  it('keeps the Nx identity and apps/apple while naming the native project Indie', async () => {
    const tree = workspace();
    await appGenerator(tree, {
      type: 'apple',
      name: 'apple',
      scope: 'indie-int',
      applePlatforms: 'ios,macos',
      appleProjectName: 'Indie',
      yes: true,
      interactive: false,
      skipInstall: true,
    });
    expect(tree.exists('apps/apple/Indie.xcodeproj/project.pbxproj')).toBe(
      true,
    );
    expect(readJson(tree, 'apps/apple/project.json').name).toBe(
      'indie-int-apple',
    );
    expect(readJson(tree, 'apps/apple/megamono.apple.json').schemes).toEqual({
      ios: 'Indie',
      macos: 'Indie',
    });
    expect(tree.read('apps/apple/App/ContentView.swift', 'utf8')).toContain(
      '"Indie"',
    );
  });
  it.each(['', '../Indie', 'Indie.xcodeproj'])(
    'rejects an invalid native project name before mutation: %j',
    async (appleProjectName) => {
      const tree = workspace();
      const before = snapshot(tree);
      await expect(
        appGenerator(tree, {
          type: 'apple',
          appleProjectName,
          yes: true,
          interactive: false,
        }),
      ).rejects.toThrow('Apple project name');
      expect(snapshot(tree)).toBe(before);
    },
  );
  it('passes the selected platforms, layout and device family to nx-apple', async () => {
    const tree = workspace();
    await appGenerator(tree, {
      type: 'apple',
      name: 'reader',
      scope: 'indie',
      applePlatforms: 'ios,macos',
      appleTargetLayout: 'separate',
      appleDeviceFamily: 'iphone',
      yes: true,
      interactive: false,
      skipInstall: true,
    });
    const config = readJson(tree, 'apps/reader/megamono.apple.json');
    expect(config).toMatchObject({
      platforms: ['ios', 'macos'],
      targetLayout: 'separate',
      deviceFamily: 'iphone',
      schemes: { ios: 'indie-reader-ios', macos: 'indie-reader-macos' },
    });
    expect(
      tree.read('apps/reader/indie-reader.xcodeproj/project.pbxproj', 'utf8'),
    ).toContain('SDKROOT = iphoneos;');
  });
  it('rejects Apple flags on a non-Apple application before mutation', async () => {
    const tree = workspace();
    const before = snapshot(tree);
    await expect(
      appGenerator(tree, {
        type: 'site',
        applePlatforms: 'ios',
        appleProjectName: 'Indie',
        yes: true,
        interactive: false,
      }),
    ).rejects.toThrow('Apple options apply only');
    expect(snapshot(tree)).toBe(before);
  });
});
