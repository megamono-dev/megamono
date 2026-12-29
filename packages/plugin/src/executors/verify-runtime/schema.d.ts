export interface VerifyRuntimeExecutorSchema {
  readonly targetProject?: string;
  /** `nx run` takes --project for itself. This one is for a project.json. */
  readonly project?: string;
  readonly outputPath?: string;
  readonly buildTarget?: string;
  readonly report?: string;
  readonly webpackEvidence?: string;
}
