import { createTreeWithEmptyWorkspace } from '@nx/devkit/testing';
import { readProjectConfiguration } from '@nx/devkit';
import {
  mkdtemp,
  writeFile,
  mkdir,
  readFile,
  readdir,
  rm,
  symlink,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  applicationPlan,
  registerLaravelProject,
} from './generators/application';
import {
  composerEdges,
  composerProject,
  createNodes,
  ownedComposer,
} from './lib/laravel';
import { materializeLaravel } from './executors/setup';

describe('Laravel workspace support', () => {
  it('plans multiple isolated applications without invoking Composer or Herd', () => {
    const tree = createTreeWithEmptyWorkspace();
    for (const name of ['portal', 'admin'])
      registerLaravelProject(tree, {
        name,
        runtime: 'herd',
        herdDomain: `acme-${name}`,
      });
    const project = readProjectConfiguration(tree, 'portal');
    expect(project.tags).toContain('app:web');
    expect(project.targets?.setup.cache).toBe(false);
    expect(project.targets?.['herd-link'].options?.args).toEqual([
      'link',
      'acme-portal',
    ]);
    expect(tree.exists('apps/portal/composer.json')).toBe(false);
    const before = tree.listChanges();
    expect(() => registerLaravelProject(tree, { name: 'portal' })).toThrow(
      'occupied',
    );
    expect(tree.listChanges()).toEqual(before);
  });
  it.each([
    '../outside',
    '/absolute',
    '.',
    'apps/../../escape',
    'apps/a;bad',
    'vendor/app',
    'apps/nativephp/ignored',
    'dist/app',
  ])('rejects unsafe destination %s before mutation', (directory) => {
    const tree = createTreeWithEmptyWorkspace(),
      before = tree.listChanges();
    expect(() =>
      registerLaravelProject(tree, { name: 'app', directory }),
    ).toThrow();
    expect(tree.listChanges()).toEqual(before);
  });
  it('infers a type for pages-only Laravel apps, never for libraries', async () => {
    const root = await mkdtemp(join(tmpdir(), 'nx-laravel-type-'));
    const infer = createNodes[1] as unknown as (
      file: string,
      options: object,
      context: { workspaceRoot: string },
    ) => Promise<{ projects: Record<string, { tags?: string[] }> }>;
    const appTags = async (path: string, files: Record<string, string>) => {
      await mkdir(join(root, path, 'routes'), { recursive: true });
      for (const [name, content] of Object.entries(files))
        await writeFile(join(root, path, name), content);
      const { projects } = await infer(
        `${path}/composer.json`,
        {},
        { workspaceRoot: root },
      );
      return projects[path].tags?.filter((tag) => tag.startsWith('app:'));
    };
    const laravel = {
      artisan: '',
      'composer.json': '{"require":{"laravel/framework":"^13"}}',
      'routes/web.php': '',
    };
    try {
      expect(await appTags('apps/web', laravel)).toEqual(['app:web']);
      expect(await appTags('apps/portal', laravel)).toEqual([]);
      expect(
        await appTags('apps/site', { ...laravel, 'routes/api.php': '' }),
      ).toEqual([]);
      expect(await appTags('libs/web', { 'composer.json': '{}' })).toEqual([]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
  it('distinguishes Laravel applications and Composer libraries with safe, non-cached targets', () => {
    expect(
      composerProject(
        'apps/api',
        { require: { 'laravel/framework': '^13' } },
        true,
      ).projectType,
    ).toBe('application');
    const lib = composerProject('libs/domain', { name: 'acme/domain' }, false);
    expect(lib.projectType).toBe('library');
    expect(lib.tags).toContain('type:util');
    expect(lib.targets?.test).toBeUndefined();
    for (const root of [
      'apps/api/vendor/pkg/composer.json',
      'node_modules/test/composer.json',
      'apps/mobile/nativephp/ios/composer.json',
      '.yalc/package/composer.json',
      'apps/.megamono-laravel-temp/composer.json',
    ])
      expect(ownedComposer(root)).toBe(false);
  });
  it("says which files Composer and Laravel write, for the project's AGENTS.md", () => {
    const notes = (manifest: object, laravel: boolean) =>
      composerProject('apps/api', manifest, laravel).metadata?.[
        'megamono:notes'
      ] as { generated: { path: string }[] };
    const laravel = { require: { 'laravel/framework': '^13' } };
    expect(notes(laravel, true)).toMatchObject({
      schemaVersion: 1,
      found: [{ what: 'Laravel app', from: 'composer.json' }],
      tools: ['composer', 'php artisan'],
      graph: [{ path: 'composer.json' }],
    });
    expect(notes(laravel, true).generated.map(({ path }) => path)).toEqual([
      'composer.lock',
      'vendor/',
      'bootstrap/cache/',
    ]);
    // No target updates the lock file, so the notes can't send people to one.
    expect(notes(laravel, true).generated[0]).toEqual({
      path: 'composer.lock',
      why: expect.stringContaining('run composer update yourself'),
    });
    expect(
      Object.values(composerProject('a', laravel, true).targets ?? {}).some(
        ({ options }) => JSON.stringify(options).includes('update'),
      ),
    ).toBe(false);
    const library = { config: { 'vendor-dir': 'lib/packages/' } };
    expect(notes(library, false).generated.map(({ path }) => path)).toEqual([
      'composer.lock',
      'lib/packages/',
    ]);
    // Nx adds the lists of two plugins together, in place.
    expect(notes(laravel, true).generated).not.toBe(
      notes(laravel, true).generated,
    );
  });
  it('creates only declared Composer path dependency edges, including nested wildcard packages', () => {
    const records = [
      {
        project: 'api',
        root: 'apps/api',
        manifest: {
          require: { 'acme/domain': '*' },
          repositories: [{ type: 'path', url: '../../libs/php/*' }],
        },
      },
      {
        project: 'domain',
        root: 'libs/php/domain',
        manifest: { name: 'acme/domain' },
      },
      {
        project: 'unused',
        root: 'libs/php/unused',
        manifest: { name: 'acme/unused' },
      },
    ];
    expect(composerEdges(records, '/workspace')).toEqual([
      {
        source: 'api',
        target: 'domain',
        sourceFile: 'apps/api/composer.json',
        type: 'static',
      },
    ]);
    expect(
      composerEdges(
        records.map((record) => ({
          ...record,
          manifest: { ...record.manifest, repositories: [] },
        })),
        '/workspace',
      ),
    ).toEqual([]);
  });
});

describe('staged Laravel materialization', () => {
  it.each([
    'success',
    'composer-failure',
    'concurrent-edit',
    'source-symlink',
    'metadata-symlink',
  ])('preserves application data during %s', async (scenario) => {
    const root = await mkdtemp(join(tmpdir(), 'megamono-laravel-test-'));
    const app = join(root, 'apps/portal');
    await mkdir(app, { recursive: true });
    await writeFile(join(app, 'project.json'), '{}');
    const plan = applicationPlan({ name: 'portal' });
    await writeFile(join(app, 'megamono-laravel.json'), JSON.stringify(plan));
    if (scenario === 'metadata-symlink') {
      await rm(join(app, 'project.json'));
      await writeFile(join(root, 'outside.json'), '{}');
      await symlink(join(root, 'outside.json'), join(app, 'project.json'));
    }
    const commands: string[][] = [];
    const runner = async (_tool: string, args: readonly string[]) => {
      commands.push([...args]);
      if (scenario === 'composer-failure') throw new Error('Composer failed');
      const source = args[2];
      await mkdir(source);
      await writeFile(
        join(source, 'composer.json'),
        '{"require":{"laravel/framework":"^13.0"}}',
      );
      await writeFile(join(source, 'artisan'), '<?php');
      if (scenario === 'concurrent-edit')
        await writeFile(join(app, 'keep.txt'), 'user data');
      if (scenario === 'source-symlink')
        await symlink(join(root, 'apps'), join(source, 'unsafe'));
    };
    try {
      if (scenario === 'success') {
        await materializeLaravel(root, 'apps/portal', runner);
        await materializeLaravel(root, 'apps/portal', runner);
        expect(commands).toHaveLength(1);
        expect(commands[0]).toEqual(
          expect.arrayContaining([
            '--no-install',
            '--no-scripts',
            '--no-plugins',
          ]),
        );
        expect(await readFile(join(app, 'artisan'), 'utf8')).toBe('<?php');
      } else {
        await expect(
          materializeLaravel(root, 'apps/portal', runner),
        ).rejects.toThrow();
        expect(await readFile(join(app, 'megamono-laravel.json'), 'utf8')).toBe(
          JSON.stringify(plan),
        );
        await expect(readFile(join(app, 'artisan'))).rejects.toThrow();
        if (scenario === 'concurrent-edit')
          expect(await readFile(join(app, 'keep.txt'), 'utf8')).toBe(
            'user data',
          );
      }
      expect((await readdir(app)).includes('.megamono-setup.lock')).toBe(false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
  it("stops Nx at a composer.json that can't be read, so no graph is wrong", async () => {
    const root = await mkdtemp(join(tmpdir(), 'nx-laravel-broken-'));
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
