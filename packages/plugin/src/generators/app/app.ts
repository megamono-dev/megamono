import {
  planAgentsMap,
  updatesAgentsMap,
  type PlannedProject,
} from '../../lib/agents/generator';
import { preserveWorkspaceYaml } from '../../lib/preserve-workspace-yaml';
import { wireGeneratedReactLint } from '../../lib/generated-react-lint';
import { wireExpoValidation } from '../../lib/expo-validation';
import { configureApiDevPort, configureWorkerDevPort } from './dev-port';
import { prepareNextInference, configureNextRuntime } from './web-runtime';
import {
  canInferGeneratedLibrary,
  inferGeneratedProjectLint,
  scopeGeneratedLibraryInference,
} from '../../lib/generated-library-inference';
import {
  appendEslintFlatConfig,
  findEslintFlatConfig,
  prependEslintFlatConfig,
} from '../../lib/eslint-flat-config';
import {
  installedNx,
  legacyEslintConfig,
  missingNxEslintPackages,
} from '../../lib/eslint-setup';
import { createAndroidApp, validateAndroidApplicationId } from './android';
import { alignReactDomTypes } from './react-types';
import {
  addDependenciesToPackageJson,
  formatFiles,
  getProjects,
  installPackagesTask,
  logger,
  readJson,
  runTasksInSerial,
  updateJson,
  updateProjectConfiguration,
  visitNotIgnoredFiles,
  workspaceRoot,
  writeJson,
  type GeneratorCallback,
  type ProjectConfiguration,
  type Tree,
} from '@nx/devkit';
import { prompt } from 'enquirer';
import { isMap, isSeq, parseDocument } from 'yaml';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, posix } from 'node:path';
import { intersects, minVersion, satisfies, subset, validRange } from 'semver';
import { isSafeWorkspaceRelativePath } from '../../lib/config';
import { browserLib } from '../../lib/tsconfig';
import { nxWorkspaceCapabilities } from '../../lib/workspace-compatibility';
import {
  selectExpoSdk,
  type ExpoSdkRegistry,
  type ExpoSdkSelection,
} from './expo-sdk';
import {
  assertWorkspaceMutationGitPreflight,
  cliInstallChanges,
  collectWorkspaceInitHostState,
} from '../../lib/workspace-init-preflight';
import type { AppGeneratorSchema, AppType } from './schema';
import {
  isPackageManager,
  lockfileManagers,
  packageManagerAdapter,
  packageManagerExec,
  type PackageManager,
} from '../../lib/package-manager';
import {
  WEB_STYLING_OPTIONS,
  detectWebStyling,
  isWebStyling,
  type ResolvedWebStyling,
  type WebStyling,
} from '../../lib/web-styling';
import { APP_TYPES, appTypeTag, isAppTypeTag } from '../../lib/app-type';
import { projectScope } from '../../lib/workspace-scope';
import {
  billboardCss,
  billboardGlobalCss,
  billboardSource as styledBillboardSource,
} from './web-billboard';

export { APP_TYPES };

const APP_TYPE_SET = new Set<string>(APP_TYPES);
const APP_LABELS: Record<AppType, string> = {
  web: 'Web app',
  site: 'Marketing site',
  api: 'Nest API',
  worker: 'Cloudflare Worker',
  mobile: 'Expo mobile app',
  desktop: 'Tauri desktop app',
  apple: 'Apple native app',
  android: 'Android native Kotlin app',
  extension: 'WXT browser extension',
};
const compatibility = JSON.parse(
  readFileSync(join(__dirname, '../../../compatibility.json'), 'utf8'),
) as {
  readonly scaffoldPackages: Record<string, string>;
  readonly expoSdks: ExpoSdkRegistry;
  readonly rustCrates: Record<string, string>;
  readonly tauri: { readonly rustVersion: string };
};

function packageVersion(name: string): string {
  const version = compatibility.scaffoldPackages[name];
  if (!version) {
    throw new AppGeneratorError(
      `No compatible scaffold package version is registered for ${name}.`,
      3,
      'compatibility',
    );
  }
  return version;
}

function rustCrateVersion(name: string): string {
  const version = compatibility.rustCrates[name];
  if (!version) {
    throw new AppGeneratorError(
      `No compatible Rust crate version is registered for ${name}.`,
      3,
      'compatibility',
    );
  }
  return version;
}

interface NormalizedAppOptions {
  readonly type: AppType;
  readonly name: string;
  readonly displayName?: string;
  readonly applicationId?: string;
  readonly directory: string;
  readonly scope: string;
  readonly projectName: string;
  readonly packageName: string;
  readonly platform:
    | 'web'
    | 'node'
    | 'worker'
    | 'mobile'
    | 'apple'
    | 'android'
    | 'rust'
    | 'extension';
  readonly tags: readonly string[];
  readonly port?: number;
  readonly styling?: ResolvedWebStyling;
  readonly router?: 'pages' | 'app';
  readonly applePlatforms?: string;
  readonly appleProjectName?: string;
  readonly appleTargetLayout?: 'multiplatform' | 'separate';
  readonly appleDeviceFamily?: 'universal' | 'iphone' | 'ipad';
  readonly manifestVersion?: 2 | 3;
  readonly contentScriptMatches?: string[];
  readonly packageManager: PackageManager;
  readonly workspaceName: string;
  readonly requestedApps: readonly AppType[];
  readonly requestedServices: readonly string[];
  readonly serviceRunner: 'none' | 'springbar';
  readonly dryRun: boolean;
  readonly bootstrap: boolean;
}

export class AppGeneratorError extends Error {
  readonly diagnosticCode: string;

  constructor(
    message: string,
    readonly exitCode: 2 | 3 | 4,
    diagnostic: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = 'AppGeneratorError';
    this.diagnosticCode = `app-${diagnostic}`;
  }
}

function canPrompt(options: AppGeneratorSchema): boolean {
  return (
    options.interactive !== false &&
    process.stdin.isTTY === true &&
    process.stdout.isTTY === true
  );
}

async function resolveType(options: AppGeneratorSchema): Promise<AppType> {
  if (options.type) {
    if (!APP_TYPE_SET.has(options.type)) {
      throw new AppGeneratorError(
        `Unknown application type ${options.type}. Expected one of: ${APP_TYPES.join(', ')}.`,
        2,
        'options',
      );
    }
    return options.type;
  }
  if (!canPrompt(options)) {
    throw new AppGeneratorError(
      `Application type is required in non-interactive mode. Expected one of: ${APP_TYPES.join(', ')}.`,
      4,
      'decision-required',
    );
  }
  const answer = await prompt<{ type: AppType }>({
    type: 'select',
    name: 'type',
    message: 'Which application preset should be added?',
    choices: APP_TYPES.map((type) => ({
      name: type,
      message: APP_LABELS[type],
    })),
  });
  return answer.type;
}

function slug(value: string, label: string): string {
  const normalized = value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  if (!normalized) {
    throw new AppGeneratorError(
      `${label} must contain a letter or number.`,
      2,
      'options',
    );
  }
  return normalized;
}

function packageManager(tree: Tree): PackageManager {
  const managers = lockfileManagers((path) => tree.exists(path));
  const declared = readJson<{ packageManager?: string }>(
    tree,
    'package.json',
  ).packageManager?.split('@')[0];
  if (managers.length > 1) {
    throw new AppGeneratorError(
      `Conflicting root package-manager lockfiles are not supported: ${managers.join(', ')}.`,
      3,
      'package-manager',
    );
  }
  const locked = managers[0];
  if (declared && !isPackageManager(declared)) {
    throw new AppGeneratorError(
      `Unsupported package manager ${declared}.`,
      3,
      'package-manager',
    );
  }
  if (declared && locked && declared !== locked) {
    throw new AppGeneratorError(
      `package.json declares ${declared}, but the root lockfile belongs to ${locked}.`,
      3,
      'package-manager',
    );
  }
  const selected = locked ?? (declared as PackageManager | undefined);
  if (!selected) {
    throw new AppGeneratorError(
      'Declare packageManager or commit a supported root lockfile before adding an application.',
      3,
      'package-manager',
    );
  }
  return selected;
}

function platform(type: AppType): NormalizedAppOptions['platform'] {
  if (type === 'api') return 'node';
  if (type === 'worker') return 'worker';
  if (type === 'mobile') return 'mobile';
  if (type === 'apple') return 'apple';
  if (type === 'android') return 'android';
  if (type === 'desktop') return 'rust';
  if (type === 'extension') return 'extension';
  return 'web';
}

function automaticPort(
  type: AppType,
  name: string,
  scope: string,
  configured: Readonly<Record<string, number>>,
): number | undefined {
  if (configured[name]) return configured[name];
  if (type !== 'api' && type !== 'site' && type !== 'web' && type !== 'worker')
    return undefined;
  const hash = [...scope].reduce(
    (value, character) => (value * 31 + (character.codePointAt(0) ?? 0)) >>> 0,
    0,
  );
  const workspaceBase = 40_000 + (hash % 8_000);
  const preferred =
    type === 'worker'
      ? 8787
      : workspaceBase + { api: 0, site: 1, web: 2 }[type];
  if (name === type) return preferred;
  const assigned = new Set(Object.values(configured));
  let candidate = preferred + 10;
  while (assigned.has(candidate)) candidate += 1;
  return candidate;
}

function csv<T extends string>(
  value: string | undefined,
  allowed?: ReadonlySet<string>,
): T[] {
  return [
    ...new Set(
      (value ?? '')
        .split(',')
        .map((entry) => entry.trim())
        .filter(Boolean),
    ),
  ].filter((entry) => !allowed || allowed.has(entry)) as T[];
}

async function normalizeOptions(
  tree: Tree,
  raw: AppGeneratorSchema,
): Promise<NormalizedAppOptions> {
  const type = await resolveType(raw);
  if (!raw.bootstrap && !tree.exists('megamono.json')) {
    throw new AppGeneratorError(
      'This workspace is not initialized. Run megamono init before adding applications.',
      3,
      'not-initialized',
    );
  }
  const workspace = projectScope(tree);
  const name = slug(raw.name ?? type, 'Application name');
  const scope =
    raw.scope === undefined
      ? slug(workspace, 'Workspace package name')
      : slug(raw.scope, 'Application scope');
  const directory =
    raw.directory?.replace(/^\.\//, '').replace(/\/$/, '') ?? `apps/${name}`;
  if (!isSafeWorkspaceRelativePath(directory) || directory === 'apps') {
    throw new AppGeneratorError(
      `Application directory must be a safe workspace-relative child path; received ${directory}.`,
      2,
      'options',
    );
  }
  if (
    raw.port !== undefined &&
    (!Number.isInteger(raw.port) || raw.port < 1024 || raw.port > 65535)
  ) {
    throw new AppGeneratorError(
      'Application port must be an integer from 1024 through 65535.',
      2,
      'options',
    );
  }
  const selectedPlatform = platform(type);
  const configuredPorts = !raw.bootstrap
    ? (readJson<{ ports?: Record<string, number> }>(tree, 'megamono.json')
        .ports ?? {})
    : {};
  const selectedPort =
    raw.port ?? automaticPort(type, name, scope, configuredPorts);
  if (
    selectedPort !== undefined &&
    Object.entries(configuredPorts).some(
      ([configuredName, port]) =>
        configuredName !== name && port === selectedPort,
    )
  ) {
    throw new AppGeneratorError(
      `Application port ${selectedPort} is already assigned in megamono.json.`,
      3,
      'port-conflict',
    );
  }
  const styling =
    type === 'web' || type === 'site'
      ? await resolveWebStyling(tree, raw)
      : undefined;
  if (
    raw.router !== undefined &&
    (!['pages', 'app'].includes(raw.router) || !['web', 'site'].includes(type))
  )
    throw new AppGeneratorError(
      'Router must be pages or app and applies only to web/site applications.',
      2,
      'options',
    );
  const router = styling ? (raw.router ?? 'pages') : undefined;
  if (
    raw.displayName !== undefined &&
    (!['extension', 'android'].includes(type) ||
      typeof raw.displayName !== 'string' ||
      !raw.displayName.trim())
  )
    throw new AppGeneratorError(
      'displayName must be nonempty and applies only to extensions or Android applications.',
      2,
      'options',
    );
  if (raw.applicationId !== undefined) {
    if (type !== 'android')
      throw new AppGeneratorError(
        'applicationId applies only to Android applications.',
        2,
        'options',
      );
    validateAndroidApplicationId(raw.applicationId);
  }
  if (
    type === 'android' &&
    raw.displayName &&
    [...raw.displayName].some((character) => character.charCodeAt(0) < 32)
  )
    throw new AppGeneratorError(
      'Android displayName must not contain control characters.',
      2,
      'options',
    );
  if (raw.contentScriptMatches !== undefined && type !== 'extension')
    throw new AppGeneratorError(
      'contentScriptMatches applies only to extensions.',
      2,
      'options',
    );
  if (
    raw.manifestVersion !== undefined &&
    (type !== 'extension' || ![2, 3].includes(raw.manifestVersion))
  )
    throw new AppGeneratorError(
      'manifestVersion is available only for extensions and must be 2 or 3.',
      2,
      'options',
    );
  if (
    type !== 'apple' &&
    [
      raw.applePlatforms,
      raw.appleTargetLayout,
      raw.appleDeviceFamily,
      raw.appleProjectName,
    ].some((value) => value !== undefined)
  )
    throw new AppGeneratorError(
      'Apple options apply only to apple applications.',
      2,
      'options',
    );
  if (
    raw.appleProjectName !== undefined &&
    !/^[A-Za-z0-9][A-Za-z0-9 _-]*$/.test(raw.appleProjectName.trim())
  )
    throw new AppGeneratorError(
      'Apple project name must contain letters, numbers, spaces, underscores or hyphens, without a path or .xcodeproj extension.',
      2,
      'options',
    );
  if (
    raw.applePlatforms !== undefined &&
    (!raw.applePlatforms.trim() ||
      raw.applePlatforms
        .split(',')
        .some(
          (platform) =>
            !['ios', 'ipados', 'macos', 'watchos', 'tvos', 'visionos'].includes(
              platform.trim(),
            ),
        ))
  )
    throw new AppGeneratorError(
      'Unknown Apple platform selection.',
      2,
      'options',
    );
  return {
    type,
    name,
    ...(raw.displayName ? { displayName: raw.displayName.trim() } : {}),
    ...(raw.applicationId ? { applicationId: raw.applicationId } : {}),
    directory,
    scope,
    projectName: `${scope}-${name}`,
    packageName: `@${scope}/${name}`,
    platform: selectedPlatform,
    tags: [
      appTypeTag(type),
      `platform:${selectedPlatform}`,
      `scope:${scope}`,
      'type:app',
      'visibility:internal',
    ],
    port: selectedPort,
    ...(styling ? { styling } : {}),
    ...(router ? { router } : {}),
    ...(raw.applePlatforms !== undefined
      ? { applePlatforms: raw.applePlatforms }
      : {}),
    ...(raw.appleProjectName !== undefined
      ? { appleProjectName: raw.appleProjectName.trim() }
      : {}),
    ...(raw.appleTargetLayout
      ? { appleTargetLayout: raw.appleTargetLayout }
      : {}),
    ...(raw.appleDeviceFamily
      ? { appleDeviceFamily: raw.appleDeviceFamily }
      : {}),
    ...(raw.manifestVersion ? { manifestVersion: raw.manifestVersion } : {}),
    ...(raw.contentScriptMatches
      ? { contentScriptMatches: raw.contentScriptMatches }
      : {}),
    packageManager: packageManager(tree),
    workspaceName: raw.workspaceName?.trim() || workspace,
    requestedApps: csv<AppType>(raw.requestedApps, APP_TYPE_SET),
    requestedServices: csv(raw.requestedServices),
    serviceRunner: raw.serviceRunner ?? 'none',
    dryRun: raw.dryRun === true || process.env.NX_DRY_RUN === 'true',
    bootstrap: raw.bootstrap === true,
  };
}

const STYLING_LABELS: Record<ResolvedWebStyling, string> = {
  chakra: 'Chakra UI (suggested)',
  emotion: 'Emotion',
  tailwind: 'Tailwind CSS',
  panda: 'Panda CSS',
  stylex: 'StyleX',
  'css-modules': 'CSS Modules',
  inline: 'Inline styles (dependency-free fallback)',
};

async function resolveWebStyling(
  tree: Tree,
  options: AppGeneratorSchema,
): Promise<ResolvedWebStyling> {
  if (options.styling && !isWebStyling(options.styling)) {
    throw new AppGeneratorError(
      `Unknown styling option ${options.styling}. Expected one of: ${WEB_STYLING_OPTIONS.join(', ')}.`,
      2,
      'options',
    );
  }
  let selected: WebStyling = options.styling ?? 'auto';
  if (selected === 'auto' && tree.exists('megamono.json')) {
    const config = readJson<{
      scaffolding?: { web?: { styling?: string } };
      conventions?: { apps?: { web?: { ui?: string } } };
    }>(tree, 'megamono.json');
    const configured = config.scaffolding?.web?.styling;
    if (configured && isWebStyling(configured)) selected = configured;
    else if (config.conventions?.apps?.web?.ui === 'chakra')
      selected = 'chakra';
  }
  if (selected === 'auto') selected = detectWebStyling(tree);
  if (selected !== 'auto') return selected;
  if (!canPrompt(options)) return 'css-modules';
  const answer = await prompt<{ styling: ResolvedWebStyling }>({
    type: 'select',
    name: 'styling',
    message: 'How should the generated billboard be styled?',
    initial: 0,
    choices: Object.entries(STYLING_LABELS).map(([name, message]) => ({
      name,
      message,
    })),
  });
  return answer.styling;
}

function projectMatches(
  project: ProjectConfiguration,
  options: NormalizedAppOptions,
): boolean {
  const tags = new Set(project.tags ?? []);
  // Apps from before `app:` tags, or retagged by hand, are still the same app.
  const added = appTypeTag(options.type);
  return (
    project.root === options.directory &&
    project.projectType === 'application' &&
    options.tags.every((tag) => tag === added || tags.has(tag))
  );
}

function assertProjectPreflight(
  tree: Tree,
  options: NormalizedAppOptions,
): 'create' | 'noop' {
  const projects = getProjects(tree);
  const named = projects.get(options.projectName);
  const rooted = [...projects.entries()].find(
    ([, project]) => project.root === options.directory,
  );
  if (named && projectMatches(named, options)) {
    if (
      options.router &&
      tree.exists(
        `${options.directory}/src/${options.router === 'app' ? 'pages' : 'app'}`,
      )
    )
      throw new AppGeneratorError(
        'Existing application uses a different router; router migration requires a separate reviewed change.',
        3,
        'conflict',
      );
    return 'noop';
  }
  if (named || rooted || tree.exists(options.directory)) {
    const occupied = named
      ? `project ${options.projectName}`
      : rooted
        ? `project ${rooted[0]}`
        : `path ${options.directory}`;
    throw new AppGeneratorError(
      `Cannot add ${options.type}: ${occupied} is already occupied by a different contract.`,
      3,
      'conflict',
    );
  }
  return 'create';
}

/** Next's lint rules only come as a flat config. */
function assertFlatEslintConfig(
  tree: Tree,
  options: NormalizedAppOptions,
): void {
  if (options.type !== 'web' && options.type !== 'site') return;
  const legacy = legacyEslintConfig(tree);
  if (!legacy) return;
  const convert = /\.(?:json|ya?ml)$/.test(legacy)
    ? `Convert it with Nx and commit that:

  ${packageManagerAdapter(options.packageManager).agentNx} generate @nx/eslint:convert-to-flat-config
  git add -A
  git commit -m "Move to a flat ESLint config"

Then run`
    : 'Nx can only convert JSON and YAML files, so replace it with an eslint.config.mjs yourself and commit that. Then run';
  throw new AppGeneratorError(
    `A ${options.type} app needs a flat ESLint config, and this repo has ${legacy}. Megamono wrote no app files. ${convert} the same command again.`,
    3,
    'plugin-incompatible',
  );
}

function renderPlan(options: NormalizedAppOptions): string {
  const lines = [
    '# Megamono application plan',
    '',
    `- Type: ${options.type}`,
    `- Project: ${options.projectName}`,
    `- Root: ${options.directory}`,
    `- Package: ${options.packageName}`,
    `- Tags: ${options.tags.join(', ')}`,
    ...(options.port ? [`- Port: ${options.port}`] : []),
    ...(options.styling ? [`- Styling: ${options.styling}`] : []),
    ...(options.router ? [`- Router: ${options.router}`] : []),
    '',
    '## Ordered operations',
    '',
    `1. Compose the maintained ${options.type} framework generator.`,
    '2. Apply Megamono package, tag, lint, test, and source conventions.',
    '3. Format the generated tree and run deferred dependency installation.',
  ];
  return `${lines.join('\n')}\n`;
}

type ComposedGenerator = (
  tree: Tree,
  options: Record<string, unknown>,
) => Promise<GeneratorCallback | void>;

function localRequire(packageName: string): Record<string, unknown> {
  try {
    return createRequire(posix.join(workspaceRoot, 'package.json'))(
      packageName,
    ) as Record<string, unknown>;
  } catch {
    throw new AppGeneratorError(
      `Required application plugin ${packageName} is not installed locally.`,
      3,
      'plugin-missing',
    );
  }
}

function generator(packageName: string, exportName: string): ComposedGenerator {
  const value = localRequire(packageName)[exportName];
  if (typeof value !== 'function') {
    throw new AppGeneratorError(
      `${packageName} does not expose the compatible ${exportName} generator.`,
      3,
      'plugin-incompatible',
    );
  }
  return value as ComposedGenerator;
}

function updatePackage(
  tree: Tree,
  path: string,
  options: NormalizedAppOptions,
  dependencies: Record<string, string> = {},
): void {
  const e2e = path.includes('-e2e/');
  const update = (value: Record<string, unknown>) => ({
    ...value,
    name: e2e ? `${options.packageName}-e2e` : options.packageName,
    ...(Object.keys(dependencies).length
      ? {
          dependencies: {
            ...((value.dependencies as Record<string, string> | undefined) ??
              {}),
            ...dependencies,
          },
        }
      : {}),
    nx: {
      ...((value.nx as Record<string, unknown> | undefined) ?? {}),
      ...(e2e ? { name: `${options.projectName}-e2e` } : {}),
      projectType: 'application',
      // An e2e project isn't an app, so it doesn't say which kind it is.
      tags: e2e
        ? options.tags.filter((tag) => !isAppTypeTag(tag))
        : options.tags,
    },
  });
  if (tree.exists(path)) updateJson(tree, path, update);
  else writeJson(tree, path, update({ private: true }));
}

function workspaceDependency(options: NormalizedAppOptions): string {
  return packageManagerAdapter(options.packageManager).workspaceDependency('*');
}

function themeConfigSource(): string {
  return `import type { SystemConfig } from '@chakra-ui/react';

export const megamonoThemeConfig = {
  globalCss: {
    html: { bg: '#000000', colorScheme: 'dark' },
    body: { bg: '#000000', color: '#ffffff', margin: '0' },
    '::selection': { bg: '#ffffff', color: '#000000' },
  },
  theme: {
    tokens: {
      fonts: {
        body: { value: '"Helvetica Neue", Helvetica, Arial, system-ui, sans-serif' },
        heading: { value: '"Helvetica Neue", Helvetica, Arial, system-ui, sans-serif' },
        mono: { value: '"SFMono-Regular", Consolas, "Liberation Mono", monospace' },
      },
      colors: {
        blue: { 500: { value: '#0066ff' } },
        yellow: { 500: { value: '#ffe600' } },
        red: { 500: { value: '#ff2a00' } },
      },
    },
    semanticTokens: {
      colors: {
        accent: { value: '#ffffff' },
        panel: { value: '#000000' },
      },
    },
  },
} satisfies SystemConfig;
`;
}

function themeSystemSource(): string {
  return `import { createSystem, defaultConfig } from '@chakra-ui/react';
import { megamonoThemeConfig } from './config';

// Compatibility export. Applications should create their system from the
// shared config using their own Chakra runtime.
export const megamonoSystem = createSystem(defaultConfig, megamonoThemeConfig);
`;
}

function billboardE2eSource(options: NormalizedAppOptions): string {
  return `import { expect, test } from '@playwright/test';

test('introduces the workspace and Commune development tools', async ({ page }) => {
  await page.goto('/');
  await expect(page.getByRole('heading', { level: 1, name: '${options.workspaceName} is ready to build.' })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'How to use Megamono' })).toBeVisible();
  await expect(page.locator('main section')).toHaveCount(4);
  await expect(page.getByRole('link', { name: 'Start with the documentation' })).toHaveAttribute('href', 'https://megamono.com/docs');
  await expect(page.getByText('This page belongs to your application. Make it your own.')).toBeVisible();
  await expect(page.locator('body')).toHaveCSS('margin', '0px');
  await expect(page.locator('body')).toHaveCSS('background-color', 'rgb(0, 0, 0)');
  await expect(page.locator('main')).toHaveCSS('background-color', 'rgb(0, 0, 0)');
  await expect(page.locator('main section').first()).toHaveCSS('border-top-style', 'solid');
  await expect(page.locator('main section').first()).toHaveCSS('border-top-width', '1px');
  const stripe = page.locator('main > [aria-hidden="true"]');
  await expect(stripe).toHaveCSS('position', 'fixed');
  for (const [index, color] of ['rgb(0, 102, 255)', 'rgb(255, 230, 0)', 'rgb(255, 42, 0)'].entries()) {
    await expect(stripe.locator('span').nth(index)).toHaveCSS('background-color', color);
  }
  await expect(page.getByText('${APP_LABELS[options.type]}', { exact: true })).toBeVisible();
  for (const [name, href] of [
    ['Explore Megamono', 'https://megamono.com'],
    ['Explore Playstack', 'https://playstack.dev'],
    ['Explore Springbar', 'https://springbar.app'],
    ['Visit Commune Software', 'https://www.commune.software'],
  ] as const) await expect(page.getByRole('link', { name })).toHaveAttribute('href', href);
});

test('keeps the onboarding layout within a narrow mobile viewport', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 900 });
  await page.goto('/');
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
});
`;
}

/** For the e2e files that start or wait for the app: the port in megamono.json. */
function configuredPortSource({ name }: NormalizedAppOptions): string {
  return `// Resolve the port as the development server does: PORT, then megamono.json.
function configuredPort(): number | undefined {
  try {
    const value = readJsonFile(\`\${workspaceRoot}/megamono.json\`).ports?.['${name}'];
    return Number.isInteger(value) ? value : undefined;
  } catch {
    // A new workspace has no megamono.json yet, and an older one can remove it.
    return undefined;
  }
}
`;
}

/**
 * The base tsconfig has no browser types, and with TypeScript 6 it can leave out
 * every `@types` package. So each e2e project names the ones that it uses.
 */
function configureE2eTypes(
  tree: Tree,
  e2eRoot: string,
  compilerOptions: { types: string[] },
  browser = false,
): void {
  const path = `${e2eRoot}/tsconfig.json`;
  if (!tree.exists(path)) return;
  const lib = browser ? browserLib(tree, path) : undefined;
  updateJson(tree, path, (value) => ({
    ...value,
    compilerOptions: {
      ...value.compilerOptions,
      ...compilerOptions,
      ...(lib ? { lib } : {}),
    },
  }));
}

function configureE2ePackage(tree: Tree, options: NormalizedAppOptions): void {
  const e2eRoot = `${options.directory}-e2e`;
  const packagePath = `${e2eRoot}/package.json`;
  const e2eProject = [...getProjects(tree)].find(
    ([, project]) => project.root === e2eRoot,
  );
  if (!e2eProject && tree.children(e2eRoot).length === 0) return;
  updatePackage(tree, packagePath, options);

  if (options.type === 'api') {
    if (e2eProject) {
      const [name, project] = e2eProject;
      const target = project.targets?.e2e ?? {};
      updateProjectConfiguration(tree, name, {
        ...project,
        targets: {
          ...project.targets,
          e2e: {
            ...target,
            options: {
              ...target.options,
              jestConfig: `${e2eRoot}/jest.config.cjs`,
            },
          },
        },
      });
    }
    updateJson(tree, packagePath, (value: Record<string, unknown>) => {
      const nx = (value.nx as Record<string, unknown> | undefined) ?? {};
      const targets = (nx.targets as Record<string, unknown> | undefined) ?? {};
      const e2e = (targets.e2e as Record<string, unknown> | undefined) ?? {};
      return {
        ...value,
        nx: {
          ...nx,
          targets: {
            ...targets,
            e2e: {
              ...e2e,
              options: {
                ...((e2e.options as Record<string, unknown> | undefined) ?? {}),
                jestConfig: `${e2eRoot}/jest.config.cjs`,
              },
            },
          },
        },
      };
    });
    tree.write(
      'jest.preset.js',
      "const nxPreset = require('@nx/jest/preset').default;\n\nmodule.exports = { ...nxPreset };\n",
    );
    const presetRoot = posix.relative(e2eRoot, '.') || '.';
    tree.write(
      `${e2eRoot}/jest.config.cjs`,
      `const { readFileSync } = require('node:fs');

const swcJestConfig = JSON.parse(
  readFileSync(\`${'${__dirname}'}/.spec.swcrc\`, 'utf8'),
);
swcJestConfig.swcrc = false;

module.exports = {
  displayName: '${options.projectName}-e2e',
  preset: '${presetRoot}/jest.preset.js',
  globalSetup: '<rootDir>/src/support/global-setup.ts',
  globalTeardown: '<rootDir>/src/support/global-teardown.ts',
  setupFiles: ['<rootDir>/src/support/test-setup.ts'],
  testEnvironment: 'node',
  transform: { '^.+\\\\.[tj]s$': ['@swc/jest', swcJestConfig] },
  moduleFileExtensions: ['ts', 'js', 'html'],
  coverageDirectory: 'test-output/jest/coverage',
};
`,
    );
    tree.delete(`${e2eRoot}/jest.config.cts`);
    if (tree.exists(`${e2eRoot}/tsconfig.json`)) {
      updateJson(
        tree,
        `${e2eRoot}/tsconfig.json`,
        (value: Record<string, unknown>) => ({
          ...value,
          include: ((value.include as string[] | undefined) ?? []).filter(
            (entry) => !entry.startsWith('jest.config.'),
          ),
        }),
      );
    }
    configureE2eTypes(tree, e2eRoot, { types: ['jest', 'node'] });
    const teardown = `${e2eRoot}/src/support/global-teardown.ts`;
    // Nx's template stops any server on the port, even one that somebody else
    // started. Nx 23 stops the one that it started for the tests. Older versions
    // don't always wait until it has stopped.
    if (nxWorkspaceCapabilities(tree).major >= 23 && tree.exists(teardown))
      tree.write(
        teardown,
        (tree.read(teardown, 'utf8') ?? '')
          .replace(/^import \{ killPort \} from '@nx\/node\/utils';\n/m, '')
          .replace(
            /^( *)const port = .*;\n *await killPort\(port\);\n/m,
            "$1// Nx stops the API if it started it. Any other server on its port isn't ours.\n",
          ),
      );
    if (options.port) {
      const replacements = [
        [
          `${e2eRoot}/src/support/test-setup.ts`,
          "process.env.PORT ?? '3000'",
          `process.env.PORT ?? '${options.port}'`,
        ],
        [
          `${e2eRoot}/src/support/global-setup.ts`,
          ': 3000',
          `: ${options.port}`,
        ],
        [
          `${e2eRoot}/src/support/global-teardown.ts`,
          ': 3000',
          `: ${options.port}`,
        ],
      ] as const;
      for (const [path, current, replacement] of replacements) {
        if (tree.exists(path)) {
          tree.write(
            path,
            (tree.read(path, 'utf8') ?? '').replace(current, replacement),
          );
        }
      }
      const setup = `${e2eRoot}/src/support/global-setup.ts`;
      if (tree.exists(setup))
        // Teardown and the test workers inherit the PORT this sets.
        tree.write(
          setup,
          `import { readJsonFile, workspaceRoot } from '@nx/devkit';\n${(
            tree.read(setup, 'utf8') ?? ''
          ).replace(
            /module\.exports = async function\s*\(\) \{\n/,
            (start) =>
              `${configuredPortSource(options)}\n${start}  process.env.PORT ||= String(configuredPort() ?? ${options.port});\n\n`,
          )}`,
        );
    }
    return;
  }

  // The specs run code in the page, and the config runs in Node.
  configureE2eTypes(tree, e2eRoot, { types: ['node'] }, true);
  const nx = packageManagerAdapter(options.packageManager).nx;
  const port = options.port ?? 4200;
  tree.write(
    `${e2eRoot}/playwright.config.mts`,
    `import { defineConfig, devices } from '@playwright/test';
import { readJsonFile, workspaceRoot } from '@nx/devkit';
import { nxE2EPreset } from '@nx/playwright/preset';

${configuredPortSource(options)}const port = process.env['PORT'] || String(configuredPort() ?? ${port});
const baseURL = process.env['BASE_URL'] || \`http://localhost:\${port}\`;

export default defineConfig({
  ...nxE2EPreset(import.meta.dirname, { testDir: './src' }),
  use: { baseURL, trace: 'on-first-retry' },
  webServer: {
    command: \`${nx} run ${options.projectName}:serve --port=\${port}\`,
    url: baseURL,
    reuseExistingServer: false,
    cwd: workspaceRoot,
    // Nx starts the server in a process group of its own, so let Nx stop it.
    // Otherwise Playwright kills only Nx, and the server keeps running.
    gracefulShutdown: { signal: 'SIGTERM', timeout: 15_000 },
  },
  projects: [
    { name: 'chromium', use: { ...devices['Desktop Chrome'] } },
    { name: 'firefox', use: { ...devices['Desktop Firefox'] } },
    { name: 'webkit', use: { ...devices['Desktop Safari'] } },
  ],
});
`,
  );
}

/** The shared Chakra theme, which the first app that needs it adds. */
const themeLibrary = ({ scope }: NormalizedAppOptions) => ({
  name: `${scope}-theme`,
  root: 'packages/theme',
  tags: ['platform:web', `scope:${scope}`, 'type:ui'],
});

/** The library that a new API's first route lives in. */
function apiFeature({ name, scope }: NormalizedAppOptions) {
  const featureName = name === 'api' ? 'nest-home' : `nest-${name}-home`;
  return {
    name: `${scope}-${featureName}`,
    root: `packages/${featureName}`,
    tags: ['platform:node', `scope:${scope}`, 'type:feature'],
  };
}

async function ensureTheme(
  tree: Tree,
  options: NormalizedAppOptions,
): Promise<GeneratorCallback | void> {
  const {
    name: themeProject,
    root: themeRoot,
    tags: themeTags,
  } = themeLibrary(options);
  const existing = getProjects(tree).get(themeProject);
  if (existing) return;
  if (tree.exists(themeRoot)) {
    throw new AppGeneratorError(
      `Cannot add ${options.type}: path ${themeRoot} is occupied.`,
      3,
      'conflict',
    );
  }
  const pluginsBefore = readJson(tree, 'nx.json').plugins ?? [];
  const infer = canInferGeneratedLibrary(tree);
  const callback = await generator('@nx/js', 'libraryGenerator')(tree, {
    name: themeProject,
    directory: themeRoot,
    importPath: `@${options.scope}/theme`,
    bundler: 'none',
    linter: 'eslint',
    unitTestRunner: 'none',
    strict: true,
    minimal: true,
    tags: themeTags.join(','),
    skipFormat: true,
    addPlugin: infer,
  });
  if (infer) scopeGeneratedLibraryInference(tree, themeRoot, pluginsBefore);
  const root = readJson<{
    dependencies?: Record<string, string>;
    devDependencies?: Record<string, string>;
    peerDependencies?: Record<string, string>;
  }>(tree, 'package.json');
  const singletonDependencies = {
    react:
      root.dependencies?.react ??
      root.devDependencies?.react ??
      root.peerDependencies?.react ??
      packageVersion('react'),
    '@chakra-ui/react': packageVersion('@chakra-ui/react'),
    '@emotion/react': packageVersion('@emotion/react'),
  };
  const updateTheme = (value: Record<string, unknown>) => ({
    ...value,
    name: `@${options.scope}/theme`,
    private: true,
    // This private, unbuilt workspace library is consumed directly by Next.
    // Publish a source entry rather than relying solely on TS path aliases.
    exports: {
      '.': { types: './src/index.ts', default: './src/index.ts' },
      './config': {
        types: './src/lib/config.ts',
        default: './src/lib/config.ts',
      },
    },
    peerDependencies: {
      ...((value.peerDependencies as Record<string, string> | undefined) ?? {}),
      ...singletonDependencies,
    },
    devDependencies: {
      ...((value.devDependencies as Record<string, string> | undefined) ?? {}),
      ...singletonDependencies,
    },
  });
  if (tree.exists(`${themeRoot}/package.json`))
    updateJson(tree, `${themeRoot}/package.json`, updateTheme);
  else writeJson(tree, `${themeRoot}/package.json`, updateTheme({}));
  tree.write(
    `${themeRoot}/src/index.ts`,
    "export { megamonoSystem } from './lib/system';\n",
  );
  tree.write(`${themeRoot}/src/lib/system.ts`, themeSystemSource());
  tree.write(`${themeRoot}/src/lib/config.ts`, themeConfigSource());
  tree.write(
    `${themeRoot}/README.md`,
    `# Shared theme\n\nEdit \`src/lib/config.ts\` for shared tokens and global styles. The \`./config\` export contains data and type-only imports. Each application creates its Chakra system with its own installed runtime, so workspace peer contexts cannot bind the provider to the theme library's separate Chakra or Emotion instance.\n\nReact, Chakra and Emotion remain peer dependencies, with development dependencies for authoring and type checking. The root \`megamonoSystem\` export is retained for older consumers; new apps use \`megamonoThemeConfig\` from \`@${options.scope}/theme/config\` and call \`createSystem(defaultConfig, megamonoThemeConfig)\` in the app.\n`,
  );
  updateJson(tree, `${themeRoot}/tsconfig.lib.json`, (value) => ({
    ...value,
    compilerOptions: {
      ...value.compilerOptions,
      module: 'ESNext',
      moduleResolution: 'Bundler',
      rootDir: 'src',
      lib: ['ES2022', 'DOM', 'DOM.Iterable'],
      // Chakra 3.37 ships a cornerShape declaration absent from its CSS type
      // dependency. Check our source while skipping third-party declarations.
      skipLibCheck: true,
    },
    exclude: [
      ...new Set([
        ...(value.exclude ?? []),
        'src/**/*.spec.*',
        'src/**/*.test.*',
      ]),
    ],
  }));
  return callback;
}

async function createWebApp(
  tree: Tree,
  options: NormalizedAppOptions,
): Promise<readonly (GeneratorCallback | void)[]> {
  const styling = options.styling ?? 'css-modules';
  const appRouter = options.router === 'app';
  const routeRoot = `${options.directory}/src/${appRouter ? 'app' : 'pages'}`;
  const callbacks: (GeneratorCallback | void)[] = [];
  const nextInference = prepareNextInference(tree, options.directory);
  const manifest = readJson<{
    dependencies?: Record<string, string>;
    devDependencies?: Record<string, string>;
    peerDependencies?: Record<string, string>;
  }>(tree, 'package.json');
  const declaredVersion = (name: string) =>
    manifest.dependencies?.[name] ??
    manifest.devDependencies?.[name] ??
    manifest.peerDependencies?.[name];
  const frameworkDependencies = Object.fromEntries(
    ['next', 'react', 'react-dom'].map((name) => [
      name,
      declaredVersion(name) ?? packageVersion(name),
    ]),
  );
  // Nx's defaults can lag security releases. Seed qualified versions only for
  // missing packages; existing workspace declarations remain authoritative.
  callbacks.push(
    addDependenciesToPackageJson(
      tree,
      Object.fromEntries(
        Object.entries(frameworkDependencies).filter(
          ([name]) => !declaredVersion(name),
        ),
      ),
      declaredVersion('eslint-config-next')
        ? {}
        : { 'eslint-config-next': packageVersion('eslint-config-next') },
    ),
  );
  if (styling === 'chakra') callbacks.push(await ensureTheme(tree, options));
  const pluginsBefore = readJson(tree, 'nx.json').plugins ?? [];
  callbacks.push(
    await generator('@nx/next', 'applicationGenerator')(tree, {
      name: options.projectName,
      directory: options.directory,
      appDir: appRouter,
      src: true,
      style: 'css',
      linter: 'eslint',
      unitTestRunner: 'none',
      e2eTestRunner: 'playwright',
      tags: options.tags.join(','),
      skipFormat: true,
      addPlugin: nextInference,
    }),
  );
  if (nextInference)
    configureNextRuntime(
      tree,
      options.projectName,
      options.directory,
      options.port ?? 3000,
      styling === 'chakra',
      options.name,
    );
  if (nextInference)
    scopeGeneratedLibraryInference(tree, options.directory, pluginsBefore);
  // Next rewrites its declaration and creates app-local output during development.
  const eslintPath = projectEslintConfig(tree, options.directory);
  const eslintConfig = prependEslintFlatConfig(
    tree.read(eslintPath, 'utf8') ?? '',
    "  { ignores: ['**/next-env.d.ts', '**/.next/**'] },",
  );
  // Only the generated launcher runs in Node. React lint wiring below supplies
  // the shared plugin import, including workspaces that have not adopted lint.
  const toolingConfig =
    nextInference && eslintConfig !== undefined
      ? appendEslintFlatConfig(
          eslintConfig,
          `  {
    files: ['scripts/next-server.cjs'],
    plugins: { megamono: megamonoReactPlugin },
    rules: {
      'megamono/platform-boundary': ['error', { nodeFiles: ['scripts/next-server.cjs'] }],
    },
  },`,
        )
      : eslintConfig;
  if (toolingConfig === undefined) {
    throw new AppGeneratorError(
      'Cannot exclude generated Next output from the application flat ESLint config.',
      3,
      'plugin-incompatible',
    );
  }
  tree.write(eslintPath, toolingConfig);
  const dependencies: Record<string, string> =
    styling === 'chakra'
      ? {
          '@chakra-ui/react': packageVersion('@chakra-ui/react'),
          '@emotion/react': packageVersion('@emotion/react'),
          [`@${options.scope}/theme`]: workspaceDependency(options),
        }
      : styling === 'emotion'
        ? { '@emotion/react': packageVersion('@emotion/react') }
        : styling === 'stylex'
          ? {
              '@stylexjs/stylex': packageVersion('@stylexjs/stylex'),
              '@stylexjs/babel-plugin': packageVersion(
                '@stylexjs/babel-plugin',
              ),
              '@stylexjs/postcss-plugin': packageVersion(
                '@stylexjs/postcss-plugin',
              ),
            }
          : styling === 'tailwind'
            ? {
                tailwindcss: packageVersion('tailwindcss'),
                '@tailwindcss/postcss': packageVersion('@tailwindcss/postcss'),
              }
            : styling === 'panda'
              ? { '@pandacss/dev': packageVersion('@pandacss/dev') }
              : {};
  updatePackage(tree, `${options.directory}/package.json`, options, {
    ...frameworkDependencies,
    ...dependencies,
  });
  const consumerTheme =
    styling === 'chakra' &&
    tree.exists('packages/theme/src/lib/config.ts') &&
    tree.exists('packages/theme/package.json') &&
    readJson<{ exports?: Record<string, { default?: string }> }>(
      tree,
      'packages/theme/package.json',
    ).exports?.['./config']?.default === './src/lib/config.ts';
  const chakraImports =
    styling !== 'chakra'
      ? ''
      : consumerTheme
        ? `import { ChakraProvider, createSystem, defaultConfig } from '@chakra-ui/react';\nimport { megamonoThemeConfig } from '@${options.scope}/theme/config';\n`
        : `import { ChakraProvider } from '@chakra-ui/react';\nimport { megamonoSystem } from '@${options.scope}/theme';\n`;
  const chakraInitialization = consumerTheme
    ? '\nconst megamonoSystem = createSystem(defaultConfig, megamonoThemeConfig);\n'
    : '';
  const e2eRoot = `${options.directory}-e2e`;
  if (tree.exists(`${e2eRoot}/package.json`))
    updatePackage(tree, `${e2eRoot}/package.json`, options);
  tree.delete(`${routeRoot}/index.module.css`);
  if (appRouter) {
    tree.delete(`${routeRoot}/page.module.css`);
    tree.delete(`${routeRoot}/global.css`);
    tree.write(
      `${routeRoot}/providers.tsx`,
      `'use client';\n\nimport type { ReactNode } from 'react';\n${chakraImports}${chakraInitialization}\nexport function Providers({ children }: { children: ReactNode }) {\n  return ${styling === 'chakra' ? '<ChakraProvider value={megamonoSystem}>{children}</ChakraProvider>' : '<>{children}</>'};\n}\n`,
    );
    tree.write(
      `${routeRoot}/layout.tsx`,
      `import type { Metadata } from 'next';\nimport type { ReactNode } from 'react';\nimport { Providers } from './providers';\n${styling !== 'chakra' ? "import './styles.css';\n" : ''}\nexport const metadata: Metadata = { title: ${JSON.stringify(`${options.workspaceName} · Built with Megamono`)} };\n\nexport default function RootLayout({ children }: { children: ReactNode }) {\n  return <html lang="en"><body><Providers>{children}</Providers></body></html>;\n}\n`,
    );
    tree.write(
      `${routeRoot}/page.tsx`,
      "import Billboard from './billboard';\n\nexport default function Page() { return <Billboard />; }\n",
    );
  } else if (styling === 'chakra') {
    tree.delete(`${options.directory}/src/pages/styles.css`);
    tree.write(
      `${options.directory}/src/pages/_app.tsx`,
      `${chakraImports}import type { AppProps } from 'next/app';\n${chakraInitialization}\nexport default function App({ Component, pageProps }: AppProps) {\n  return <ChakraProvider value={megamonoSystem}><Component {...pageProps} /></ChakraProvider>;\n}\n`,
    );
  } else {
    tree.write(
      `${options.directory}/src/pages/_app.tsx`,
      `import './styles.css';\nimport type { AppProps } from 'next/app';\n\nexport default function App({ Component, pageProps }: AppProps) {\n  return <Component {...pageProps} />;\n}\n`,
    );
  }
  if (styling !== 'chakra') {
    tree.write(
      `${routeRoot}/styles.css`,
      styling === 'tailwind'
        ? `@import "tailwindcss";\n${billboardGlobalCss()}`
        : styling === 'panda'
          ? `@layer reset, base, tokens, recipes, utilities;\n${billboardGlobalCss()}`
          : styling === 'stylex'
            ? `@stylex;\n${billboardGlobalCss()}`
            : billboardGlobalCss(),
    );
  }
  if (styling === 'css-modules') {
    tree.write(`${routeRoot}/index.module.css`, billboardCss());
  }
  if (styling === 'tailwind') {
    tree.write(
      `${options.directory}/postcss.config.cjs`,
      `module.exports = { plugins: { '@tailwindcss/postcss': {} } };\n`,
    );
  }
  if (styling === 'panda') {
    const eslintPath = projectEslintConfig(tree, options.directory);
    const eslintSource = tree.read(eslintPath, 'utf8') ?? '';
    const eslintConfig = prependEslintFlatConfig(
      eslintSource,
      "  { ignores: ['**/styled-system/**'] },",
    );
    if (eslintConfig === undefined) {
      throw new AppGeneratorError(
        'Cannot exclude generated Panda output from the application flat ESLint config.',
        3,
        'plugin-incompatible',
      );
    }
    tree.write(eslintPath, eslintConfig);
    tree.write(
      `${options.directory}/panda.config.ts`,
      `import { defineConfig } from '@pandacss/dev';\n\nexport default defineConfig({\n  preflight: true,\n  include: ['./src/**/*.{ts,tsx}'],\n  exclude: [],\n  outdir: 'styled-system',\n});\n`,
    );
    tree.write(
      `${options.directory}/postcss.config.cjs`,
      `module.exports = { plugins: { '@pandacss/dev/postcss': {} } };\n`,
    );
    const invocation = packageManagerExec(options.packageManager, 'panda', [
      'codegen',
      '--config',
      'panda.config.ts',
    ]);
    callbacks.push(async () => {
      const { execFile } = await import('node:child_process');
      await new Promise<void>((resolve, reject) => {
        execFile(
          invocation.command,
          [...invocation.args],
          { cwd: join(workspaceRoot, options.directory) },
          (error) => (error ? reject(error) : resolve()),
        );
      });
    });
  }
  if (styling === 'stylex') {
    tree.write(
      `${options.directory}/babel.config.js`,
      `module.exports = {\n  presets: ['next/babel'],\n  plugins: [['@stylexjs/babel-plugin', {\n    runtimeInjection: false,\n    dev: process.env.NODE_ENV !== 'production',\n    unstable_moduleResolution: { type: 'commonJS', rootDir: __dirname },\n  }]],\n};\n`,
    );
    tree.write(
      `${options.directory}/postcss.config.cjs`,
      `module.exports = { plugins: { '@stylexjs/postcss-plugin': { include: ['${options.directory}/src/**/*.{js,jsx,ts,tsx}'] } } };\n`,
    );
  }
  tree.write(
    `${routeRoot}/${appRouter ? 'billboard' : 'index'}.tsx`,
    webRouterSource(
      styledBillboardSource(
        {
          workspaceName: options.workspaceName,
          surfaces: (options.requestedApps.length
            ? options.requestedApps
            : [options.type]
          ).map((type) => APP_LABELS[type]),
          services: options.requestedServices.map((service) =>
            service === 'postgres' ? 'PostgreSQL' : service,
          ),
          commands: [
            `${packageManagerAdapter(options.packageManager).nx} show projects`,
            `${packageManagerAdapter(options.packageManager).nx} graph`,
            `${packageManagerAdapter(options.packageManager).nx} run megamono:check`,
          ],
        },
        styling,
      ),
      appRouter,
    ),
  );
  tree.write(`${e2eRoot}/src/example.spec.ts`, billboardE2eSource(options));
  configureE2ePackage(tree, options);
  callbacks.push(
    wireGeneratedReactLint(
      tree,
      options.directory,
      packageVersion('eslint-plugin-react-hooks'),
    ),
  );
  return callbacks;
}

/** Adapt only our own billboard template; App Router metadata lives in the server layout. */
function webRouterSource(source: string, appRouter: boolean): string {
  return appRouter
    ? `'use client';\n${source.replace("import Head from 'next/head';", '').replace(/<Head>[\s\S]*?<\/Head>/g, '')}`
    : source;
}

async function createApiApp(
  tree: Tree,
  options: NormalizedAppOptions,
): Promise<readonly (GeneratorCallback | void)[]> {
  const nest = localRequire('@nx/nest');
  const appGenerator = nest.applicationGenerator;
  const libraryGenerator = nest.libraryGenerator;
  if (
    typeof appGenerator !== 'function' ||
    typeof libraryGenerator !== 'function'
  ) {
    throw new AppGeneratorError(
      '@nx/nest does not expose compatible application and library generators.',
      3,
      'plugin-incompatible',
    );
  }
  const callbacks: (GeneratorCallback | void)[] = [];
  callbacks.push(
    await (appGenerator as ComposedGenerator)(tree, {
      name: options.projectName,
      directory: options.directory,
      linter: 'eslint',
      unitTestRunner: 'none',
      e2eTestRunner: 'jest',
      tags: options.tags.join(','),
      skipFormat: true,
    }),
  );
  const {
    name: featureProject,
    root: featureRoot,
    tags: featureTags,
  } = apiFeature(options);
  const featureName = posix.basename(featureRoot);
  callbacks.push(
    await (libraryGenerator as ComposedGenerator)(tree, {
      name: featureProject,
      directory: featureRoot,
      importPath: `@${options.scope}/${featureName}`,
      tags: featureTags.join(','),
      linter: 'eslint',
      unitTestRunner: 'jest',
      skipFormat: true,
    }),
  );
  updatePackage(tree, `${options.directory}/package.json`, options, {
    [`@${options.scope}/${featureName}`]: workspaceDependency(options),
  });
  const updateFeature = (value: Record<string, unknown>) => ({
    ...value,
    name: `@${options.scope}/${featureName}`,
    private: true,
    nx: {
      ...((value.nx as Record<string, unknown> | undefined) ?? {}),
      projectType: 'library',
      tags: featureTags,
    },
  });
  if (tree.exists(`${featureRoot}/package.json`))
    updateJson(tree, `${featureRoot}/package.json`, updateFeature);
  else writeJson(tree, `${featureRoot}/package.json`, updateFeature({}));
  const featureClass = featureName
    .split('-')
    .map((part) => `${part[0]?.toUpperCase()}${part.slice(1)}`)
    .join('');
  const sourceRoot = `${featureRoot}/src/lib`;
  tree.write(
    `${sourceRoot}/${featureName}.service.ts`,
    `import { Injectable } from '@nestjs/common';\n\n@Injectable()\nexport class ${featureClass}Service {\n  getData() { return { message: 'Hello API' }; }\n}\n`,
  );
  tree.write(
    `${sourceRoot}/${featureName}.controller.ts`,
    `import { Controller, Get } from '@nestjs/common';\nimport { ${featureClass}Service } from './${featureName}.service';\n\n@Controller()\nexport class ${featureClass}Controller {\n  constructor(private readonly service: ${featureClass}Service) {}\n  @Get() getData() { return this.service.getData(); }\n}\n`,
  );
  tree.write(
    `${sourceRoot}/${featureName}.module.ts`,
    `import { Module } from '@nestjs/common';\nimport { ${featureClass}Controller } from './${featureName}.controller';\nimport { ${featureClass}Service } from './${featureName}.service';\n\n@Module({ controllers: [${featureClass}Controller], providers: [${featureClass}Service] })\nexport class ${featureClass}Module {}\n`,
  );
  tree.write(
    `${featureRoot}/src/index.ts`,
    `export * from './lib/${featureName}.module';\nexport * from './lib/${featureName}.controller';\nexport * from './lib/${featureName}.service';\n`,
  );
  const appRoot = `${options.directory}/src/app`;
  tree.write(
    `${appRoot}/app.module.ts`,
    `import { ${featureClass}Module } from '@${options.scope}/${featureName}';\nimport { Module } from '@nestjs/common';\n\n@Module({ imports: [${featureClass}Module] })\nexport class AppModule {}\n`,
  );
  for (const path of [
    'app.controller.spec.ts',
    'app.controller.ts',
    'app.service.spec.ts',
    'app.service.ts',
  ])
    tree.delete(`${appRoot}/${path}`);
  const mainPath = `${options.directory}/src/main.ts`;
  if (options.port && tree.exists(mainPath)) {
    tree.write(
      mainPath,
      (tree.read(mainPath, 'utf8') ?? '').replace(
        'process.env.PORT || 3000',
        `process.env.PORT || ${options.port}`,
      ),
    );
  }
  configureApiDevPort(tree, options.projectName, options.name);
  configureE2ePackage(tree, options);
  // The e2e setup imports it, and only Playwright's generator declares it.
  const nx = installedNx(tree);
  const manifest = readJson<DependencyManifest>(tree, 'package.json');
  if (nx && !dependencyDeclarations(manifest, '@nx/devkit').length)
    callbacks.push(
      addDependenciesToPackageJson(tree, {}, { '@nx/devkit': nx }),
    );
  return callbacks;
}

const dependencySections = [
  'dependencies',
  'devDependencies',
  'optionalDependencies',
  'peerDependencies',
] as const;
const mobileTestPackages = [
  '@react-native/jest-preset',
  '@testing-library/react-native',
  'jest-expo',
  'react-test-renderer',
] as const;
const mobileDevPackages = [
  ...mobileTestPackages,
  '@types/react',
  'babel-preset-expo',
  '@expo/cli',
  '@babel/runtime',
] as const;
const mobileSdkPackages = [
  ...mobileDevPackages,
  'react',
  'react-dom',
  'react-native',
  '@expo/cli',
  '@expo/vector-icons',
  '@expo/metro',
  '@expo/metro-config',
  '@expo/metro-runtime',
  'expo-splash-screen',
  'expo-status-bar',
  'expo-system-ui',
  'react-native-web',
  'react-native-svg',
  'react-native-svg-transformer',
  'metro-config',
  'metro-resolver',
] as const;
const unusedMobilePackages = [
  '@expo/vector-icons',
  '@expo/metro-config',
  'metro-config',
  'metro-resolver',
] as const;
type DependencyManifest = Partial<
  Record<(typeof dependencySections)[number], Record<string, string>>
>;

function dependencyDeclarations(manifest: DependencyManifest, name: string) {
  return dependencySections.flatMap((section) => {
    const version = manifest[section]?.[name];
    return version ? [{ section, version }] : [];
  });
}

function restoreDependencyDeclarations(
  tree: Tree,
  original: DependencyManifest,
): void {
  const names = new Set(
    dependencySections.flatMap((section) =>
      Object.keys(original[section] ?? {}),
    ),
  );
  updateJson(tree, 'package.json', (manifest: DependencyManifest) => {
    for (const section of dependencySections) {
      if (!manifest[section] && !original[section]) continue;
      const dependencies = { ...manifest[section] };
      for (const name of names) {
        const existing = original[section]?.[name];
        if (existing !== undefined) dependencies[name] = existing;
        else delete dependencies[name];
      }
      manifest[section] = dependencies;
    }
    return manifest;
  });
}

interface MobileSdkLane {
  readonly version: string;
  readonly core: Record<
    'expo' | 'react' | 'react-dom' | 'react-native',
    string
  >;
  readonly requirements: Readonly<Record<string, string>>;
}

function mobileSdkLane(
  tree: Tree,
  original: DependencyManifest,
): MobileSdkLane {
  const existingExpo = dependencyDeclarations(original, 'expo');
  if (
    existingExpo.length > 1 ||
    (existingExpo[0] && !boundedRuntimeRange(existingExpo[0].version))
  )
    throw new AppGeneratorError(
      'Expo must have one explicit semver declaration bounded to a single SDK major before adding a mobile app. Retain the selected SDK and resolve duplicate declarations, unbounded ranges, or local/tag protocols first.',
      3,
      'compatibility',
    );
  const existingNative = dependencyDeclarations(original, 'react-native');
  if (
    existingNative.length > 1 ||
    (existingNative[0] && !boundedRuntimeRange(existingNative[0].version))
  )
    throw new AppGeneratorError(
      'React Native must have one explicit semver declaration bounded to one native runtime lane before adding a mobile app; choose a compatible native SDK before generation.',
      3,
      'compatibility',
    );
  const owners = existingExpo.length
    ? [{ root: '.', version: existingExpo[0].version }]
    : [];
  for (const [name, project] of [...getProjects(tree)].sort(([left], [right]) =>
    left.localeCompare(right),
  )) {
    if (project.root === '.' || !project.root) continue;
    if (!isSafeWorkspaceRelativePath(project.root))
      throw new AppGeneratorError(
        `Project ${name} has an unsupported SDK ownership root. Review the project configuration before generation.`,
        3,
        'compatibility',
      );
    const path = posix.join(project.root, 'package.json');
    if (!tree.exists(path)) continue;
    const declarations = dependencyDeclarations(
      readJson<DependencyManifest>(tree, path),
      'expo',
    );
    if (
      declarations.length > 1 ||
      declarations.some(({ version }) => !boundedRuntimeRange(version))
    )
      throw new AppGeneratorError(
        `${name} must declare one bounded Expo SDK policy before adding another mobile app.`,
        3,
        'compatibility',
      );
    if (declarations[0])
      owners.push({ root: project.root, version: declarations[0].version });
  }
  if (new Set(owners.map((owner) => minVersion(owner.version)?.major)).size > 1)
    throw new AppGeneratorError(
      'Existing workspace applications select different Expo SDK majors. Review and choose a coherent SDK policy before adding another app; Megamono will not align or upgrade existing applications.',
      3,
      'compatibility',
    );
  const declared = existingExpo[0]?.version ?? owners[0]?.version;
  let sdk: ExpoSdkSelection;
  try {
    sdk = selectExpoSdk(
      tree,
      compatibility.expoSdks,
      declared,
      mobileSdkPackages,
      owners.map((owner) => owner.root),
    );
  } catch (error) {
    throw new AppGeneratorError(
      error instanceof Error
        ? error.message
        : 'Expo SDK metadata could not be read.',
      3,
      'compatibility',
      { cause: error },
    );
  }
  if (
    existingNative[0] &&
    !intersects(existingNative[0].version, sdk.requirements['react-native'])
  )
    throw new AppGeneratorError(
      'The selected Expo SDK requires React Native ' +
        sdk.requirements['react-native'] +
        ', but this workspace owns ' +
        existingNative[0].version +
        '. Resolve native compatibility before adding an app.',
      3,
      'compatibility',
    );
  return {
    version: sdk.version,
    core: {
      expo: sdk.declaration,
      react: sdk.requirements.react,
      'react-dom': sdk.requirements['react-dom'],
      'react-native': sdk.requirements['react-native'],
    },
    requirements: sdk.requirements,
  };
}

function boundedRuntimeRange(range: string): boolean {
  if (!validRange(range)) return false;
  const minimum = minVersion(range);
  if (!minimum || (!minimum.major && !minimum.minor)) return false;
  const lower = minimum.major ? `${minimum.major}.0.0` : `0.${minimum.minor}.0`;
  const upper = minimum.major
    ? `${minimum.major + 1}.0.0`
    : `0.${minimum.minor + 1}.0`;
  return subset(range, `>=${lower} <${upper}`);
}

function mobileMetroConfig(): string {
  return `const { getDefaultConfig } = require('expo/metro-config');

// Expo owns monorepo roots and resolution defaults for this app's SDK.
const config = getDefaultConfig(__dirname);
config.transformer.babelTransformerPath = require.resolve('react-native-svg-transformer/expo');
config.resolver.assetExts = config.resolver.assetExts.filter((extension) => extension !== 'svg');
config.resolver.sourceExts = [...new Set([...config.resolver.sourceExts, 'svg'])];

// Hoisted native libraries must use this app's React singleton, including JSX
// runtimes. Sibling web apps can retain their separately supported versions.
const expoResolveRequest = config.resolver.resolveRequest;
const appEntry = require.resolve('./index.js');
config.resolver.resolveRequest = (context, moduleName, platform) => {
  const appContext = /^(react|react-dom)(\\/|$)/.test(moduleName)
    ? { ...context, originModulePath: appEntry }
    : context;
  return (expoResolveRequest ?? context.resolveRequest)(appContext, moduleName, platform);
};

module.exports = config;
`;
}

function configureMobileJest(
  tree: Tree,
  directory: string,
  manager: PackageManager,
): void {
  for (const extension of ['cts', 'ts', 'cjs', 'js', 'mts', 'mjs']) {
    const path = `${directory}/jest.config.${extension}`;
    const source = tree.read(path, 'utf8');
    if (!source) continue;
    if (!/moduleNameMapper\s*:\s*\{/.test(source))
      throw new AppGeneratorError(
        'The installed Expo generator emits an unsupported Jest configuration; review app-scoped React resolution before using this template.',
        3,
        'plugin-incompatible',
      );
    // Expo permits transformed native packages in pnpm’s store. In Bun’s
    // isolated layout the first node_modules segment hides the real package
    // from those rules. Defer that one match to the nested node_modules.
    const transforms =
      manager === 'bun'
        ? `transformIgnorePatterns: Array.from(
    require('jest-expo/jest-preset').transformIgnorePatterns,
    String,
  ).map((pattern) => pattern.replace('node_modules/', 'node_modules/(?![.]bun/)')),
  `
        : '';
    const entries = ['react', 'react-dom', 'react-test-renderer']
      .flatMap((name) => [
        `    '^${name}$': require.resolve('${name}', { paths: [__dirname] }),`,
        // A mobile project's lint rules refuse Node's own modules, such as path.
        `    '^${name}/(.*)$': require.resolve('${name}/package.json', { paths: [__dirname] }).slice(0, -'package.json'.length) + '$1',`,
      ])
      .join('\n');
    tree.write(
      path,
      source.replace(
        /moduleNameMapper\s*:\s*\{/,
        (match) => `${transforms}${match}\n${entries}`,
      ),
    );
  }
}

interface ExpoInferenceRegistration {
  readonly plugin: '@nx/expo/plugin';
  readonly options?: Readonly<Record<string, unknown>>;
  readonly include?: readonly string[];
  readonly exclude?: readonly string[];
}

function newMobileInference(
  tree: Tree,
  directory: string,
): ExpoInferenceRegistration | undefined {
  if (nxWorkspaceCapabilities(tree).major < 18) return undefined;
  const nx = readJson<{
    plugins?: readonly (string | ExpoInferenceRegistration)[];
  }>(tree, 'nx.json');
  const registrations = (nx.plugins ?? []).filter(
    (entry) =>
      (typeof entry === 'string' ? entry : entry.plugin) === '@nx/expo/plugin',
  );
  const defaults = {
    startTargetName: 'start',
    buildTargetName: 'build',
    prebuildTargetName: 'prebuild',
    serveTargetName: 'serve',
    installTargetName: 'install',
    exportTargetName: 'export',
    submitTargetName: 'submit',
    runIosTargetName: 'run-ios',
    runAndroidTargetName: 'run-android',
    buildDepsTargetName: 'build-deps',
    watchDepsTargetName: 'watch-deps',
  };
  const policy = (entry: string | ExpoInferenceRegistration) =>
    JSON.stringify(
      Object.fromEntries(
        Object.entries({
          ...defaults,
          ...(typeof entry === 'object' ? entry.options : {}),
        }).sort(([left], [right]) => left.localeCompare(right)),
      ),
    );
  if (new Set(registrations.map(policy)).size > 1)
    throw new AppGeneratorError(
      'Existing Nx Expo registrations use different target policies. Review and choose one compatible policy before adding a mobile app; Megamono will not guess which scoped policy applies or rewrite existing registrations.',
      3,
      'compatibility',
    );
  if (
    registrations.some(
      (entry) =>
        typeof entry === 'string' ||
        (entry.include === undefined && entry.exclude === undefined),
    )
  )
    return undefined;
  const representative = registrations[0];
  return {
    plugin: '@nx/expo/plugin',
    ...(typeof representative === 'object' && representative.options
      ? { options: representative.options }
      : {}),
    include: ['app.json', 'app.config.js', 'app.config.ts'].map(
      (file) => `${directory}/${file}`,
    ),
  };
}

async function createDelegatedApp(
  tree: Tree,
  options: NormalizedAppOptions,
): Promise<readonly (GeneratorCallback | void)[]> {
  const common = {
    name: options.projectName,
    directory: options.directory,
    scope: options.scope,
    tags: options.tags.join(','),
    skipFormat: true,
  };
  if (options.type === 'android') {
    createAndroidApp(tree, options);
    return [];
  }
  if (options.type === 'worker') {
    const callback = await generator(
      '@megamono/nx-cloudflare',
      'workerGenerator',
    )(tree, common);
    if (options.port)
      configureWorkerDevPort(
        tree,
        options.projectName,
        options.directory,
        options.port,
        options.name,
      );
    return [callback];
  }
  if (options.type === 'apple') {
    return [
      await generator('@megamono/nx-apple', 'appleApplicationGenerator')(tree, {
        ...common,
        displayName: options.appleProjectName ?? options.workspaceName,
        ...(options.appleProjectName
          ? { xcodeProjectName: options.appleProjectName }
          : {}),
        bundleIdentifier: `com.${options.scope}.${options.name}`,
        ...(options.applePlatforms !== undefined
          ? { platforms: options.applePlatforms }
          : {}),
        ...(options.appleTargetLayout
          ? { targetLayout: options.appleTargetLayout }
          : {}),
        ...(options.appleDeviceFamily
          ? { deviceFamily: options.appleDeviceFamily }
          : {}),
      }),
    ];
  }
  if (options.type === 'extension') {
    return [
      await generator(
        '@megamono/nx-extension',
        'extensionApplicationGenerator',
      )(tree, {
        ...common,
        name: options.name,
        projectName: options.projectName,
        displayName: options.displayName ?? options.name,
        ...(options.contentScriptMatches
          ? { contentScriptMatches: options.contentScriptMatches }
          : {}),
        ...(options.manifestVersion
          ? { manifestVersion: options.manifestVersion }
          : {}),
      }),
      await generator('@nx/eslint', 'lintProjectGenerator')(tree, {
        project: options.projectName,
        linter: 'eslint',
        skipFormat: true,
        eslintFilePatterns: [
          `${options.directory}/entrypoints/**/*.{ts,tsx}`,
          `${options.directory}/src/**/*.{ts,tsx}`,
          `${options.directory}/wxt.config.ts`,
        ],
      }),
    ];
  }
  if (options.type === 'mobile') {
    const originalManifest = readJson<DependencyManifest>(tree, 'package.json');
    const inference = newMobileInference(tree, options.directory);
    const sdk = mobileSdkLane(tree, originalManifest);
    if (inference)
      updateJson(tree, 'nx.json', (value) => ({
        ...value,
        plugins: [...(value.plugins ?? []), inference],
      }));
    updateJson(tree, 'package.json', (manifest: DependencyManifest) => {
      for (const section of dependencySections) delete manifest[section]?.expo;
      manifest.dependencies = { ...manifest.dependencies, expo: sdk.core.expo };
      return manifest;
    });
    updateJson(tree, 'package.json', (manifest: DependencyManifest) => {
      // Existing declarations may belong to another app or toolchain. Keep
      // them out of the maintained template's dependency merge, project the
      // selected public SDK requirements, and restore them before installing.
      for (const section of dependencySections)
        for (const name of mobileSdkPackages) delete manifest[section]?.[name];
      return manifest;
    });
    let appTask: GeneratorCallback | void;
    try {
      appTask = await generator('@nx/expo', 'expoApplicationGenerator')(tree, {
        ...common,
        e2eTestRunner: 'none',
      });
    } catch (error) {
      restoreDependencyDeclarations(tree, originalManifest);
      throw error;
    }
    const callbacks = [appTask];
    const generatedManifest = readJson<DependencyManifest>(
      tree,
      'package.json',
    );
    restoreDependencyDeclarations(tree, originalManifest);
    const appManifest = readJson<DependencyManifest>(
      tree,
      `${options.directory}/package.json`,
    );
    const runtimeNames = new Set([
      ...Object.entries(appManifest.dependencies ?? {})
        .filter(([, version]) => version === '*')
        .map(([name]) => name),
      ...mobileSdkPackages.filter(
        (name) =>
          !mobileDevPackages.some((dev) => dev === name) &&
          !unusedMobilePackages.some((unused) => unused === name),
      ),
    ]);
    const runtimeDependencies = Object.fromEntries(
      [...runtimeNames].flatMap((name) => {
        const selected =
          sdk.requirements[name] ??
          dependencyDeclarations(generatedManifest, name)[0]?.version;
        if (!selected && !appManifest.dependencies?.[name]) return [];
        if (!selected || !validRange(selected))
          throw new AppGeneratorError(
            `The installed Expo generator did not provide a bounded ${name} requirement for the new app. Review this template's compatibility before installation.`,
            3,
            'plugin-incompatible',
          );
        return [[name, selected]];
      }),
    );
    const testDependencies = Object.fromEntries(
      mobileDevPackages.flatMap<[string, string]>((name) => {
        if (name === '@react-native/jest-preset') {
          // React Native 0.85 split the preset out of the runtime. Its
          // peer version must match exactly for jest-expo.
          const native = sdk.core['react-native'];
          return satisfies(native, '>=0.85.0') ? [[name, native]] : [];
        }
        const version =
          name === 'react-test-renderer'
            ? sdk.core.react
            : (sdk.requirements[name] ??
              dependencyDeclarations(generatedManifest, name)[0]?.version);
        const selectedTypes =
          name === '@types/react' && version ? minVersion(version) : undefined;
        return version
          ? [[name, selectedTypes ? `~${selectedTypes.version}` : version]]
          : [];
      }),
    );
    updateJson(tree, 'package.json', (manifest: DependencyManifest) => {
      for (const name of [...mobileSdkPackages, 'expo']) {
        if (dependencyDeclarations(originalManifest, name).length) continue;
        for (const section of dependencySections)
          delete manifest[section]?.[name];
      }
      return manifest;
    });
    updatePackage(tree, `${options.directory}/package.json`, options, {
      ...runtimeDependencies,
      ...sdk.core,
    });
    updateJson(tree, `${options.directory}/package.json`, (manifest) => {
      for (const name of [
        ...Object.keys(testDependencies),
        ...unusedMobilePackages,
      ])
        delete manifest.dependencies?.[name];
      return {
        ...manifest,
        main: './index.js',
        devDependencies: { ...manifest.devDependencies, ...testDependencies },
        expo: {
          ...manifest.expo,
          autolinking: {
            ...manifest.expo?.autolinking,
            exclude: [
              ...new Set([
                ...(manifest.expo?.autolinking?.exclude ?? []),
                'react',
                'react-dom',
              ]),
            ],
          },
        },
      };
    });
    if ((minVersion(sdk.version)?.major ?? 0) >= 56) {
      // New SDKs enforce edge-to-edge and the New Architecture instead of
      // accepting these template opt-ins. Change only the newly created app.
      updateJson(tree, `${options.directory}/app.json`, (config) => {
        delete config.expo?.android?.edgeToEdgeEnabled;
        if ((minVersion(sdk.version)?.major ?? 0) >= 57)
          delete config.expo?.newArchEnabled;
        return config;
      });
    }
    tree.write(`${options.directory}/metro.config.js`, mobileMetroConfig());
    configureMobileJest(tree, options.directory, options.packageManager);
    wireExpoValidation(tree, undefined, [options.projectName]);
    logger.warn(
      'Install expo-doctor compatible with this app SDK and Node version before running its expo-doctor/build targets. Direct EAS commands need their own validation checks.',
    );
    // Nx's template leaves these two untyped, which a strict workspace refuses.
    const testSetup = `${options.directory}/src/test-setup.ts`;
    if (tree.exists(testSetup))
      tree.write(
        testSetup,
        (tree.read(testSetup, 'utf8') ?? '').replace(
          'defineGlobal = (name, value) =>',
          'defineGlobal = (name: string, value: unknown) =>',
        ),
      );
    const appSource = `${options.directory}/src/app/App.tsx`;
    if (tree.exists(appSource)) {
      tree.write(
        appSource,
        (tree.read(appSource, 'utf8') ?? '').replace(
          /^\/\* eslint-disable jsx-a11y\/accessible-emoji \*\/\r?\n/,
          '',
        ),
      );
    }
    return callbacks;
  }
  return createDesktopApp(tree, options);
}

function ensureWorkspacePackagePath(
  tree: Tree,
  options: NormalizedAppOptions,
): void {
  if (options.packageManager !== 'pnpm') {
    updateJson(tree, 'package.json', (value: Record<string, unknown>) => {
      const workspaces = value.workspaces;
      if (workspaces !== undefined && !Array.isArray(workspaces)) {
        throw new AppGeneratorError(
          'The workspace uses an unsupported non-array npm workspaces configuration.',
          3,
          'package-manager',
        );
      }
      return {
        ...value,
        workspaces: [...new Set([...(workspaces ?? []), 'apps/*'])].sort(),
      };
    });
    return;
  }
  const path = 'pnpm-workspace.yaml';
  const current = tree.read(path, 'utf8') ?? 'packages:\n';
  const document = parseDocument(current);
  let packages = document.get('packages');
  if (
    (packages === null || packages === undefined) &&
    document.has('packages')
  ) {
    document.set('packages', document.createNode([]));
    packages = document.get('packages');
  }
  if (
    document.errors.length ||
    !isMap(document.contents) ||
    !isSeq(packages) ||
    packages.toJSON().some((value: unknown) => typeof value !== 'string')
  ) {
    throw new AppGeneratorError(
      'pnpm-workspace.yaml must contain a packages list.',
      3,
      'package-manager',
    );
  }
  if (!packages.items.some((item) => String(item) === 'apps/*')) {
    packages.add('apps/*');
    tree.write(path, document.toString());
  }
}

function createDesktopApp(
  tree: Tree,
  options: NormalizedAppOptions,
): readonly (GeneratorCallback | void)[] {
  const crateName = options.projectName.replaceAll('-', '_');
  ensureWorkspacePackagePath(tree, options);
  writeJson(tree, `${options.directory}/package.json`, {
    name: options.packageName,
    private: true,
    version: '0.0.0',
    type: 'module',
    nx: {
      name: options.projectName,
      projectType: 'application',
      tags: options.tags,
    },
    scripts: { dev: 'vite', build: 'vite build', tauri: 'tauri' },
    dependencies: {
      '@tauri-apps/api': packageVersion('@tauri-apps/api'),
      '@tauri-apps/plugin-opener': packageVersion('@tauri-apps/plugin-opener'),
    },
    devDependencies: {
      '@tauri-apps/cli': packageVersion('@tauri-apps/cli'),
      typescript: packageVersion('typescript'),
      vite: packageVersion('vite'),
    },
  });
  tree.write(
    `${options.directory}/index.html`,
    '<!doctype html>\n<html><body><main id="app"><h1>Megamono desktop app</h1></main><script type="module" src="/src/main.ts"></script></body></html>\n',
  );
  tree.write(`${options.directory}/src/main.ts`, "import './styles.css';\n");
  tree.write(
    `${options.directory}/src/styles.css`,
    'body { font-family: system-ui, sans-serif; margin: 2rem; }\n',
  );
  tree.write(
    `${options.directory}/src-tauri/build.rs`,
    'fn main() { tauri_build::build() }\n',
  );
  tree.write(
    `${options.directory}/src-tauri/Cargo.toml`,
    `[package]\nname = "${options.projectName}"\nversion = "0.1.0"\nedition = "2021"\nrust-version = "${compatibility.tauri.rustVersion}"\n\n[lib]\nname = "${crateName}_lib"\ncrate-type = ["staticlib", "cdylib", "rlib"]\n\n[build-dependencies]\ntauri-build = { version = "${rustCrateVersion('tauri-build')}", features = [] }\n\n[dependencies]\ntauri = { version = "~${rustCrateVersion('tauri')}", features = [] }\ntauri-plugin-opener = "=${rustCrateVersion('tauri-plugin-opener')}"\nserde = { version = "${rustCrateVersion('serde')}", features = ["derive"] }\nserde_json = "${rustCrateVersion('serde_json')}"\n`,
  );
  tree.write(
    `${options.directory}/src-tauri/src/main.rs`,
    `fn main() { ${crateName}_lib::run() }\n`,
  );
  tree.write(
    `${options.directory}/src-tauri/src/lib.rs`,
    `#[cfg_attr(mobile, tauri::mobile_entry_point)]\npub fn run() {\n  tauri::Builder::default()\n    .plugin(tauri_plugin_opener::init())\n    .run(tauri::generate_context!())\n    .expect("error while running tauri application");\n}\n`,
  );
  for (const icon of ['icon.png', 'icon.ico', 'icon.icns']) {
    tree.write(
      `${options.directory}/src-tauri/icons/${icon}`,
      readFileSync(join(__dirname, 'files/desktop-icons', icon)),
    );
  }
  writeJson(tree, `${options.directory}/src-tauri/tauri.conf.json`, {
    $schema: 'https://schema.tauri.app/config/2',
    productName: options.projectName,
    version: '0.1.0',
    identifier: `com.${options.scope}.${options.name}`,
    build: {
      beforeDevCommand: 'npm run dev',
      devUrl: 'http://localhost:1420',
      beforeBuildCommand: 'npm run build',
      frontendDist: '../dist',
    },
    app: {
      windows: [{ title: options.projectName, width: 800, height: 600 }],
      security: { csp: null },
    },
    bundle: {
      active: true,
      targets: 'all',
      icon: ['icons/icon.png', 'icons/icon.ico', 'icons/icon.icns'],
    },
  });
  writeJson(tree, `${options.directory}/src-tauri/capabilities/default.json`, {
    $schema: '../gen/schemas/desktop-schema.json',
    identifier: 'default',
    description: 'Default desktop capability',
    windows: ['main'],
    permissions: ['core:default', 'opener:default'],
  });
  updateJson(tree, 'nx.json', (value: Record<string, unknown>) => {
    const plugins = Array.isArray(value.plugins) ? [...value.plugins] : [];
    const next = plugins.filter((entry) =>
      typeof entry === 'string'
        ? entry !== '@megamono/nx-cargo'
        : (entry as { plugin?: unknown }).plugin !== '@megamono/nx-cargo',
    );
    next.push({
      plugin: '@megamono/nx-cargo',
      options: { scope: options.scope, tauriTargetName: 'tauri-build' },
    });
    return { ...value, plugins: next };
  });
  return [];
}

const SOURCE_FILE = /\.(?:[cm]?[jt]sx?)$/;

/**
 * Nx framework generators add runtime packages (Nest, axios, ...) only to the
 * root manifest, which makes every application's production closure look the
 * same. Declare each runtime package this run added at the root in the
 * generated projects that import it (or the application when none does, for
 * framework peers such as rxjs), so per-project audits and deploy pruning see
 * real ownership. The root declaration stays: Nx plugins resolve framework
 * packages from the workspace root.
 */
function declareGeneratedRuntimeDependencies(
  tree: Tree,
  before: ReadonlySet<string>,
  existingProjects: ReadonlySet<string>,
  application: string,
): void {
  const root = readJson<{ dependencies?: Record<string, string> }>(
    tree,
    'package.json',
  ).dependencies;
  const added = Object.entries(root ?? {}).filter(
    // tslib is a TypeScript emit helper shared by every compiled project.
    ([name]) => !before.has(name) && name !== 'tslib',
  );
  if (added.length === 0) return;
  const projects = [...getProjects(tree)].filter(
    ([name, project]) =>
      !existingProjects.has(name) &&
      tree.exists(`${project.root}/package.json`),
  );
  const sources = new Map<string, string>();
  for (const [name, project] of projects) {
    let text = '';
    visitNotIgnoredFiles(tree, project.root, (path) => {
      if (SOURCE_FILE.test(path) && !path.includes('/node_modules/'))
        text += `${tree.read(path, 'utf8') ?? ''}\n`;
    });
    sources.set(name, text);
  }
  const imports = (text: string, dependency: string) => {
    const escaped = dependency.replace(/[.*+?^$()|[\]\\/{}]/g, '\\$&');
    return new RegExp(
      `(?:from|import|require\\s*\\()\\s*\\(?\\s*['"]${escaped}(?:/[^'"]*)?['"]`,
    ).test(text);
  };
  for (const [dependency, version] of added) {
    const owners = projects.filter(([name]) =>
      imports(sources.get(name) ?? '', dependency),
    );
    const targets = owners.length
      ? owners
      : projects.filter(([name]) => name === application);
    for (const [name, project] of targets) {
      const section = name.endsWith('-e2e')
        ? 'devDependencies'
        : 'dependencies';
      updateJson(tree, `${project.root}/package.json`, (value) => {
        if (
          ['dependencies', 'devDependencies', 'peerDependencies'].some(
            (field) => value[field]?.[dependency] !== undefined,
          )
        )
          return value;
        return {
          ...value,
          [section]: { ...(value[section] ?? {}), [dependency]: version },
        };
      });
    }
  }
}

/**
 * Nx adds axios to the root's production dependencies, with a range that still
 * allows vulnerable versions. Only the generated e2e tests import it, so when
 * this run added it, keep it there alone, at the reviewed version.
 */
function declareApiTestClient(
  tree: Tree,
  before: ReadonlySet<string>,
  directory: string,
): void {
  const path = `${directory}-e2e/package.json`;
  if (before.has('axios') || !tree.exists(path)) return;
  const declared = readJson<DependencyManifest>(tree, path);
  if (!declared.devDependencies?.axios) return;
  updateJson(tree, path, (manifest: DependencyManifest) => ({
    ...manifest,
    devDependencies: {
      ...manifest.devDependencies,
      axios: packageVersion('axios'),
    },
  }));
  updateJson(tree, 'package.json', (manifest: DependencyManifest) => {
    const dependencies = { ...manifest.dependencies };
    delete dependencies.axios;
    return { ...manifest, dependencies };
  });
}

/** pnpm workspaces: audit only this application's production closure. */
function addProductionAuditTarget(tree: Tree, projectName: string): void {
  const project = getProjects(tree).get(projectName);
  if (!project || project.targets?.audit) return;
  updateProjectConfiguration(tree, projectName, {
    ...project,
    targets: {
      ...project.targets,
      audit: { executor: '@megamono/plugin:audit-production', cache: false },
    },
  });
}

/** Nx writes a project's config in the same format as the root one. */
function projectEslintConfig(tree: Tree, root: string): string {
  return (
    findEslintFlatConfig((path) => tree.exists(path), root) ??
    `${root}/eslint.config.mjs`
  );
}

/** Nx leaves out the packages a new project's config loads when a root config exists. */
function addMissingEslintPackages(
  tree: Tree,
  existingProjects: ReadonlySet<string>,
): void {
  const needed = [...getProjects(tree)].some(
    ([name, { root }]) =>
      !existingProjects.has(name) &&
      tree
        .read(projectEslintConfig(tree, root), 'utf8')
        ?.includes('@nx/eslint-plugin'),
  );
  if (needed)
    addDependenciesToPackageJson(tree, {}, missingNxEslintPackages(tree));
}

/** Inferred lint runs `eslint .`; keep WXT output and generated types out. */
function ignoreExtensionBuildOutput(tree: Tree, root: string): void {
  const path = projectEslintConfig(tree, root);
  const source = tree.read(path, 'utf8');
  if (!source || source.includes('.output/')) return;
  const updated = prependEslintFlatConfig(
    source,
    "  { ignores: ['**/.output/**', '**/.wxt/**'] },",
  );
  if (updated === undefined)
    throw new AppGeneratorError(
      'Cannot exclude generated WXT output from the extension flat ESLint config.',
      3,
      'plugin-incompatible',
    );
  tree.write(path, updated);
}

async function confirm(options: AppGeneratorSchema): Promise<boolean> {
  if (options.yes || options.bootstrap) return true;
  if (!canPrompt(options)) {
    throw new AppGeneratorError(
      'Non-interactive application generation requires --yes after all choices are explicit.',
      4,
      'decision-required',
    );
  }
  const answer = await prompt<{ confirmed: boolean }>({
    type: 'confirm',
    name: 'confirmed',
    message: 'Apply this application plan?',
    initial: false,
  });
  return answer.confirmed;
}

/** Every project that the app comes with, for a plan that changes nothing. */
function plannedProjects(
  tree: Tree,
  options: NormalizedAppOptions,
): readonly PlannedProject[] {
  const theme = themeLibrary(options);
  const usesTheme =
    (options.type === 'web' || options.type === 'site') &&
    options.styling === 'chakra';
  const targets = (names: readonly string[]) =>
    Object.fromEntries(names.map((name) => [name, {}]));
  return [
    {
      name: options.projectName,
      root: options.directory,
      projectType: 'application',
      tags: [...options.tags],
      targets: targets([
        ...(usesTheme ? ['build'] : []),
        ...(APP_TARGETS[options.type] ?? []),
      ]),
    },
    ...(usesTheme && !getProjects(tree).has(theme.name)
      ? [{ ...theme, projectType: 'library' as const }]
      : []),
    ...(options.type === 'api'
      ? [
          {
            ...apiFeature(options),
            projectType: 'library' as const,
            targets: targets(['test']),
          },
        ]
      : []),
  ];
}

/**
 * The targets that the map can list under Verify and that a new app has in its
 * own configuration. Nx plugins infer others once the app is there.
 */
const APP_TARGETS: Partial<
  Record<NormalizedAppOptions['type'], readonly string[]>
> = {
  api: ['build'],
  mobile: ['lint', 'test', 'build'],
  android: ['lint', 'test', 'build'],
  extension: ['typecheck', 'test', 'build'],
};

async function generateApp(
  tree: Tree,
  rawOptions: AppGeneratorSchema,
): Promise<GeneratorCallback> {
  const options = await normalizeOptions(tree, rawOptions);
  if (tree.root !== '/virtual' && !options.dryRun && !options.bootstrap) {
    assertWorkspaceMutationGitPreflight(
      await collectWorkspaceInitHostState(tree.root),
      'Application addition',
      { allowedChanges: cliInstallChanges() },
    );
  }
  const state = assertProjectPreflight(tree, options);
  if (state === 'create') assertFlatEslintConfig(tree, options);
  logger.info(renderPlan(options));
  if (state === 'create')
    await planAgentsMap(tree, {
      projects: plannedProjects(tree, options),
      ...(options.port
        ? { settings: { ports: { [options.name]: options.port } } }
        : {}),
    });
  if (state === 'noop' || options.dryRun) return () => undefined;
  if (!(await confirm(rawOptions))) return () => undefined;

  const restoreWorkspaceYaml = preserveWorkspaceYaml(tree);
  const existingProjects = new Set(getProjects(tree).keys());
  const rootDependenciesBefore = new Set(
    Object.keys(
      readJson<{ dependencies?: Record<string, string> }>(tree, 'package.json')
        .dependencies ?? {},
    ),
  );
  const callbacks =
    options.type === 'web' || options.type === 'site'
      ? await createWebApp(tree, options)
      : options.type === 'api'
        ? await createApiApp(tree, options)
        : await createDelegatedApp(tree, options);
  // Expo keeps its separately qualified mobile inference lane.
  if (options.type !== 'mobile') {
    const inferred = inferGeneratedProjectLint(tree, existingProjects);
    if (options.type === 'extension' && inferred.includes(options.directory))
      ignoreExtensionBuildOutput(tree, options.directory);
  }
  addMissingEslintPackages(tree, existingProjects);
  declareGeneratedRuntimeDependencies(
    tree,
    rootDependenciesBefore,
    existingProjects,
    options.projectName,
  );
  alignReactDomTypes(tree);
  if (options.type === 'api')
    declareApiTestClient(tree, rootDependenciesBefore, options.directory);
  if (options.packageManager === 'pnpm')
    addProductionAuditTarget(tree, options.projectName);

  if (!options.bootstrap) {
    updateJson(tree, 'megamono.json', (value: Record<string, unknown>) => ({
      ...value,
      platforms: [
        ...new Set([
          ...((value.platforms as string[] | undefined) ?? []),
          options.platform,
        ]),
      ].sort(),
      ports: {
        ...((value.ports as Record<string, number> | undefined) ?? {}),
        ...(options.port ? { [options.name]: options.port } : {}),
      },
      ...(options.styling
        ? {
            scaffolding: {
              ...((value.scaffolding as Record<string, unknown> | undefined) ??
                {}),
              web: { styling: options.styling },
            },
          }
        : {}),
    }));
  }

  await formatFiles(tree);
  restoreWorkspaceYaml();
  if (rawOptions.skipInstall) return () => undefined;
  return runTasksInSerial(
    // New app manifests need installation even when root dependencies are unchanged.
    () => installPackagesTask(tree, true),
    ...callbacks.filter(
      (callback): callback is GeneratorCallback =>
        typeof callback === 'function',
    ),
  );
}

export const appGenerator = updatesAgentsMap(generateApp);

export default appGenerator;
