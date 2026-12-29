import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ProjectConfiguration } from '@nx/devkit';
import { globWithWorkspaceContext } from 'nx/src/utils/workspace-context';
import { createNodesV2 } from '../index';
import {
  createNodes,
  projectsFromWxtConfigs,
  type WxtConfigRecord,
} from './extension';

function record(overrides: Partial<WxtConfigRecord> = {}): WxtConfigRecord {
  return {
    configPath: 'apps/extension/wxt.config.ts',
    root: 'apps/extension',
    projectName: 'fixture-extension',
    packageName: '@fixture/extension',
    tags: ['platform:extension', 'scope:fixture', 'type:app'],
    storeCommands: {},
    ...overrides,
  };
}

describe('WXT project inference', () => {
  it.each(['wxt.config.ts', 'manifest.json'])(
    'preserves declared scope tags when inferring %s',
    async (filename) => {
      const root = await mkdtemp(join(tmpdir(), 'nx-extension-scope-'));
      try {
        await mkdir(join(root, 'apps/extension'), { recursive: true });
        await writeFile(
          join(root, 'apps/extension/package.json'),
          JSON.stringify({
            name: '@product/browser',
            nx: { tags: ['scope:product', 'visibility:internal'] },
          }),
        );
        await writeFile(
          join(root, 'apps/extension', filename),
          filename === 'manifest.json'
            ? JSON.stringify({
                manifest_version: 3,
                name: 'Browser',
                version: '1.0.0',
              })
            : 'export default {};\n',
        );
        const callback = createNodes[1] as unknown as (
          file: string,
          options: { scope: string },
          context: { workspaceRoot: string },
        ) => Promise<{ projects: Record<string, ProjectConfiguration> }>;
        const result = await callback(
          `apps/extension/${filename}`,
          { scope: 'fallback' },
          { workspaceRoot: root },
        );
        expect(
          result.projects['apps/extension'].tags?.filter((tag) =>
            tag.startsWith('scope:'),
          ),
        ).toEqual(['scope:product']);
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    },
  );
  it('tags an extension as one, and keeps a type set by hand', async () => {
    const root = await mkdtemp(join(tmpdir(), 'nx-extension-type-'));
    const callback = createNodes[1] as unknown as (
      file: string,
      options: Record<string, never>,
      context: { workspaceRoot: string },
    ) => Promise<{ projects: Record<string, { tags?: string[] }> }>;
    try {
      for (const [name, manifest, expected] of [
        ['clip', {}, ['app:extension']],
        ['tagged', { nx: { tags: ['app:web'] } }, ['app:web']],
      ] as const) {
        const app = `apps/${name}`;
        await mkdir(join(root, app, 'static'), { recursive: true });
        await writeFile(
          join(root, app, 'package.json'),
          JSON.stringify({ name, ...manifest }),
        );
        // Somewhere only this plugin looks.
        const source = `${app}/static/manifest.json`;
        await writeFile(
          join(root, source),
          JSON.stringify({ manifest_version: 3, name, version: '1.0' }),
        );
        const { projects } = await callback(
          source,
          {},
          { workspaceRoot: root },
        );
        expect(
          projects[app].tags?.filter((tag) => tag.startsWith('app:')),
        ).toEqual(expected);
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
  it('exports the transitional discovery hook required by Nx 21', () => {
    expect(createNodesV2).toBe(createNodes);
  });
  it('discovers every supported source filename with the native Nx glob parser', async () => {
    const root = await mkdtemp(join(tmpdir(), 'nx-extension-glob-'));
    const filenames = [
      'wxt.config.ts',
      'wxt.config.js',
      'wxt.config.mjs',
      'wxt.config.mts',
      'manifest.json',
      'manifest.chrome.json',
      'manifest.firefox.json',
      'package.json',
    ];
    try {
      await mkdir(join(root, 'apps/extension'), { recursive: true });
      for (const filename of [...filenames, 'unrelated.json'])
        await writeFile(join(root, 'apps/extension', filename), '{}');
      expect(
        (await globWithWorkspaceContext(root, [createNodes[0]])).sort(),
      ).toEqual(
        filenames.map((filename) => `apps/extension/${filename}`).sort(),
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it.each([2, 3] as const)(
    'binds all inferred commands to the project and respects Firefox MV%s',
    (version) => {
      const project = projectsFromWxtConfigs([
        record({ browserManifestVersions: { firefox: version } }),
      ])['apps/extension'];
      for (const target of Object.values(project.targets ?? {}))
        if (target.executor === 'nx:run-commands')
          expect(target.options?.cwd).toBe('{projectRoot}');
      expect(project.targets?.['build-firefox'].options?.command).toBe(
        `wxt build --browser firefox --mv${version}`,
      );
      expect(project.targets?.['build-firefox'].outputs).toEqual([
        `{projectRoot}/.output/firefox-mv${version}`,
      ]);
      expect(project.targets?.['dev-firefox'].options?.command).toContain(
        `--mv${version}`,
      );
      expect(
        project.targets?.['package-firefox-source'].options?.command,
      ).toContain(`--mv${version} --sources`);
    },
  );

  it('does not assume a version when WXT config owns the decision', () => {
    const project = projectsFromWxtConfigs([record()])['apps/extension'];
    expect(project.targets?.['build-firefox'].outputs).toEqual([
      '{projectRoot}/.output/firefox-mv*',
    ]);
    expect(project.targets?.['build-firefox'].options?.command).toBe(
      'wxt build --browser firefox',
    );
  });

  it('groups browser-specific source manifests and preserves Vite scripts', async () => {
    const root = await mkdtemp(join(tmpdir(), 'nx-extension-browsers-'));
    const files = [
      'apps/extension/manifest.chrome.json',
      'apps/extension/manifest.firefox.json',
      'apps/extension/dist/manifest.json',
    ];
    await mkdir(join(root, 'apps/extension/dist'), { recursive: true });
    await writeFile(
      join(root, 'apps/extension/package.json'),
      JSON.stringify({
        name: '@fixture/extension',
        scripts: { build: 'vite build' },
      }),
    );
    for (const path of files)
      await writeFile(
        join(root, path),
        JSON.stringify({
          manifest_version: 3,
          name: 'Fixture',
          version: '1.0.0',
        }),
      );
    const callback = createNodes[1] as unknown as (
      files: string[],
      options: object,
      context: { workspaceRoot: string },
    ) => Promise<
      readonly (readonly [
        unknown,
        { projects: Record<string, ProjectConfiguration> },
      ])[]
    >;
    const results = await callback(files, {}, { workspaceRoot: root });
    expect(results).toHaveLength(1);
    const project = results[0][1].projects['apps/extension'];
    expect(project.targets).toEqual({
      build: {
        executor: 'nx:run-script',
        cache: true,
        options: { script: 'build' },
        metadata: { description: 'Run the build script in package.json.' },
      },
    });
    expect(project.metadata?.['megamono:notes']).toMatchObject({
      schemaVersion: 1,
      found: [{ what: 'Browser extension' }],
      tools: [],
      generated: [],
      graph: [{ path: 'package.json' }],
    });
    expect(project.metadata?.['megamono:extension']).toMatchObject({
      manifestPaths: files.slice(0, 2),
    });
  });

  it('accepts explicit package-relative manifests and rejects escaping paths', async () => {
    const root = await mkdtemp(join(tmpdir(), 'nx-extension-configured-'));
    await mkdir(join(root, 'apps/extension/config'), { recursive: true });
    const path = 'apps/extension/package.json';
    await writeFile(
      join(root, path),
      JSON.stringify({
        name: '@fixture/extension',
        megamono: { extension: { manifests: ['config/browser.json'] } },
      }),
    );
    await writeFile(
      join(root, 'apps/extension/config/browser.json'),
      JSON.stringify({
        manifest_version: 3,
        name: 'Fixture',
        version: '1.0.0',
      }),
    );
    const callback = createNodes[1] as unknown as (
      file: string,
      options: object,
      context: { workspaceRoot: string },
    ) => Promise<{ projects: Record<string, ProjectConfiguration> }>;
    expect(
      (await callback(path, {}, { workspaceRoot: root })).projects[
        'apps/extension'
      ],
    ).toBeDefined();
    await writeFile(
      join(root, path),
      JSON.stringify({
        megamono: { extension: { manifests: ['../outside.json'] } },
      }),
    );
    await expect(callback(path, {}, { workspaceRoot: root })).rejects.toThrow(
      'package-relative',
    );
  });

  it("says which files WXT writes, for the project's AGENTS.md", () => {
    const projects = projectsFromWxtConfigs([
      {
        configPath: 'apps/browser/wxt.config.ts',
        root: 'apps/browser',
        projectName: 'browser',
        tags: [],
        storeCommands: {},
        browserManifestVersions: { chrome: 3, firefox: 3 },
      },
    ]);
    expect(projects['apps/browser'].metadata?.['megamono:notes']).toEqual({
      schemaVersion: 1,
      found: [{ what: 'Browser extension', from: 'wxt.config.ts' }],
      tools: ['wxt'],
      generated: [
        { path: '.wxt/', why: expect.any(String) },
        { path: '.output/', why: expect.any(String) },
      ],
      graph: [{ path: 'extension.store.json', why: expect.any(String) }],
    });
  });

  it('emits distinct browser build and package targets', () => {
    const projects = projectsFromWxtConfigs([record()]);
    const project = projects['apps/extension'];

    expect(project).toMatchObject({
      name: 'fixture-extension',
      projectType: 'application',
      tags: expect.arrayContaining(['platform:extension']),
    });
    expect(project.targets?.build.dependsOn).toEqual([
      'build-chrome',
      'build-firefox',
    ]);
    expect(project.targets?.package.dependsOn).toEqual([
      'package-chrome',
      'package-firefox',
      'package-firefox-source',
    ]);
    expect(project.targets?.['build-chrome'].outputs).not.toEqual(
      project.targets?.['build-firefox'].outputs,
    );
    expect(project.metadata?.['megamono:extension']).toMatchObject({
      safari: 'separate-apple-project',
    });
  });

  it('adds non-cacheable deploy targets only for explicit store commands', () => {
    const project = projectsFromWxtConfigs([
      record({
        storeCommands: {
          chrome: 'node tools/publish-chrome.mjs',
          firefox: 'node tools/publish-firefox.mjs',
        },
      }),
    ])['apps/extension'];

    expect(project.targets?.deploy).toMatchObject({
      cache: false,
      dependsOn: ['deploy-chrome', 'deploy-firefox'],
    });
    expect(project.targets?.['deploy-chrome']).toMatchObject({ cache: false });
  });

  it('can represent a hand-authored WXT project root', async () => {
    const root = await mkdtemp(join(tmpdir(), 'nx-extension-'));
    await mkdir(join(root, 'apps/extension'), { recursive: true });
    await writeFile(
      join(root, 'apps/extension/wxt.config.ts'),
      'export default {};',
    );
    await writeFile(
      join(root, 'apps/extension/package.json'),
      JSON.stringify({ name: '@fixture/extension' }),
    );
    const callback = createNodes[1] as unknown as (
      configFile: string,
      options: Record<string, never>,
      context: { workspaceRoot: string },
    ) => Promise<{ projects: Record<string, ProjectConfiguration> }>;
    const result = await callback(
      'apps/extension/wxt.config.ts',
      {},
      {
        workspaceRoot: root,
      },
    );

    expect(result.projects['apps/extension']).toMatchObject({
      name: '@fixture/extension',
      root: 'apps/extension',
      projectType: 'application',
    });
  });

  it('infers a non-WXT browser extension from its standard manifest', async () => {
    const root = await mkdtemp(join(tmpdir(), 'nx-extension-manifest-'));
    await mkdir(join(root, 'apps/extension/public'), { recursive: true });
    await writeFile(
      join(root, 'apps/extension/public/manifest.json'),
      JSON.stringify({
        manifest_version: 3,
        name: 'Fixture',
        version: '1.0.0',
      }),
    );
    await writeFile(
      join(root, 'apps/extension/package.json'),
      JSON.stringify({
        name: '@fixture/hand-authored-extension',
        scripts: { build: 'vite build', dev: 'vite' },
      }),
    );
    const callback = createNodes[1] as unknown as (
      configFile: string,
      options: Record<string, never>,
      context: { workspaceRoot: string },
    ) => Promise<{ projects: Record<string, ProjectConfiguration> }>;

    const result = await callback(
      'apps/extension/public/manifest.json',
      {},
      { workspaceRoot: root },
    );

    expect(result.projects['apps/extension']).toMatchObject({
      name: '@fixture/hand-authored-extension',
      projectType: 'application',
      tags: expect.arrayContaining(['platform:extension']),
      targets: {
        build: { executor: 'nx:run-script', options: { script: 'build' } },
        dev: {
          executor: 'nx:run-script',
          continuous: true,
          options: { script: 'dev' },
        },
      },
      metadata: {
        technologies: ['webextension'],
        'megamono:extension': {
          framework: 'manifest',
          manifestVersion: 3,
        },
      },
    });
  });

  it("says on stderr which files it can't read, for `megamono explain`", async () => {
    const root = await mkdtemp(join(tmpdir(), 'nx-extension-stderr-'));
    for (const app of ['plain', 'wxt'])
      await mkdir(join(root, 'apps', app), { recursive: true });
    for (const [path, content] of [
      ['plain/package.json', '{ "name": "plain" }'],
      ['plain/manifest.json', '{"key":do-not-print"}'],
      ['wxt/wxt.config.ts', 'export default {};'],
      ['wxt/extension.store.json', '{\n  do-not-print'],
    ])
      await writeFile(join(root, 'apps', path), content);
    const written = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    try {
      const infer = createNodes[1] as unknown as (
        files: readonly string[],
        options: object,
        context: { workspaceRoot: string },
      ) => Promise<[unknown, { projects: Record<string, unknown> }][]>;
      const results = await infer(
        ['apps/plain/manifest.json', 'apps/wxt/wxt.config.ts'],
        {},
        {
          workspaceRoot: root,
        },
      );
      // The first has nothing else that says it's an extension.
      expect(
        results.flatMap(([, { projects }]) => Object.keys(projects)),
      ).toEqual(['apps/wxt']);
      expect(written.mock.calls.map(([line]) => line)).toEqual([
        '@megamono/nx-extension: Invalid JSON in apps/plain/manifest.json at line 1, column 8.\n',
        '@megamono/nx-extension: Invalid JSON in apps/wxt/extension.store.json at line 2, column 3.\n',
      ]);
    } finally {
      written.mockRestore();
      vi.unstubAllEnvs();
    }
  });

  it.each([
    ['apps/a/package.json', 'apps/a/manifest.json'],
    ['apps/a/package.json', 'apps/a/wxt.config.ts'],
    ['apps/a/package.json', 'apps/a/package.json'],
  ])("doesn't quote a broken %s that it needs for %s", async (path, config) => {
    const root = await mkdtemp(join(tmpdir(), 'nx-extension-quote-'));
    await mkdir(join(root, 'apps/a'), { recursive: true });
    await writeFile(
      join(root, 'apps/a/manifest.json'),
      '{ "manifest_version": 3, "name": "a", "version": "1" }',
    );
    if (config.endsWith('.ts'))
      await writeFile(join(root, config), 'export default {};');
    await writeFile(join(root, path), '{ "a": do-not-print }');
    const infer = createNodes[1] as unknown as (
      files: readonly string[],
      options: object,
      context: { workspaceRoot: string },
    ) => Promise<unknown>;
    await expect(infer([config], {}, { workspaceRoot: root })).rejects.toEqual(
      new Error(`Invalid JSON in ${path} at line 1, column 8.`),
    );
  });
});
