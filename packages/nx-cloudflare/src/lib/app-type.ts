/*
 * The one rule for `app:<type>` tags, shared by the generators, adoption and
 * every inference plugin. The inference plugins are published on their own and
 * can't depend on @megamono/plugin, so each ships this file. Edit it only in
 * packages/plugin/src/lib/app-type.ts, then run `node tools/sync-app-type.mjs`.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join, posix } from 'node:path';

/** Every type `megamono add app` can create. */
export const APP_TYPES = [
  'web',
  'site',
  'api',
  'worker',
  'mobile',
  'desktop',
  'apple',
  'android',
  'extension',
] as const;

export type AppType = (typeof APP_TYPES)[number];
export type AppTypeTag = `app:${AppType}`;

/** Platforms each type can run on. Any other `platform:` tag is a conflict. */
const PLATFORMS: Record<AppType, readonly string[]> = {
  web: ['web', 'php'],
  site: ['web', 'php'],
  api: ['node'],
  worker: ['worker'],
  mobile: ['mobile', 'php'],
  desktop: ['rust', 'php'],
  apple: ['apple'],
  android: ['android'],
  extension: ['extension'],
};

export function appTypeTag(type: AppType): AppTypeTag {
  return `app:${type}`;
}

/** Adds the type a generator knows, unless the caller already chose one. */
export function withAppTypeTag(
  tags: readonly string[],
  type: AppType,
): string[] {
  return tags.some(isAppTypeTag) ? [...tags] : [appTypeTag(type), ...tags];
}

export function isAppTypeTag(tag: string): boolean {
  return tag.startsWith('app:');
}

/** Workspace-relative access, so one rule serves an Nx tree and the disk. */
export interface AppFiles {
  read(path: string): string | undefined;
  list(directory: string): readonly string[];
}

export function workspaceFiles(workspaceRoot: string): AppFiles {
  return {
    read: (path) => {
      try {
        return readFileSync(join(workspaceRoot, path), 'utf8');
      } catch {
        return undefined;
      }
    },
    list: (directory) => {
      try {
        return readdirSync(join(workspaceRoot, directory));
      } catch {
        return [];
      }
    },
  };
}

export interface AppTypeOptions {
  /** The Nx project name, used only to tell a site from a web app. */
  readonly name?: string;
  /** Tags already known for the project, besides those in its own files. */
  readonly tags?: readonly string[];
  /** A type the caller established from configuration this rule can't see. */
  readonly known?: Exclude<AppType, 'site' | 'web'>;
}

/**
 * The `app:<type>` tag to add to an application, or nothing.
 *
 * Nothing is added when the project already has an `app:` tag, isn't an
 * application, or when its files show no type, or more than one. A tag set by
 * hand therefore always wins, and is never joined by a second one.
 */
export function inferAppTypeTags(
  files: AppFiles,
  root: string,
  options: AppTypeOptions = {},
): AppTypeTag[] {
  const tags = [...(options.tags ?? []), ...declaredTags(files, root)];
  if (tags.some(isAppTypeTag)) return [];
  const value = (family: string) =>
    tags
      .filter((tag) => tag.startsWith(family))
      .map((tag) => tag.split(':')[1]);
  if (value('type:').some((type) => type !== 'app')) return [];
  const names = [posix.basename(root), options.name ?? ''];
  if (
    tags.includes('role:e2e') ||
    names.some((name) => /(?:^|-)e2e$/.test(name))
  )
    return [];

  const evidence = appEvidence(files, root);
  if (options.known) evidence.add(options.known);
  // A Tauri window shows a web frontend from the same folder.
  if (evidence.has('desktop')) evidence.delete('frontend');
  if (evidence.size !== 1) return [];
  const [found] = evidence;
  const type = found === 'frontend' ? siteOrWeb(names, value('scope:')) : found;
  if (
    !type ||
    type === 'unclear' ||
    value('platform:').some((platform) => !PLATFORMS[type].includes(platform))
  )
    return [];
  return [appTypeTag(type)];
}

/**
 * The same framework builds both, so only the project's folder or name can say
 * which one it is: `apps/site`, `site`, `@acme/site` or `acme-site`.
 */
function siteOrWeb(
  names: readonly string[],
  scopes: readonly string[],
): 'site' | 'web' | undefined {
  const found = new Set(
    names
      .map((name) => name.split('/').at(-1) ?? '')
      .map((name) => {
        const scope = scopes.find((value) => name.startsWith(`${value}-`));
        return scope ? name.slice(scope.length + 1) : name;
      })
      .filter((name) => name === 'site' || name === 'web'),
  );
  return found.size === 1 ? ([...found][0] as 'site' | 'web') : undefined;
}

/** `frontend` is a site or a web app; `unclear` is an app of no single type. */
type Evidence = Exclude<AppType, 'site' | 'web'> | 'frontend' | 'unclear';

/** Everything the project's own folder shows. More than one is a conflict. */
function appEvidence(files: AppFiles, root: string): Set<Evidence> {
  const evidence = new Set<Evidence>();
  const at = (path: string) => (root === '.' ? path : `${root}/${path}`);
  const read = (path: string) => files.read(at(path));
  const has = (path: string) => read(path) !== undefined;
  const entries = files.list(root);
  const manifest = json(read('package.json'));
  const dependencies = record(manifest.dependencies);

  if (
    entries.some((name) => /^next\.config\.[cm]?[jt]s$/.test(name)) ||
    dependencies.next
  )
    evidence.add('frontend');

  // Only an HTTP server: Nest also starts microservices and scripts.
  const main = read('src/main.ts') ?? read('src/main.js') ?? '';
  if (
    main.includes('@nestjs/core') &&
    /\bNestFactory\s*\.\s*create\s*[<(]/.test(main)
  )
    evidence.add('api');

  if (record(json(read('app.json'))).expo || dependencies.expo)
    evidence.add('mobile');
  if (dependencies['react-native']) evidence.add('mobile');

  if (
    ['src-tauri/', ''].some((host) =>
      ['tauri.conf.json', 'tauri.conf.json5', 'Tauri.toml'].some((name) =>
        has(`${host}${name}`),
      ),
    )
  )
    evidence.add('desktop');

  const worker = workerEvidence(read, entries);
  if (worker) evidence.add(worker);

  if (
    entries.some(
      (name) =>
        name.endsWith('.xcodeproj') &&
        /com\.apple\.product-type\.application\b/.test(
          read(`${name}/project.pbxproj`) ?? '',
        ),
    )
  )
    evidence.add('apple');

  if (
    has('app/src/main/AndroidManifest.xml') &&
    (has('settings.gradle.kts') || has('settings.gradle'))
  )
    evidence.add('android');

  if (
    entries.some((name) => /^wxt\.config\.(?:ts|js|mjs|mts)$/.test(name)) ||
    ['', 'public/', 'src/'].some((directory) =>
      ['manifest.json', 'manifest.chrome.json', 'manifest.firefox.json'].some(
        (name) =>
          [2, 3].includes(
            json(read(`${directory}${name}`)).manifest_version as number,
          ),
      ),
    )
  )
    evidence.add('extension');

  for (const item of laravelEvidence(read, has)) evidence.add(item);
  return evidence;
}

/** A Worker that also serves a frontend could be a site, a web app or an API. */
function workerEvidence(
  read: (path: string) => string | undefined,
  entries: readonly string[],
): 'worker' | 'unclear' | undefined {
  const name = ['wrangler.jsonc', 'wrangler.json', 'wrangler.toml'].find(
    (path) => read(path) !== undefined,
  );
  if (!name) return undefined;
  const source = read(name) ?? '';
  const keys = name.endsWith('.toml')
    ? (key: string) =>
        new RegExp(`^\\s*(?:\\[\\s*)?${key}\\s*[\\]=]`, 'm').test(source)
    : (key: string) =>
        new RegExp(`"${key}"\\s*:`).test(
          source.replace(
            /("(?:\\.|[^"\\])*")|\/\/[^\n]*|\/\*[\s\S]*?\*\//g,
            '$1',
          ),
        );
  const frontend =
    keys('assets') ||
    keys('site') ||
    keys('pages_build_output_dir') ||
    entries.some((entry) =>
      /^(?:vite|astro|svelte|nuxt|react-router|remix)\.config\./.test(entry),
    );
  return keys('main') && !frontend ? 'worker' : 'unclear';
}

/** Laravel serves pages from routes/web.php; an API as well is a second type. */
function laravelEvidence(
  read: (path: string) => string | undefined,
  has: (path: string) => boolean,
): Evidence[] {
  const required = record(json(read('composer.json')).require);
  if (!required['laravel/framework'] || !has('artisan')) return [];
  const native = [
    ...(required['nativephp/desktop'] ? (['desktop'] as const) : []),
    ...(required['nativephp/mobile'] ? (['mobile'] as const) : []),
  ];
  if (native.length > 0) return native;
  return [
    has('routes/web.php') && !has('routes/api.php') ? 'frontend' : 'unclear',
  ];
}

/** Tags written in the project's own files, which inference must respect. */
function declaredTags(files: AppFiles, root: string): string[] {
  const at = (path: string) => (root === '.' ? path : `${root}/${path}`);
  return [
    json(files.read(at('project.json'))).tags,
    record(json(files.read(at('package.json'))).nx).tags,
  ].flatMap((tags) =>
    Array.isArray(tags)
      ? tags.filter((tag): tag is string => typeof tag === 'string')
      : [],
  );
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function json(source: string | undefined): Record<string, unknown> {
  try {
    return record(JSON.parse(source ?? '{}'));
  } catch {
    return {};
  }
}
