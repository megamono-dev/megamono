export interface TidyGeneratorSchema {
  readonly only?: string | readonly string[];
  readonly yes?: boolean;
  readonly json?: boolean;
  readonly allowDirty?: boolean;
  readonly profile?: 'development' | 'migration' | 'ci' | 'release';
  readonly now?: string;
}
