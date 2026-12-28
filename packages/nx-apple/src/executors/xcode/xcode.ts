import type { ExecutorContext, TargetConfiguration } from '@nx/devkit';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { isAbsolute, resolve } from 'node:path';
import {
  APPLE_PLATFORM_PROFILES,
  appleSdkPlatform,
  defaultAppleDestination,
  normalizeApplePlatforms,
  type AppleDeviceFamily,
  type ApplePlatform,
} from '../../lib/platforms';
import { buildAndPublish, outputsInside } from '../../lib/outputs';
import {
  movesProducts,
  toolFolder,
  xcodeProductFiles,
} from '../../lib/products';
import type { PublishedProducts } from '../../lib/publish';

export interface AppleXcodeOptions {
  action: 'build' | 'test' | 'archive';
  container: string;
  containerType?: 'project' | 'workspace';
  scheme: string;
  platform: ApplePlatform;
  deviceFamily?: AppleDeviceFamily;
  minimumVersion?: string;
  configuration?: string;
  destination?: string;
  derivedDataPath: string;
  archivePath?: string;
  codeSigningAllowed?: boolean;
  xcodebuildArgs?: readonly string[];
  /** Where Nx stores the finished products from, apart from DerivedData. */
  productsPath?: string;
  /** Their names. `*` is any part of a name, and `[*]` is a `*` in one. */
  products?: readonly string[];
}
interface SimulatorDevice {
  udid: string;
  name: string;
  state: string;
  isAvailable: boolean;
  deviceTypeIdentifier?: string;
}

export function selectAppleTestDestination(
  platform: ApplePlatform,
  inventory: unknown,
  family: AppleDeviceFamily = 'universal',
  minimumVersion?: string,
): string {
  if (platform === 'macos') return 'platform=macOS';
  const profile = APPLE_PLATFORM_PROFILES[appleSdkPlatform(platform)];
  const devices = (inventory as { devices?: Record<string, SimulatorDevice[]> })
    ?.devices;
  if (!devices || typeof devices !== 'object' || Array.isArray(devices))
    throw new Error('simctl returned no simulator device inventory.');
  const candidates = Object.entries(devices)
    .filter(([runtime, entries]) => {
      if (
        !runtime.includes(profile.runtime as string) ||
        !Array.isArray(entries)
      )
        return false;
      if (!minimumVersion) return true;
      const version =
        runtime
          .split(profile.runtime as string)[1]
          ?.match(/^\d+(?:-\d+){0,2}/)?.[0]
          ?.split('-')
          .map(Number) ?? [];
      const minimum = minimumVersion.split('.').map(Number);
      for (let index = 0; index < 3; index++) {
        if ((version[index] ?? 0) !== (minimum[index] ?? 0))
          return (version[index] ?? 0) > (minimum[index] ?? 0);
      }
      return true;
    })
    .sort(([a], [b]) => b.localeCompare(a, undefined, { numeric: true }))
    .flatMap(([, entries]) => entries)
    .filter((device) => {
      if (
        !device.isAvailable ||
        !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(device.udid)
      )
        return false;
      if (appleSdkPlatform(platform) !== 'ios') return true;
      const kind = device.deviceTypeIdentifier ?? device.name;
      return platform === 'ipados' || family === 'ipad'
        ? /iPad/i.test(kind)
        : family === 'iphone'
          ? /iPhone/i.test(kind)
          : /iPhone|iPad/i.test(kind);
    });
  const selected =
    candidates.find((device) => device.state === 'Booted') ?? candidates[0];
  if (!selected)
    throw new Error(
      `No available ${profile.simulator}${platform === 'ipados' || family === 'ipad' ? ' iPad' : ''} matches${minimumVersion ? ` deployment target ${minimumVersion}` : ' this application'}. Install a simulator runtime in Xcode, or supply --destination with a compatible device id.`,
    );
  return `platform=${profile.simulator},id=${selected.udid}`;
}

function workspaceRelative(value: string, name: string): void {
  if (
    !value ||
    isAbsolute(value) ||
    value.replaceAll('\\', '/').split('/').includes('..')
  )
    throw new Error(`${name} must be workspace-relative.`);
}

export function appleXcodeArguments(
  options: AppleXcodeOptions,
  destination: string,
): string[] {
  normalizeApplePlatforms([options.platform]);
  if (
    !['build', 'test', 'archive'].includes(options.action) ||
    !options.scheme?.trim()
  )
    throw new Error('Apple Xcode execution requires an action and scheme.');
  workspaceRelative(options.container, 'container');
  workspaceRelative(options.derivedDataPath, 'derivedDataPath');
  if (options.productsPath !== undefined)
    workspaceRelative(options.productsPath, 'productsPath');
  if (options.action === 'archive') {
    if (!options.archivePath)
      throw new Error('archivePath is required for archives.');
    workspaceRelative(options.archivePath, 'archivePath');
  }
  if (
    options.containerType &&
    !['project', 'workspace'].includes(options.containerType)
  )
    throw new Error('containerType must be project or workspace.');
  if (
    options.xcodebuildArgs !== undefined &&
    (!Array.isArray(options.xcodebuildArgs) ||
      options.xcodebuildArgs.some(
        (entry) => typeof entry !== 'string' || !entry,
      ))
  )
    throw new Error('xcodebuildArgs must be a list of non-empty strings.');
  return [
    options.containerType === 'workspace' ? '-workspace' : '-project',
    options.container,
    '-scheme',
    options.scheme,
    '-configuration',
    options.configuration ??
      (options.action === 'archive' ? 'Release' : 'Debug'),
    '-destination',
    destination,
    '-derivedDataPath',
    options.derivedDataPath,
    ...(options.action === 'archive'
      ? ['-archivePath', options.archivePath as string]
      : []),
    ...(options.codeSigningAllowed === undefined
      ? []
      : [`CODE_SIGNING_ALLOWED=${options.codeSigningAllowed ? 'YES' : 'NO'}`]),
    ...(options.xcodebuildArgs ?? []),
    options.action,
  ];
}

/** A target's options, alone and with each of its configurations. */
const optionsOf = ({ options, configurations = {} }: TargetConfiguration) => [
  { ...options },
  ...Object.values(configurations).map((more) => ({ ...options, ...more })),
];

/**
 * Where Xcode builds, and what to copy to where Nx stores it. A target that
 * someone wrote has no productsPath. If Nx puts anything back in its
 * DerivedData without the rest of it, Xcode needs another folder there too.
 */
export function buildFolders(
  options: AppleXcodeOptions,
  context: Pick<
    ExecutorContext,
    'projectGraph' | 'projectName' | 'target' | 'targetName'
  >,
): { derivedDataPath: string; published?: PublishedProducts } {
  const { action, derivedDataPath, productsPath } = options;
  if (productsPath !== undefined)
    return {
      derivedDataPath,
      ...(action === 'build'
        ? {
            published: {
              from: derivedDataPath,
              to: productsPath,
              files: xcodeProductFiles(
                options.configuration ?? 'Debug',
                options.products ?? [],
              ),
            },
          }
        : {}),
    };
  const nodes = context.projectGraph?.nodes ?? {};
  const name = context.projectName ?? '';
  // These can have options that someone typed.
  const own = outputsInside(derivedDataPath, context.target, options, {
    name,
    root: nodes[name]?.data.root,
  });
  const isShared =
    own.length > 0 ||
    Object.entries(nodes).some(([node, { data }]) =>
      Object.entries(data.targets ?? {}).some(
        ([key, target]) =>
          // Another configuration of this target can build inside this folder.
          !(node === name && key === context.targetName) &&
          optionsOf(target).some(
            (filledIn) =>
              outputsInside(derivedDataPath, target, filledIn, {
                name: node,
                root: data.root,
              }).length > 0,
          ),
      ),
    );
  if (!isShared) return { derivedDataPath };
  const from = toolFolder(derivedDataPath);
  if (action !== 'build') return { derivedDataPath: from };
  const files = own.map((path) => {
    // What a folder holds, when a pattern in it needs more than a name.
    const parts = path.split('/');
    const end = parts.findIndex((part) => /\*\*|[{}()[\]!]/.test(part));
    return end === -1
      ? path
      : parts.slice(0, end).join('/') || 'Build/Products';
  });
  return {
    derivedDataPath: from,
    published: { from, to: derivedDataPath, files },
  };
}

export default async function appleXcodeExecutor(
  options: AppleXcodeOptions,
  context: ExecutorContext,
): Promise<{ success: boolean }> {
  if (process.platform !== 'darwin')
    throw new Error('Xcode execution requires macOS with Xcode installed.');
  // Validate before invoking tools, including for direct executor use.
  appleXcodeArguments(
    options,
    options.destination ??
      defaultAppleDestination(options.platform, options.action),
  );
  const { derivedDataPath, published } = buildFolders(options, context);
  let destination =
    options.destination ??
    defaultAppleDestination(options.platform, options.action);
  if (
    !options.destination &&
    options.action === 'test' &&
    options.platform !== 'macos'
  ) {
    const { stdout } = await promisify(execFile)(
      'xcrun',
      ['simctl', 'list', 'devices', 'available', '--json'],
      { cwd: context.root, maxBuffer: 4_000_000 },
    );
    destination = selectAppleTestDestination(
      options.platform,
      JSON.parse(stdout),
      options.deviceFamily,
      options.minimumVersion,
    );
  }
  const args = appleXcodeArguments(
    { ...options, derivedDataPath },
    destination,
  );
  const build = () =>
    new Promise<{ success: boolean }>((fulfill, reject) => {
      const child = spawn('xcodebuild', args, {
        cwd: resolve(context.root),
        stdio: 'inherit',
        shell: false,
      });
      child.once('error', reject);
      child.once('close', (code) => fulfill({ success: code === 0 }));
    });
  const moved = movesProducts(options.xcodebuildArgs ?? []);
  // Nx fills in `outputs` with the configuration's options, and typed ones.
  const merged = { ...context, target: { ...context.target, options } };
  return buildAndPublish(merged, derivedDataPath, published, build, {
    unknown: moved && `\`${moved}\` can change what's built or where`,
    isBuild: options.action === 'build',
  });
}
