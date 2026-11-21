export const APPLE_PLATFORMS = [
  'ios',
  'ipados',
  'macos',
  'watchos',
  'tvos',
  'visionos',
] as const;
export type ApplePlatform = (typeof APPLE_PLATFORMS)[number];
export type AppleTargetLayout = 'multiplatform' | 'separate';
export type AppleDeviceFamily = 'universal' | 'iphone' | 'ipad';
export type AppleSdkPlatform = Exclude<ApplePlatform, 'ipados'>;

export const APPLE_PLATFORM_PROFILES = {
  ios: {
    sdk: 'iphoneos',
    simulatorSdk: 'iphonesimulator',
    destination: 'iOS',
    simulator: 'iOS Simulator',
    runtime: '.iOS-',
    deploymentKey: 'IPHONEOS_DEPLOYMENT_TARGET',
    deploymentTarget: '17.0',
    family: '1,2',
  },
  macos: {
    sdk: 'macosx',
    simulatorSdk: undefined,
    destination: 'macOS',
    simulator: undefined,
    runtime: undefined,
    deploymentKey: 'MACOSX_DEPLOYMENT_TARGET',
    deploymentTarget: '14.0',
    family: undefined,
  },
  watchos: {
    sdk: 'watchos',
    simulatorSdk: 'watchsimulator',
    destination: 'watchOS',
    simulator: 'watchOS Simulator',
    runtime: '.watchOS-',
    deploymentKey: 'WATCHOS_DEPLOYMENT_TARGET',
    deploymentTarget: '10.0',
    family: '4',
  },
  tvos: {
    sdk: 'appletvos',
    simulatorSdk: 'appletvsimulator',
    destination: 'tvOS',
    simulator: 'tvOS Simulator',
    runtime: '.tvOS-',
    deploymentKey: 'TVOS_DEPLOYMENT_TARGET',
    deploymentTarget: '17.0',
    family: '3',
  },
  visionos: {
    sdk: 'xros',
    simulatorSdk: 'xrsimulator',
    destination: 'visionOS',
    simulator: 'visionOS Simulator',
    runtime: '.xrOS-',
    deploymentKey: 'XROS_DEPLOYMENT_TARGET',
    deploymentTarget: '1.0',
    family: '7',
  },
} as const;

export function appleSdkPlatform(platform: ApplePlatform): AppleSdkPlatform {
  return platform === 'ipados' ? 'ios' : platform;
}

export function normalizeApplePlatforms(
  value?: string | readonly string[],
): ApplePlatform[] {
  const values =
    typeof value === 'string' ? value.split(',') : (value ?? ['macos']);
  if (values.length === 0 || values.some((entry) => !entry.trim()))
    throw new Error('Select at least one Apple platform.');
  const result: ApplePlatform[] = [];
  for (const entry of values) {
    const platform = entry.trim().toLowerCase();
    if (!(APPLE_PLATFORMS as readonly string[]).includes(platform))
      throw new Error(
        `Unknown Apple platform ${entry}. Expected ${APPLE_PLATFORMS.join(', ')}.`,
      );
    if (result.includes(platform as ApplePlatform))
      throw new Error(`Duplicate Apple platform ${platform}.`);
    result.push(platform as ApplePlatform);
  }
  // iOS already includes the iPad family; do not emit two copies of one SDK target.
  return result.includes('ios')
    ? result.filter((platform) => platform !== 'ipados')
    : result;
}

export function normalizeAppleVersion(
  value: string | number,
  label: string,
): string {
  let version = String(value).trim();
  if (/^\d+$/.test(version)) version += '.0';
  if (!/^\d+(?:\.\d+){1,2}$/.test(version) || Number(version.split('.')[0]) < 1)
    throw new Error(`${label} must be a positive dotted version.`);
  return version;
}

export interface AppleApplicationConfiguration {
  schemaVersion: 1;
  platforms: ApplePlatform[];
  targetLayout: AppleTargetLayout;
  deviceFamily: AppleDeviceFamily;
  deploymentTargets: Partial<Record<AppleSdkPlatform, string>>;
  schemes: Partial<Record<ApplePlatform, string>>;
}

export function validateAppleApplicationConfiguration(
  value: unknown,
): AppleApplicationConfiguration {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error('megamono.apple.json must be an object.');
  const config = value as AppleApplicationConfiguration;
  if (config.schemaVersion !== 1 || !Array.isArray(config.platforms))
    throw new Error(
      'megamono.apple.json requires schemaVersion 1 and platforms.',
    );
  const platforms = normalizeApplePlatforms(config.platforms);
  if (
    !['multiplatform', 'separate'].includes(config.targetLayout) ||
    !['universal', 'iphone', 'ipad'].includes(config.deviceFamily)
  )
    throw new Error('Invalid Apple target layout or device family.');
  for (const platform of platforms) {
    if (
      typeof config.schemes?.[platform] !== 'string' ||
      !config.schemes[platform]?.trim()
    )
      throw new Error(`Missing Apple scheme for ${platform}.`);
    const sdk = appleSdkPlatform(platform);
    if (typeof config.deploymentTargets?.[sdk] !== 'string')
      throw new Error(`Missing Apple deployment target for ${platform}.`);
    normalizeAppleVersion(
      config.deploymentTargets[sdk] as string,
      `${platform} deployment target`,
    );
  }
  if (platforms.includes('ipados') && config.deviceFamily !== 'ipad')
    throw new Error('iPadOS requires the ipad device family.');
  return { ...config, platforms };
}

export function defaultAppleDestination(
  platform: ApplePlatform,
  action: 'build' | 'test' | 'archive',
): string {
  normalizeApplePlatforms([platform]);
  const profile = APPLE_PLATFORM_PROFILES[appleSdkPlatform(platform)];
  if (platform === 'macos') return 'platform=macOS';
  return action === 'archive'
    ? `generic/platform=${profile.destination}`
    : `generic/platform=${profile.simulator}`;
}
