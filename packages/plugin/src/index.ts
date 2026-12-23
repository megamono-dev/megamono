export {
  APP_TYPES,
  AppGeneratorError,
  appGenerator,
} from './generators/app/app';
export type { AppGeneratorSchema, AppType } from './generators/app/schema';
export { libraryGenerator } from './generators/library/library';
export type { LibraryGeneratorSchema } from './generators/library/schema';
export { featureGenerator } from './generators/feature/feature';
export type { FeatureGeneratorSchema } from './generators/feature/schema';
export { adoptionPolicyGenerator } from './generators/adoption-policy/adoption-policy';
export type { AdoptionPolicyGeneratorSchema } from './generators/adoption-policy/schema';
export {
  DatabaseGeneratorError,
  databaseGenerator,
} from './generators/database/database';
export type { DatabaseGeneratorSchema } from './generators/database/schema';
export { playstackIntegrateGenerator } from './generators/playstack-integrate/playstack-integrate';
export type { PlaystackIntegrateGeneratorSchema } from './generators/playstack-integrate/playstack-integrate';
export {
  ARTIFACT_HASH_PATTERN,
  ARTIFACT_ID_PATTERN,
  ARTIFACT_REGISTRY_PATH,
  ARTIFACT_REGISTRY_SCHEMA_VERSION,
  ArtifactRegistryError,
  RESERVED_ARTIFACT_IDS,
  applyManagedArtifactEjection,
  computeDiskArtifactHash,
  ejectManagedArtifact,
  extractManagedSection,
  hashArtifactBytes,
  hashArtifactFileSet,
  hashArtifactSymlinkTarget,
  inspectManagedArtifacts,
  isSafeArtifactPath,
  listUnregisteredArtifactFiles,
  parseArtifactRegistry,
  planManagedArtifactEjection,
  readArtifactRegistry,
  readArtifactRegistryFromDisk,
  renderArtifactRegistry,
  upsertArtifactEntry,
  validateManagedArtifactRegistry,
  writeArtifactRegistry,
  writeArtifactRegistryToDisk,
  type ArtifactMode,
  type ArtifactState,
  type ManagedArtifactEntry,
  type ManagedArtifactEjectionPlan,
  type ManagedArtifactInspection,
  type ManagedArtifactInspectionState,
  type ManagedArtifactRegistry,
} from './lib/managed-artifacts';
export {
  SKILLS_PROJECTION_ARTIFACT_ID,
  SKILLS_PROJECTION_PATH,
  SKILLS_PROJECTION_TARGET,
  ensureManagedSkillsProjection,
  type SkillsProjectionResult,
  type SkillsProjectionState,
} from './lib/skills-projection';
export {
  WORKSPACE_INIT_MODULES,
  WORKSPACE_INIT_PROFILES,
  WorkspaceInitError,
  createWorkspaceInitPlan,
  parseRenderServiceProjects,
  parseWorkspaceInitModules,
  renderWorkspaceInitPlan,
  renderWorkspaceInitCompletion,
  renderWorkspaceInitSurvey,
  resolveWorkspaceDocsContract,
  surveyWorkspaceInit,
  type WorkspaceInitErrorKind,
  type WorkspaceInitCommitBatch,
  type WorkspaceInitModule,
  type WorkspaceInitOutputFormat,
  type WorkspaceInitPlan,
  type WorkspaceInitPlanOperation,
  type WorkspaceInitPlanOptions,
  type WorkspaceInitProfile,
  type WorkspaceInitReduction,
  type WorkspaceInitHostReadiness,
  type WorkspaceInitSurvey,
  type WorkspaceInitSurveyProject,
  type WorkspaceDocsContract,
  type RenderServiceProjects,
} from './lib/workspace-init-plan';
export {
  externalSpecifiers,
  serializeRuntimeDependencyReport,
  verifyRuntimeDependencies,
  type RuntimeDependencyFinding,
  type RuntimeDependencyFindingCode,
  type RuntimeDependencyReport,
} from './lib/runtime-verification';
export {
  serializeContainerVerificationReport,
  verifyContainerDefinition,
  type ContainerFinding,
  type ContainerFindingCode,
  type ContainerVerificationReport,
} from './lib/container-verification';
export {
  serializeWorkspaceDependencyReport,
  verifyWorkspaceDependencies,
  type WorkspaceDependencyFinding,
  type WorkspaceDependencyFindingCode,
  type WorkspaceDependencyReport,
} from './lib/workspace-dependency-verification';
export { createWorkspaceInventory } from './lib/workspace-inventory';
export type {
  WorkspaceInventory,
  WorkspaceInventoryContainer,
  WorkspaceInventoryDatabase,
  WorkspaceInventoryDeployment,
  WorkspaceInventoryEvidence,
  WorkspaceInventoryProject,
  WorkspaceInventoryRenderService,
  WorkspaceInventoryService,
} from './lib/workspace-inventory';
export {
  PROJECT_ADOPTION_PLATFORMS,
  PROJECT_ADOPTION_TYPES,
  classifyProjectForAdoption,
  readProjectAdoptionResolutions,
  type ProjectAdoptionClassification,
  type ProjectAdoptionPlatform,
  type ProjectAdoptionResolution,
  type ProjectAdoptionResolutions,
  type ProjectAdoptionType,
} from './lib/project-adoption';
export {
  cappedRangeFix,
  minimumNodeIssue,
  minimumNodeRange,
  nodePinFix,
  nodePinRefusal,
  packageManagerActivation,
  packageManagerMatches,
  readNodeDeclarations,
  runtimePolicyIssue,
  type CappedRangeFix,
  type NodeDeclarations,
  type NodeLine,
  type NodePin,
  type NodePinFix,
  type NodeRuntimePolicy,
  type PackageManagerRuntimePolicy,
  type RuntimeDenyRule,
  type RuntimeFinding,
  type RuntimeFindingCode,
  type RuntimePolicy,
  type RuntimeSeverity,
  type RuntimeState,
} from './lib/runtime-policy';
export {
  RUNTIME_POLICY,
  workspaceRuntimeFindings,
} from './lib/workspace-runtime';
export {
  assessWorkspaceInitHostReadiness,
  assertWorkspaceMutationGitPreflight,
  assertWorkspaceInitPreflight,
  collectWorkspaceInitHostState,
  type WorkspaceInitHostState,
} from './lib/workspace-init-preflight';
export {
  WORKSPACE_INIT_RECOVERY_PATH,
  createWorkspaceInitPostFlushCallback,
  renderWorkspaceInitRecovery,
  type WorkspaceInitPostFlushTask,
} from './lib/workspace-init-execution';
export {
  GENERATOR_AVAILABILITY,
  GeneratorAvailabilityError,
  assertGeneratorAvailable,
  getGeneratorAvailability,
  type GeneratorAvailability,
  type GeneratorAvailabilityStatus,
} from './lib/availability';
export {
  PLAYSTACK_EMISSIONS,
  compatiblePlaystackPackageVersion,
  getPlaystackEmission,
  type EmissionAvailability,
  type EmissionDependencyType,
  type EmissionTier,
  type PlaystackEmission,
} from './lib/emissions';
export {
  ADOPTION_MODULES,
  BUILT_IN_TOPICS,
  DATABASE_ADAPTERS,
  DEFAULT_MEGAMONO_CONFIG,
  MEGAMONO_CONFIG_VERSION,
  SUPPORTED_MEGAMONO_CONFIG_VERSIONS,
  assertSupportedMegamonoConfigVersion,
  getTopicVocabulary,
  isSafeWorkspaceRelativePath,
  megamonoConfigSchema,
  readMegamonoConfig,
  type DatabaseAdapter,
  type MegamonoConfig,
} from './lib/config';
export {
  WEB_STYLING_OPTIONS,
  detectWebStyling,
  isWebStyling,
  type ResolvedWebStyling,
  type WebStyling,
} from './lib/web-styling';
export {
  PACKAGE_MANAGERS,
  isPackageManager,
  lockfileManagers,
  packageManagerAdapter,
  packageManagerExec,
  preferredLockfile,
  type PackageManager,
  type PackageManagerAdapter,
} from './lib/package-manager';
export {
  RENAMED_NATIVEPHP_PACKAGE,
  findRenamedNativePhpPackage,
  type RenamedPackageFinding,
} from './lib/renamed-packages';
export {
  formatDiagnostic,
  hasErrors,
  type Diagnostic,
  type DiagnosticSeverity,
} from './lib/diagnostics';
export {
  parsePackageRegistries,
  renderPackageRegistrySection,
  validatePackageSources,
} from './lib/package-sources';
export {
  generateDocsIndexes,
  getDocumentDirectory,
  getDocumentFileName,
  architectureDependencySchema,
  repositoryContentCollectionSchema,
  repositoryArchitectureSchema,
  repositoryDocumentSchema,
  collectPreviousDocumentSources,
  validatePublicVisibilityReviews,
  validateRepositoryDocs,
  type DocsValidationResult,
  type ArchitectureDependency,
  type RepositoryDocument,
  type RepositoryArchitecture,
  type RepositoryDocumentType,
} from './lib/docs';
export {
  checkWorkspaceStructure,
  analyzeWorkspaceStructure,
} from './lib/structural-check';
export {
  BOUNDARY_CONSTRAINTS,
  DEPENDENCY_KINDS,
  classifyDependency,
  dependencyIdentityKey,
  dependencyFindingIdentitySchema,
  type BoundaryAllowance,
  type DependencyClassification,
  type DependencyFindingIdentity,
  type WarningBaseline,
  type WarningBaselineEntry,
} from './lib/dependency-policy-contract';
export {
  evaluateIdentityBaseline,
  type IdentityBaselineResult,
} from './lib/identity-baseline';
export {
  HEALTH_CHECKS,
  collectHealthGitState,
  HealthConfigurationError,
  HealthGraphError,
  runRepositoryHealth,
  serializeHealthReport,
  type HealthCheck,
  type HealthConfidence,
  type HealthFinding,
  type HealthGitState,
  type HealthSuppressionResult,
  type RepositoryHealthReport,
} from './lib/health';
export {
  HEALTH_ISSUE_LABEL,
  HEALTH_ISSUE_TITLE,
  publishHealthIssue,
  renderHealthIssueBody,
  type HealthIssuePublishResult,
} from './lib/health-issue';
export {
  analyzeRepositoryImport,
  collectImportGitState,
  ImportDecisionError,
  ImportOptionsError,
  ImportPreflightError,
  normalizedImportDestination,
  renderRepositoryImportReport,
  sanitizedImportSource,
  type ImportCollision,
  type ImportDependencyConflict,
  type ImportGitState,
  type ImportHistoryStrategy,
  type ImportIssue,
  type ImportRepositoryRoute,
  type ImportResolutions,
  type ImportVerifyMode,
  type RepositoryImportAnalysis,
  type RepositoryImportAnalysisInput,
  type RepositoryImportOptions,
} from './lib/repository-import';
export {
  assertNoPartialRepositoryImport,
  completedRepositoryImport,
  executeRepositoryImport,
  executeSubtreeRepositoryImport,
  ImportExecutionError,
  readRepositoryImportMarker,
  renderRepositoryImportRecovery,
  runImportCommand,
  type ImportCommandRunner,
  type ImportExecutionCommand,
  type RepositoryImportExecutionResult,
  type RepositoryImportMarker,
} from './lib/repository-import-execution';
export {
  checkProjectPreflights,
  executableIsAvailable,
  PROJECT_PREFLIGHT_METADATA_KEY,
  type ExecutableResolver,
  type ProjectPreflightDiagnostic,
  type ProjectPreflightMetadata,
  type ProjectPreflightTool,
} from './lib/project-preflight';
export {
  DOCS_LAYOUTS,
  docsLayoutPattern,
  documentProject,
  initialDocsLayout,
  projectDocumentDirectory,
  projectDocumentName,
  projectDocumentPath,
  resolveDocsLayout,
  type DocsLayout,
  type ProjectDocumentLocation,
  type ProjectDocumentType,
} from './lib/docs-layout';
export {
  applyDocsRelayout,
  docsLayoutDecisions,
  planDocsRelayout,
  type DocsLayoutDecision,
  type RelayoutPlan,
} from './lib/docs-relayout';
export {
  findExpiredReports,
  planDocumentArchive,
  type ArchivePlan,
  type ArchiveRequest,
} from './lib/docs-lifecycle';
export {
  MANAGED_SKILL_NAMES,
  applyManagedSkillTemplates,
  ejectManagedSkill,
  evaluateManagedSkillDiscovery,
  hashManagedSkillFiles,
  inspectManagedSkills,
  loadManagedSkillTemplates,
  readPluginVersion,
  validateInstalledSkills,
  type ManagedSkillHealthState,
  type ManagedSkillInstallResult,
  type ManagedSkillInstallState,
  type ManagedSkillName,
  type ManagedSkillProvenance,
  type ManagedSkillsHealthState,
  type ManagedSkillTemplate,
} from './lib/managed-skills';
export {
  AGENT_TOOLS,
  inspectAgentDiscovery,
  type AgentDiscoveryCode,
  type AgentDiscoveryFinding,
  type AgentSkillDirectory,
  type AgentTool,
} from './lib/agent-discovery';
export { megamonoEslintPlugin } from './eslint/plugin';
export {
  checkExtensionRuntimeBoundary,
  extensionRuntimeEntriesSchema,
} from './lib/extension-runtime';
export type { ExtensionRuntimeReport } from './lib/structural-check';
export {
  inspectWorkspaceDependencies,
  type WorkspaceDependencyInspection,
  type SingletonInspection,
} from './lib/workspace-dependency-health';
export { tidyGenerator } from './generators/tidy/tidy';
export type { TidyGeneratorSchema } from './generators/tidy/schema';
export type {
  TidyChange,
  TidyDecisionItem,
  TidyItem,
  TidyReport,
  TidySafeItem,
  TidyStatus,
  TidySummary,
} from './lib/tidy-engine/types';
