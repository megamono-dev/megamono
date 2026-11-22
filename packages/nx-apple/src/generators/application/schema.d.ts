import type { AppleDeviceFamily, AppleTargetLayout } from '../../lib/platforms';

export interface AppleApplicationGeneratorSchema {
  name: string;
  xcodeProjectName?: string;
  directory?: string;
  displayName?: string;
  bundleIdentifier?: string;
  platforms?: string;
  targetLayout?: AppleTargetLayout;
  deviceFamily?: AppleDeviceFamily;
  deploymentTarget?: string | number;
  iosDeploymentTarget?: string | number;
  macosDeploymentTarget?: string | number;
  watchosDeploymentTarget?: string | number;
  tvosDeploymentTarget?: string | number;
  visionosDeploymentTarget?: string | number;
  scope?: string;
  tags?: string;
  skipFormat?: boolean;
}
