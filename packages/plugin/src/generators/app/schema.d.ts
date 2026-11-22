export type AppType =
  | 'web'
  | 'site'
  | 'api'
  | 'worker'
  | 'mobile'
  | 'desktop'
  | 'apple'
  | 'android'
  | 'extension';

export interface AppGeneratorSchema {
  readonly type?: AppType;
  readonly name?: string;
  readonly displayName?: string;
  readonly applicationId?: string;
  readonly directory?: string;
  readonly scope?: string;
  readonly port?: number;
  readonly styling?: import('../../lib/web-styling').WebStyling;
  readonly router?: 'pages' | 'app';
  readonly applePlatforms?: string;
  readonly appleProjectName?: string;
  readonly appleTargetLayout?: 'multiplatform' | 'separate';
  readonly appleDeviceFamily?: 'universal' | 'iphone' | 'ipad';
  readonly manifestVersion?: 2 | 3;
  readonly contentScriptMatches?: string[];
  readonly interactive?: boolean;
  readonly yes?: boolean;
  readonly dryRun?: boolean;
  readonly skipInstall?: boolean;
  readonly bootstrap?: boolean;
  readonly workspaceName?: string;
  readonly requestedApps?: string;
  readonly requestedServices?: string;
  readonly serviceRunner?: 'none' | 'springbar';
}
