import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  APP_TYPES,
  appTypeTag,
  inferAppTypeTags,
  missingAppTypeReason,
  withAppTypeTag,
  workspaceFiles,
  type AppTypeOptions,
} from './app-type';

const workspaces: string[] = [];
afterEach(() => {
  for (const root of workspaces.splice(0))
    rmSync(root, { recursive: true, force: true });
});

function write(root: string, files: Record<string, string>) {
  const workspace = mkdtempSync(join(tmpdir(), 'megamono-app-type-'));
  workspaces.push(workspace);
  for (const [path, content] of Object.entries(files)) {
    const file = join(workspace, root, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, content);
  }
  return workspace;
}

function infer(
  root: string,
  files: Record<string, string>,
  options?: AppTypeOptions,
) {
  return inferAppTypeTags(workspaceFiles(write(root, files)), root, options);
}

const next = { 'next.config.js': 'module.exports = {};' };
const nest = {
  'src/main.ts':
    "import { NestFactory } from '@nestjs/core';\nconst app = await NestFactory.create<NestExpressApplication>(AppModule);",
};
const worker = {
  'wrangler.jsonc': '{ // comment\n "name": "edge", "main": "src/index.ts" }',
};
const xcode = (product: string) => ({
  'App.xcodeproj/project.pbxproj': `productType = "com.apple.product-type.${product}";`,
});
const tauri = { 'src-tauri/tauri.conf.json': '{}' };
const laravel = (
  require: Record<string, string> = {},
  routes: string[] = ['web'],
) => ({
  artisan: '',
  'composer.json': JSON.stringify({
    require: { 'laravel/framework': '^13.0', ...require },
  }),
  ...Object.fromEntries(routes.map((name) => [`routes/${name}.php`, '<?php'])),
});

describe('app type tags', () => {
  it('gives every type that can be added exactly one tag', () => {
    const packages = join(__dirname, '../../..');
    const schema = JSON.parse(
      readFileSync(join(__dirname, '../generators/app/schema.json'), 'utf8'),
    ) as { properties: { type: { enum: string[] } } };
    const listed = (file: string, list: RegExp, item: RegExp) =>
      [
        ...(
          readFileSync(join(packages, file), 'utf8').match(list)?.[1] ?? ''
        ).matchAll(item),
      ].map((match) => match[1]);
    const offered = {
      generator: schema.properties.type.enum,
      'megamono add app': listed(
        'cli/src/lib/commands.ts',
        /APP_TYPE_CHOICES[^=]*= \[([\s\S]*?)\n\];/,
        /name: '([^']+)'/g,
      ),
      'create-megamono': listed(
        'create-megamono/src/lib/create-megamono.ts',
        /APP_IDS = \[([\s\S]*?)\]/,
        /'([^']+)'/g,
      ),
    };
    for (const [source, types] of Object.entries(offered))
      expect([...types].sort(), source).toEqual([...APP_TYPES].sort());
    expect(APP_TYPES.map(appTypeTag)).toEqual([
      'app:web',
      'app:site',
      'app:api',
      'app:worker',
      'app:mobile',
      'app:desktop',
      'app:apple',
      'app:android',
      'app:extension',
    ]);
  });

  it.each([
    ['apps/web', next, 'app:web'],
    ['apps/site', next, 'app:site'],
    ['apps/api', nest, 'app:api'],
    ['apps/edge', worker, 'app:worker'],
    ['apps/edge', { 'wrangler.toml': 'main = "src/index.ts"' }, 'app:worker'],
    [
      'apps/edge',
      {
        'wrangler.toml':
          'main = "a.ts" # assets = none\n[vars]\nHOME = "[site]"',
      },
      'app:worker',
    ],
    ['apps/phone', { 'app.json': '{"expo":{}}' }, 'app:mobile'],
    [
      'apps/phone',
      { 'package.json': '{"dependencies":{"react-native":"1"}}' },
      'app:mobile',
    ],
    ['apps/desk', tauri, 'app:desktop'],
    ['apps/desk', { ...tauri, ...next }, 'app:desktop'],
    ['apps/mac', xcode('application'), 'app:apple'],
    [
      'apps/droid',
      {
        'settings.gradle.kts': '',
        'app/src/main/AndroidManifest.xml': '<manifest/>',
      },
      'app:android',
    ],
    ['apps/clip', { 'wxt.config.ts': '' }, 'app:extension'],
    [
      'apps/clip',
      { 'public/manifest.json': '{"manifest_version":3}' },
      'app:extension',
    ],
    ['apps/site', laravel(), 'app:site'],
    ['apps/pos', laravel({ 'nativephp/desktop': '^2.0' }), 'app:desktop'],
    ['apps/pos', laravel({ 'nativephp/mobile': '^4.0' }), 'app:mobile'],
  ])('reads a clear type in %s', (root, files, tag) => {
    expect(infer(root, files)).toEqual([tag]);
  });

  it.each<[string, string, Record<string, string>]>([
    ['nothing recognizable', 'apps/web', { 'src/main.ts': 'listen()' }],
    ['a Next.js app named neither site nor web', 'apps/portal', next],
    ['Next.js and Nest', 'apps/web', { ...next, ...nest }],
    ['Next.js on Cloudflare', 'apps/web', { ...next, ...worker }],
    [
      'a Worker with a frontend',
      'apps/edge',
      { ...worker, 'vite.config.ts': '' },
    ],
    [
      'Cloudflare Pages',
      'apps/edge',
      { 'wrangler.toml': 'pages_build_output_dir = "dist"' },
    ],
    [
      'static assets on Cloudflare',
      'apps/edge',
      { 'wrangler.toml': 'main = "a.ts"\n[assets]\ndirectory = "dist"' },
    ],
    [
      'a commented-out Worker entry',
      'apps/edge',
      { 'wrangler.jsonc': '{ // "main": "src/index.ts"\n }' },
    ],
    [
      'a Nest microservice',
      'apps/jobs',
      {
        'src/main.ts':
          "import { NestFactory } from '@nestjs/core';\nNestFactory.createMicroservice(AppModule);",
      },
    ],
    ['Nest with Vite', 'apps/api', { ...nest, 'vite.config.ts': '' }],
    [
      'Next.js with Electron',
      'apps/web',
      { ...next, 'package.json': '{"devDependencies":{"electron":"41"}}' },
    ],
    [
      'Next.js with an Electron folder',
      'apps/web',
      { ...next, 'electron/main.ts': '' },
    ],
    [
      'Next.js with Capacitor',
      'apps/web',
      { ...next, 'capacitor.config.ts': '' },
    ],
    ...[
      '[env.production.assets]\ndirectory = "dist"',
      '[env.production]\nassets = { directory = "dist" }',
      'env.production.assets.directory = "dist"',
    ].map((toml): [string, string, Record<string, string>] => [
      `a Worker with assets in one environment: ${toml}`,
      'apps/edge',
      { 'wrangler.toml': `main = "a.ts"\n${toml}` },
    ]),
    [
      'a Worker with assets in one environment of wrangler.jsonc',
      'apps/edge',
      {
        'wrangler.jsonc':
          '{ "main": "a.ts", "env": { "production": { "assets": {}, }, }, }',
      },
    ],
    [
      'a library in project.json',
      'packages/edge',
      { ...worker, 'project.json': '{"projectType":"library"}' },
    ],
    [
      'a library in package.json',
      'packages/edge',
      { ...worker, 'package.json': '{"nx":{"projectType":"library"}}' },
    ],
    ['an Xcode framework', 'apps/kit', xcode('framework')],
    ['a Swift command line tool', 'apps/tool', { 'Package.swift': '' }],
    ['a Rust binary', 'apps/daemon', { 'Cargo.toml': '' }],
    ['Laravel with pages and an API', 'apps/web', laravel({}, ['web', 'api'])],
    [
      'NativePHP for both platforms',
      'apps/pos',
      laravel({ 'nativephp/desktop': '^2.0', 'nativephp/mobile': '^4.0' }),
    ],
    [
      'a web app manifest',
      'apps/pwa',
      { 'public/manifest.json': '{"name":"a"}' },
    ],
  ])('adds nothing for %s', (_case, root, files) => {
    expect(infer(root, files)).toEqual([]);
  });

  it('tells a site from a web app by folder or project name', () => {
    expect(infer('apps/frontend', next, { name: '@acme/site' })).toEqual([
      'app:site',
    ]);
    expect(
      infer('apps/acme-web', next, { name: 'x', tags: ['scope:acme'] }),
    ).toEqual(['app:web']);
    expect(infer('apps/docs-site', next)).toEqual([]);
    expect(infer('apps/site', next, { name: 'web' })).toEqual([]);
  });

  it('never adds to or replaces a tag set by hand', () => {
    const tagged = '{"tags":["app:api"]}';
    expect(infer('apps/web', { ...next, 'project.json': tagged })).toEqual([]);
    expect(
      infer('apps/web', { ...next, 'package.json': `{"nx":${tagged}}` }),
    ).toEqual([]);
    expect(infer('apps/web', next, { tags: ['app:storefront'] })).toEqual([]);
    expect(withAppTypeTag(['app:api', 'type:app'], 'worker')).toEqual([
      'app:api',
      'type:app',
    ]);
  });

  it('reads project files the way Nx does', () => {
    const tagged =
      '{\n  // Serves the public API.\n  "tags": ["app:api",], /* ours */\n}';
    expect(infer('apps/edge', { ...worker, 'project.json': tagged })).toEqual(
      [],
    );
    expect(
      infer('apps/edge', { ...worker, 'package.json': `{"nx":${tagged},}` }),
    ).toEqual([]);
    expect(
      infer('apps/edge', {
        ...worker,
        'project.json': '{ "tags": ["type:app",], } // no app tag',
      }),
    ).toEqual(['app:worker']);
  });

  it('adds nothing when a file has errors or cannot be read', () => {
    const files = { ...worker, 'project.json': '{"tags":["app:api"]' };
    expect(infer('apps/edge', files)).toEqual([]);

    const workspace = write('apps/edge', { ...files, 'project.json': '{}' });
    const disk = workspaceFiles(workspace);
    expect(inferAppTypeTags(disk, 'apps/edge')).toEqual(['app:worker']);
    // A folder in the file's place can't be read either, even by root.
    rmSync(join(workspace, 'apps/edge/project.json'));
    mkdirSync(join(workspace, 'apps/edge/project.json'));
    expect(inferAppTypeTags(disk, 'apps/edge')).toEqual([]);
    expect(missingAppTypeReason(disk, 'apps/edge')).toMatch(/can't be read/);
  });

  it('says why an application gets no tag', () => {
    const reason = (
      root: string,
      files: Record<string, string>,
      options?: AppTypeOptions,
    ) =>
      missingAppTypeReason(workspaceFiles(write(root, files)), root, options);
    expect(reason('apps/store', next)).toMatch(/site or a web app/);
    expect(reason('apps/web', { ...next, ...nest })).toMatch(/more than one/);
    expect(reason('apps/edge', { ...nest, 'vite.config.ts': '' })).toMatch(
      /more than one/,
    );
    expect(reason('apps/tool', {})).toMatch(/don't show a type/);
    expect(reason('apps/web', next, { tags: ['platform:node'] })).toMatch(
      /`app:web`, which doesn't fit `platform:node`/,
    );
    // Nothing to say about these.
    expect(reason('apps/web', next)).toBeUndefined();
    expect(reason('apps/store', next, { tags: ['app:web'] })).toBeUndefined();
    expect(reason('apps/store', next, { tags: ['type:ui'] })).toBeUndefined();
    expect(reason('apps/store-e2e', next)).toBeUndefined();
  });

  it('leaves libraries, e2e projects and contradicting platforms alone', () => {
    expect(infer('apps/web', next, { tags: ['type:ui'] })).toEqual([]);
    expect(infer('apps/web', next, { tags: ['type:e2e'] })).toEqual([]);
    expect(infer('apps/web', next, { tags: ['role:e2e'] })).toEqual([]);
    expect(infer('apps/web', next, { name: 'web-e2e' })).toEqual([]);
    expect(infer('apps/web', next, { tags: ['platform:node'] })).toEqual([]);
  });
});
