import { createTreeWithEmptyWorkspace } from '@nx/devkit/testing';
import { readJson, readProjectConfiguration } from '@nx/devkit';
import generator from './generators/application';
import { createNodes, nativePlatform, nativeTargets } from './index';
import { createNodes as createLaravelNodes } from '@megamono/nx-laravel';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

describe('NativePHP projects', () => {
  it.each(['desktop', 'mobile'] as const)(
    'generates a separate %s Laravel scaffold plan without launching native tools',
    async (platform) => {
      const tree = createTreeWithEmptyWorkspace();
      await generator(tree, {
        name: platform,
        platform,
        appId: `com.example.${platform}`,
        runtime: 'herd',
      });
      const plan = readJson(tree, `apps/${platform}/megamono-laravel.json`);
      expect(plan.native).toEqual({
        platform,
        version: platform === 'desktop' ? '^2.0' : '^4.0',
        appId: `com.example.${platform}`,
      });
      const project = readProjectConfiguration(tree, platform);
      expect(project.tags?.filter((tag) => tag.startsWith('app:'))).toEqual([
        `app:${platform}`,
      ]);
      expect(project.targets?.['native-install']).toMatchObject({
        cache: false,
        options: { args: ['artisan', 'native:install'], runtime: 'herd' },
      });
      expect(tree.exists(`apps/${platform}/nativephp`)).toBe(false);
      expect(readJson(tree, 'nx.json').plugins).toEqual([
        '@megamono/nx-laravel',
        '@megamono/nx-nativephp',
      ]);
    },
  );
  it('agrees with the Laravel plugin on the type of an adopted app', async () => {
    const root = await mkdtemp(join(tmpdir(), 'nx-nativephp-type-'));
    try {
      for (const platform of ['desktop', 'mobile']) {
        const app = `apps/${platform}`;
        await mkdir(join(root, app, 'routes'), { recursive: true });
        await writeFile(join(root, app, 'artisan'), '');
        await writeFile(join(root, app, 'routes/web.php'), '');
        await writeFile(
          join(root, app, 'composer.json'),
          JSON.stringify({
            require: {
              'laravel/framework': '^13',
              [`nativephp/${platform}`]: '*',
            },
          }),
        );
        for (const nodes of [createNodes, createLaravelNodes]) {
          const infer = nodes[1] as unknown as (
            file: string,
            options: object,
            context: { workspaceRoot: string },
          ) => Promise<{ projects: Record<string, { tags?: string[] }> }>;
          const { projects } = await infer(
            `${app}/composer.json`,
            {},
            { workspaceRoot: root },
          );
          expect(
            projects[app].tags?.filter((tag) => tag.startsWith('app:')),
          ).toEqual([`app:${platform}`]);
        }
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
  it("adds NativePHP's files to Laravel's, for the project's AGENTS.md", async () => {
    const root = await mkdtemp(join(tmpdir(), 'nx-nativephp-notes-'));
    try {
      const notes: Record<string, unknown> = {};
      for (const platform of ['desktop', 'mobile']) {
        const app = `apps/${platform}`;
        await mkdir(join(root, app), { recursive: true });
        await writeFile(join(root, app, 'artisan'), '');
        await writeFile(
          join(root, app, 'composer.json'),
          JSON.stringify({
            require: {
              'laravel/framework': '^13',
              [`nativephp/${platform}`]: '*',
            },
          }),
        );
        const infer = createNodes[1] as unknown as (
          file: string,
          options: object,
          context: { workspaceRoot: string },
        ) => Promise<{
          projects: Record<
            string,
            {
              metadata: Record<string, { generated: { path: string }[] }>;
              targets: Record<string, { metadata?: { description?: string } }>;
            }
          >;
        }>;
        const { projects } = await infer(
          `${app}/composer.json`,
          {},
          { workspaceRoot: root },
        );
        const { found, generated } = projects[app].metadata[
          'megamono:notes'
        ] as unknown as {
          found: { what: string }[];
          generated: { path: string }[];
        };
        notes[platform] = [found[0].what, ...generated.map(({ path }) => path)];
        for (const [name, target] of Object.entries(projects[app].targets))
          expect(target.metadata?.description, name).toMatch(/^[A-Z].+\.$/);
      }
      const laravel = ['composer.lock', 'vendor/', 'bootstrap/cache/'];
      expect(notes).toEqual({
        desktop: ['NativePHP desktop app', ...laravel],
        mobile: ['NativePHP mobile app', ...laravel, 'nativephp/'],
      });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
  it('rejects invalid application IDs and mutually exclusive runtime packages', async () => {
    const tree = createTreeWithEmptyWorkspace(),
      before = tree.listChanges();
    await expect(
      generator(tree, { name: 'app', platform: 'mobile', appId: 'invalid' }),
    ).rejects.toThrow('reverse-domain');
    expect(tree.listChanges()).toEqual(before);
    await expect(
      generator(tree, {
        name: 'mobile',
        platform: 'mobile',
        appId: 'com.example.mobile',
        phpVersion: '8.3',
      }),
    ).rejects.toThrow('PHP 8.4');
    expect(tree.listChanges()).toEqual(before);
    expect(() =>
      nativePlatform({
        require: { 'nativephp/desktop': '^2', 'nativephp/mobile': '^4' },
      }),
    ).toThrow('conflict');
  });
  it('keeps native builds and installs explicit, uncached, and non-destructive', () => {
    for (const platform of ['desktop', 'mobile'] as const)
      for (const target of Object.values(
        nativeTargets('apps/native', platform),
      )) {
        expect(target.cache).toBe(false);
        expect(target.options.args).not.toContain('--force');
        expect(target.options.args).not.toContain('native:release');
      }
  });
  it("stops Nx at a composer.json that can't be read, so no graph is wrong", async () => {
    const root = await mkdtemp(join(tmpdir(), 'nx-nativephp-broken-'));
    try {
      await writeFile(join(root, 'composer.json'), '{ "a": do-not-print }');
      const infer = createNodes[1] as unknown as (
        files: readonly string[],
        options: object,
        context: { workspaceRoot: string },
      ) => Promise<unknown>;
      await expect(
        infer(['composer.json'], {}, { workspaceRoot: root }),
      ).rejects.toEqual(
        new Error('Invalid JSON in composer.json at line 1, column 8.'),
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
