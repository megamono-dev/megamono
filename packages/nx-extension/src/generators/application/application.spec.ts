import {
  readJson,
  readProjectConfiguration,
  updateProjectConfiguration,
  writeJson,
} from '@nx/devkit';
import { createTreeWithEmptyWorkspace } from '@nx/devkit/testing';
import { extensionApplicationGenerator } from './application';
import { parse } from 'yaml';

describe('extension application generator', () => {
  it.each([
    ['@acme/source', 'acme-browser'],
    ['@acme/tools', 'acme-tools-browser'],
    [undefined, 'workspace-browser'],
  ])(
    'names the project after a root package named %s',
    async (name, project) => {
      const tree = createTreeWithEmptyWorkspace();
      writeJson(tree, 'package.json', { name });
      await extensionApplicationGenerator(tree, {
        name: 'browser',
        skipFormat: true,
        skipInstall: true,
      });
      expect(readProjectConfiguration(tree, project).root).toBe('apps/browser');
    },
  );

  it('isolates generated outputs, disables auto-import transforms and separates production/test TypeScript', async () => {
    const tree = createTreeWithEmptyWorkspace();
    tree.write('.gitignore', '# Repository policy\nprivate/\n');
    await extensionApplicationGenerator(tree, {
      name: 'browser',
      directory: 'products/browser',
      contentScriptMatches: ['https://example.com/*'],
      skipInstall: true,
      skipFormat: true,
    });
    expect(tree.read('.gitignore', 'utf8')).toBe(
      '# Repository policy\nprivate/\n',
    );
    expect(tree.read('products/browser/.gitignore', 'utf8')).toBe(
      '.wxt/\n.output/\n',
    );
    expect(readJson(tree, 'products/browser/tsconfig.json')).toMatchObject({
      extends: './.wxt/tsconfig.json',
      compilerOptions: { strict: true, jsx: 'react-jsx' },
      exclude: expect.arrayContaining([
        '**/*.spec.*',
        '**/*.test.*',
        'vitest.config.ts',
      ]),
    });
    expect(readJson(tree, 'products/browser/tsconfig.spec.json')).toMatchObject(
      {
        extends: './tsconfig.json',
        include: expect.arrayContaining(['src/**/*.tsx', '.wxt/wxt.d.ts']),
        exclude: ['node_modules', '.output'],
      },
    );
    expect(tree.read('products/browser/vitest.config.ts', 'utf8')).toContain(
      'WxtVitest()',
    );
    const wxt = tree.read('products/browser/wxt.config.ts', 'utf8') ?? '';
    expect(wxt).toContain('imports: false');
    expect(wxt).toContain("'config:resolved'(wxt)");
    expect(wxt).toContain(
      'Object.assign(wxt.config.imports, { autoImport: false })',
    );
    expect(
      tree.read('products/browser/entrypoints/background.ts', 'utf8'),
    ).toContain("from 'wxt/utils/define-background'");
    expect(
      tree.read('products/browser/entrypoints/content.ts', 'utf8'),
    ).toContain("from 'wxt/utils/define-content-script'");
    expect(
      readJson(tree, 'products/browser/package.json').dependencies,
    ).toBeUndefined();
    const before = tree.listChanges();
    await extensionApplicationGenerator(tree, {
      name: 'browser',
      directory: 'products/browser',
      contentScriptMatches: ['https://example.com/*'],
      skipInstall: true,
      skipFormat: true,
    });
    expect(tree.listChanges()).toEqual(before);
  });
  it('registers the app under packages while preserving trailing pnpm policies', async () => {
    const tree = createTreeWithEmptyWorkspace();
    tree.write(
      'pnpm-workspace.yaml',
      "# Reviewed policy\npackages:\n  - 'packages/*'\nallowBuilds:\n  esbuild: true # approved\nminimumReleaseAgeExclude:\n  - '@megamono/plugin@0.0.1'\n",
    );
    await extensionApplicationGenerator(tree, {
      name: 'browser',
      skipInstall: true,
      skipFormat: true,
    });
    const source = tree.read('pnpm-workspace.yaml', 'utf8')!;
    expect(parse(source)).toEqual({
      packages: ['packages/*', 'apps/browser'],
      allowBuilds: { esbuild: true },
      minimumReleaseAgeExclude: ['@megamono/plugin@0.0.1'],
    });
    expect(source).toContain('# Reviewed policy');
    expect(source).toContain('# approved');
  });
  it('keeps root TypeScript, pins local build peers, and supports deferred installation', async () => {
    const tree = createTreeWithEmptyWorkspace();
    writeJson(tree, 'package.json', {
      name: 'fixture',
      devDependencies: { typescript: '~5.9.3', esbuild: '0.25.0' },
    });
    const callback = await extensionApplicationGenerator(tree, {
      name: 'browser',
      skipFormat: true,
      skipInstall: true,
    });
    expect(callback()).toBeUndefined();
    expect(
      readJson(tree, 'apps/browser/package.json').devDependencies,
    ).toMatchObject({ typescript: '~5.9.3', vite: '8.3.7', esbuild: '0.28.2' });
    expect(readJson(tree, 'package.json').devDependencies).toEqual({
      typescript: '~5.9.3',
      esbuild: '0.25.0',
    });
  });
  it('defaults to background-only without permissions and preserves existing content on rerun', async () => {
    const tree = createTreeWithEmptyWorkspace();
    const options = { name: 'browser', skipFormat: true };
    await extensionApplicationGenerator(tree, options);
    expect(tree.exists('apps/browser/entrypoints/background.ts')).toBe(true);
    expect(tree.exists('apps/browser/entrypoints/content.ts')).toBe(false);
    expect(tree.read('apps/browser/wxt.config.ts', 'utf8')).not.toMatch(
      /permissions|all_urls/,
    );
    tree.write('apps/browser/entrypoints/content.ts', '// application-owned');
    await extensionApplicationGenerator(tree, options);
    expect(tree.read('apps/browser/entrypoints/content.ts', 'utf8')).toBe(
      '// application-owned',
    );
  });

  it.each([[[]], [['app:storefront']]])(
    'keeps an extension whose app tags are %j',
    async (appTags) => {
      const tree = createTreeWithEmptyWorkspace();
      const options = { name: 'browser', scope: 'acme', skipFormat: true };
      await extensionApplicationGenerator(tree, options);
      const project = readProjectConfiguration(tree, 'acme-browser');
      const tags = (project.tags ?? []).filter(
        (tag) => !tag.startsWith('app:'),
      );
      expect(tags).toHaveLength((project.tags ?? []).length - 1);
      updateProjectConfiguration(tree, 'acme-browser', {
        ...project,
        tags: [...appTags, ...tags],
      });
      const files = () =>
        tree
          .listChanges()
          .map(({ path, content }) => [path, content?.toString()]);
      const before = files();
      await extensionApplicationGenerator(tree, options);
      expect(files()).toEqual(before);

      // Any other missing tag is still a different contract.
      updateProjectConfiguration(tree, 'acme-browser', {
        ...project,
        tags: [],
      });
      await expect(
        extensionApplicationGenerator(tree, options),
      ).rejects.toThrow('different contract');
    },
  );

  it('creates page access only for explicit match patterns and rejects empty opt-ins before writes', async () => {
    const tree = createTreeWithEmptyWorkspace();
    const before = tree.listChanges();
    await expect(
      extensionApplicationGenerator(tree, {
        name: 'browser',
        contentScriptMatches: [],
        skipFormat: true,
      }),
    ).rejects.toThrow('match patterns');
    expect(tree.listChanges()).toEqual(before);
    await extensionApplicationGenerator(tree, {
      name: 'browser',
      contentScriptMatches: ['https://example.com/*'],
      skipFormat: true,
    });
    expect(tree.read('apps/browser/entrypoints/content.ts', 'utf8')).toContain(
      'https://example.com/*',
    );
    expect(
      tree.read('apps/browser/entrypoints/content.ts', 'utf8'),
    ).not.toContain('<all_urls>');
  });
  it.each([2, 3] as const)(
    'generates and preserves explicit MV%s with matching commands and outputs',
    async (manifestVersion) => {
      const tree = createTreeWithEmptyWorkspace();
      const options = {
        name: 'browser',
        scope: 'fixture',
        manifestVersion,
        skipFormat: true,
      };
      await extensionApplicationGenerator(tree, options);
      const project = readJson(tree, 'apps/browser/project.json');
      expect(project.targets['build-firefox'].outputs).toEqual([
        `{projectRoot}/.output/firefox-mv${manifestVersion}`,
      ]);
      expect(project.targets['build-firefox'].options).toEqual({
        command: `wxt build --browser firefox --mv${manifestVersion}`,
        cwd: '{projectRoot}',
      });
      expect(tree.read('apps/browser/wxt.config.ts', 'utf8')).toContain(
        `manifestVersion: ${manifestVersion}`,
      );
      expect(
        readJson(tree, 'apps/browser/package.json').megamono.extension
          .manifestVersions.firefox,
      ).toBe(manifestVersion);
      const before = tree.listChanges();
      await extensionApplicationGenerator(tree, options);
      expect(tree.listChanges()).toEqual(before);
      await expect(
        extensionApplicationGenerator(tree, {
          ...options,
          manifestVersion: manifestVersion === 2 ? 3 : 2,
        }),
      ).rejects.toThrow('application-owned');
    },
  );

  it('creates a WXT project with Chrome and Firefox targets', async () => {
    const tree = createTreeWithEmptyWorkspace();
    writeJson(tree, 'package.json', {
      name: '@fixture/workspace',
      private: true,
      workspaces: ['packages/*'],
    });
    tree.write('package-lock.json', '{"lockfileVersion":3}\n');

    await extensionApplicationGenerator(tree, {
      name: 'browser-extension',
      directory: 'apps/browser-extension',
      scope: 'fixture',
      displayName: 'Fixture Extension',
      skipFormat: true,
    });

    expect(tree.read('apps/browser-extension/wxt.config.ts', 'utf8')).toContain(
      "import { defineConfig } from 'wxt'",
    );
    expect(
      readJson(tree, 'apps/browser-extension/package.json').devDependencies.wxt,
    ).toBe('0.21.4');
    expect(
      readJson(tree, 'apps/browser-extension/project.json').targets.build
        .dependsOn,
    ).toEqual(['build-chrome', 'build-firefox']);
    expect(
      readJson(tree, 'apps/browser-extension/project.json').targets.lint
        .options,
    ).toEqual({
      command:
        "eslint . --ignore-pattern '.wxt/**' --ignore-pattern '.output/**'",
      cwd: '{projectRoot}',
    });
    expect(readJson(tree, 'package.json').workspaces).toEqual([
      'apps/browser-extension',
      'packages/*',
    ]);
    expect(tree.read('apps/browser-extension/README.md', 'utf8')).toContain(
      'Safari requires a separate Apple wrapper project',
    );
  });

  it('preserves an explicitly delegated Nx project identity', async () => {
    const tree = createTreeWithEmptyWorkspace();
    writeJson(tree, 'package.json', {
      name: '@fixture/workspace',
      private: true,
      workspaces: ['apps/*'],
    });

    await extensionApplicationGenerator(tree, {
      name: 'extension',
      projectName: 'fixture-extension',
      directory: 'apps/extension',
      scope: 'fixture',
      skipFormat: true,
    });

    expect(readJson(tree, 'apps/extension/project.json').name).toBe(
      'fixture-extension',
    );
    expect(readJson(tree, 'apps/extension/package.json').name).toBe(
      '@fixture/extension',
    );
  });
});
