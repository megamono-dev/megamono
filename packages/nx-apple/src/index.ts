import { appleCheck } from './lib/doctor-check-apple.js';
import type { DoctorCheck } from './lib/doctor-types.js';

export {
  collectAppleManifests,
  createDependencies,
  createNodes,
  createNodesV2,
  dependenciesFromAppleManifests,
  getAppleDiagnostics,
  parsePbxLocalPackagePaths,
  parseWorkspaceProjectPaths,
  projectsFromAppleManifests,
} from './lib/apple';
export type {
  AppleDiagnostic,
  AppleManifestRecord,
  AppleNamedTargetOptions,
  ApplePluginOptions,
  ApplePreflightDiagnostic,
  AppleRequiredTool,
  SwiftPackageDump,
  SwiftPackageDumpRunner,
} from './lib/apple';
export { appleApplicationGenerator } from './generators/application/application';
export type { AppleApplicationGeneratorSchema } from './generators/application/schema';

export {
  APPLE_PLATFORMS,
  APPLE_PLATFORM_PROFILES,
  normalizeApplePlatforms,
} from './lib/platforms';
export type {
  ApplePlatform,
  AppleTargetLayout,
  AppleDeviceFamily,
  AppleApplicationConfiguration,
} from './lib/platforms';

/** What megamono doctor checks for these projects. */
export const doctorChecks: readonly DoctorCheck[] = [appleCheck];
