export interface FeatureGeneratorSchema {
  readonly name: string;
  readonly app?: string;
  readonly scope?: string;
  readonly platform?: 'neutral' | 'web' | 'node' | 'mobile' | 'worker';
  readonly with?: string;
  readonly docs?: boolean;
  readonly title?: string;
  readonly skipInstall?: boolean;
  readonly dryRun?: boolean;
  readonly yes?: boolean;
}
