/*
 * The one rule for `app:<type>` tags, shared by the generators, adoption and
 * every inference plugin. The inference plugins are published on their own and
 * can't depend on @megamono/plugin, so each ships this file. Edit it only in
 * packages/plugin/src/lib/app-type.ts, then run `node tools/sync-shared-files.mjs`.
 */
import { parseJson } from '@nx/devkit';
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

/**
 * Workspace-relative access, so one rule serves an Nx tree and the disk. Only a
 * missing path is `undefined` or empty. One that can't be read has to throw.
 */
export interface AppFiles {
  read(path: string): string | undefined;
  list(directory: string): readonly string[];
}

export function workspaceFiles(workspaceRoot: string): AppFiles {
  return {
    read: (path) => {
      try {
        return readFileSync(join(workspaceRoot, path), 'utf8');
      } catch (error) {
        if (isMissing(error)) return undefined;
        throw error;
      }
    },
    list: (directory) => {
      try {
        return readdirSync(join(workspaceRoot, directory));
      } catch (error) {
        if (isMissing(error)) return [];
        throw error;
      }
    },
  };
}

function isMissing(error: unknown): boolean {
  return ['ENOENT', 'ENOTDIR'].includes(
    (error as NodeJS.ErrnoException).code ?? '',
  );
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
 * application, or when its files show no type, or more than one, or can't be
 * read. A tag set by hand therefore always wins, and is never joined by a
 * second one.
 */
export function inferAppTypeTags(
  files: AppFiles,
  root: string,
  options: AppTypeOptions = {},
): AppTypeTag[] {
  const { type } = decide(files, root, options);
  return type ? [appTypeTag(type)] : [];
}

/** Why an application gets no tag, or nothing if it has one or can get one. */
export function missingAppTypeReason(
  files: AppFiles,
  root: string,
  options: AppTypeOptions = {},
): string | undefined {
  return decide(files, root, options).reason;
}

interface Decision {
  readonly type?: AppType;
  /** Left out when the project has a tag, or shouldn't get one. */
  readonly reason?: string;
}

function decide(
  files: AppFiles,
  root: string,
  options: AppTypeOptions,
): Decision {
  try {
    return decideFromFiles(files, root, options);
  } catch {
    return { reason: "one of its files can't be read" };
  }
}

function decideFromFiles(
  files: AppFiles,
  root: string,
  options: AppTypeOptions,
): Decision {
  const declared = declaredProject(files, root);
  const tags = [...(options.tags ?? []), ...declared.tags];
  if (tags.some(isAppTypeTag)) return {};
  if (declared.projectType && declared.projectType !== 'application') return {};
  const value = (family: string) =>
    tags
      .filter((tag) => tag.startsWith(family))
      .map((tag) => tag.split(':')[1]);
  if (value('type:').some((type) => type !== 'app')) return {};
  const names = [posix.basename(root), options.name ?? ''];
  if (
    tags.includes('role:e2e') ||
    names.some((name) => /(?:^|-)e2e$/.test(name))
  )
    return {};

  const evidence = appEvidence(files, root);
  if (options.known) evidence.add(options.known);
  // A Tauri window shows a web frontend from the same folder.
  if (evidence.has('desktop')) evidence.delete('frontend');
  if (evidence.size === 0) return { reason: "its files don't show a type" };
  const [found] = evidence;
  if (evidence.size > 1 || found === 'unclear')
    return { reason: 'its files fit more than one type' };
  const type = found === 'frontend' ? siteOrWeb(names, value('scope:')) : found;
  if (!type)
    return {
      reason:
        "it could be a site or a web app, and it isn't named `site` or `web`",
    };
  const conflict = value('platform:').find(
    (platform) => !PLATFORMS[type].includes(platform),
  );
  if (conflict !== undefined)
    return {
      reason: `its files show \`${appTypeTag(type)}\`, which doesn't fit \`platform:${conflict}\``,
    };
  return { type };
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
  const bundled = entries.some((name) => BUNDLER_CONFIG.test(name));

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
    evidence.add(bundled ? 'unclear' : 'api');

  // Electron and Capacitor put a web app inside a desktop or mobile app.
  if (
    dependencies.electron ||
    record(manifest.devDependencies).electron ||
    entries.some((name) =>
      /^(?:electron(?:[.-].+)?|forge\.config\..+|capacitor\.config\..+)$/.test(
        name,
      ),
    )
  )
    evidence.add('unclear');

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

  const worker = workerEvidence(read, bundled);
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

/** Bundlers that build a frontend. Next to a server, the app is both. */
const BUNDLER_CONFIG =
  /^(?:vite|astro|svelte|nuxt|react-router|remix)\.config\./;

/** A Worker that also serves a frontend could be a site, a web app or an API. */
function workerEvidence(
  read: (path: string) => string | undefined,
  bundled: boolean,
): 'worker' | 'unclear' | undefined {
  const name = ['wrangler.jsonc', 'wrangler.json', 'wrangler.toml'].find(
    (path) => read(path) !== undefined,
  );
  if (!name) return undefined;
  const has = wranglerKeys(name, read(name) ?? '');
  const frontend =
    bundled || has('assets') || has('site') || has('pages_build_output_dir');
  return has('main') && !frontend ? 'worker' : 'unclear';
}

/** Whether a key is set at the top level or in any `env`. */
function wranglerKeys(name: string, source: string): (key: string) => boolean {
  if (!name.endsWith('.toml')) {
    const config = json(source);
    const levels = [config, ...Object.values(record(config.env)).map(record)];
    return (key) => levels.some((level) => level[key] !== undefined);
  }
  // Without strings and comments, a key is a word before `=`, `.` or `]`.
  const keys = source.replace(
    /("(?:\\.|[^"\\\n])*"|'[^'\n]*')|#[^\n]*/g,
    (_match, text) => (text ? '""' : ''),
  );
  return (key) =>
    new RegExp(`(?:^|[\\s.[{,])${key}\\s*[\\].=]`, 'm').test(keys);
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

/** What the project's own files declare, which inference must respect. */
function declaredProject(
  files: AppFiles,
  root: string,
): { readonly tags: string[]; readonly projectType: unknown } {
  const at = (path: string) => (root === '.' ? path : `${root}/${path}`);
  const project = json(files.read(at('project.json')));
  const nx = record(json(files.read(at('package.json'))).nx);
  return {
    tags: [project.tags, nx.tags].flatMap((tags) =>
      Array.isArray(tags)
        ? tags.filter((tag): tag is string => typeof tag === 'string')
        : [],
    ),
    projectType: project.projectType ?? nx.projectType,
  };
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

/** Parsed the way Nx does, with comments and trailing commas. */
function json(source: string | undefined): Record<string, unknown> {
  return source === undefined ? {} : record(parseJson(source));
}
