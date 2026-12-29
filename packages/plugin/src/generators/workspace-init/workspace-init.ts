import { minVersion, valid } from 'semver';
import { newWorkspaceDocsLayout } from '../../lib/docs-layout-init';
import { designHandoffFiles } from '../../lib/docs-design';
import {
  appendEslintFlatConfig,
  eslintConfigExport,
  findEslintFlatConfig,
  hasMegamonoEslintConfig,
  prependEslintFlatConfig,
  prependEslintImports,
  locateEslintFlatConfig,
  registersOwnNxPlugin,
  wrapEslintBoundaryAllowances,
  hasBoundaryAllowanceEslintActivation,
} from '../../lib/eslint-flat-config';
import {
  missingNxEslintPackages,
  NEW_ESLINT_CONFIG,
} from '../../lib/eslint-setup';
import {
  addDependenciesToPackageJson,
  addProjectConfiguration,
  createProjectGraphAsync,
  formatFiles,
  getProjects,
  logger,
  runTasksInSerial,
  updateProjectConfiguration,
  readJson,
  updateJson,
  type GeneratorCallback,
  type ProjectGraph,
  type Tree,
} from '@nx/devkit';
import { prompt } from 'enquirer';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import {
  ADOPTION_STRUCTURAL_RULES,
  DEFAULT_MEGAMONO_CONFIG,
  assertSupportedMegamonoConfigVersion,
  isSafeWorkspaceRelativePath,
  megamonoConfigSchema,
} from '../../lib/config';
import { detectWebStyling } from '../../lib/web-styling';
import { planInferenceYalc } from '../../lib/inference-yalc';
import { checkWorkspaceStructure } from '../../lib/structural-check';
import {
  applyManagedSkillTemplates,
  readPluginVersion,
  type ManagedSkillInstallResult,
} from '../../lib/managed-skills';
import {
  ARTIFACT_REGISTRY_PATH,
  extractManagedSection,
  hashArtifactBytes,
  hashManagedText,
  installedArtifactHash,
  keepLineEndings,
  ejectCommand,
  lostMarkersMessage,
  usesCrlf,
  readArtifactRegistry,
  replaceManagedSection,
  upsertArtifactEntry,
  writeArtifactRegistry,
  type ArtifactMode,
  type ManagedArtifactEntry,
} from '../../lib/managed-artifacts';
import type { WorkspaceInitGeneratorSchema } from './schema';
import {
  WORKSPACE_INIT_MODULES,
  WorkspaceInitError,
  createWorkspaceInitPlan,
  parseRenderServiceProjects,
  type RenderServiceProjects,
  parseWorkspaceInitModules,
  renderWorkspaceInitCompletion,
  renderWorkspaceInitPlan,
  renderWorkspaceInitSurvey,
  resolveWorkspaceDocsContract,
  surveyWorkspaceInit,
  type WorkspaceInitModule,
  docsTypePaths,
} from '../../lib/workspace-init-plan';
import { inferAppTypeTags } from '../../lib/app-type';
import {
  classifyProjectForAdoption,
  readProjectAdoptionResolutions,
  treeFiles,
} from '../../lib/project-adoption';
import {
  assessWorkspaceInitHostReadiness,
  assertWorkspaceInitPreflight,
  collectWorkspaceInitHostState,
} from '../../lib/workspace-init-preflight';
import { createWorkspaceInitPostFlushCallback } from '../../lib/workspace-init-execution';
import {
  ensureManagedSkillsProjection,
  SKILLS_PROJECTION_PATH,
  skillsProjectionIsMissing,
} from '../../lib/skills-projection';
import { encodingProblem, isReadable } from '../../lib/readable-text';
import { leadsOutside } from '../../lib/workspace-links';
import { nxWorkspaceCapabilities } from '../../lib/workspace-compatibility';
import { RUNTIME_POLICY } from '../../lib/workspace-runtime';
import {
  applyDocsAdoptionMap,
  readDocsAdoptionMap,
} from '../../lib/docs-adoption';
import {
  parsePackageRegistries,
  renderPackageRegistrySection,
} from '../../lib/package-sources';
import {
  agentNxInTree,
  lockfileManagers,
  packageManagerAdapter,
  type PackageManager,
} from '../../lib/package-manager';
import { workspaceInitDependencyAssessments } from '../../lib/dependency-compatibility';
import { wireExpoValidation } from '../../lib/expo-validation';
import { readAgentsContext } from '../../lib/agents/context';
import {
  AGENTS_SECTIONS,
  applyAgentsSections,
  renderAgentsSections,
} from '../../lib/agents/sections';
import { editedSectionMessage, noteProblem } from '../../lib/agents/freshness';
import { planNotes, withNoteEntries } from '../../lib/agents/note-files';
import { showAgentsMap, writeNoteFiles } from '../../lib/agents/generator';
import { runOnCopy } from '../../lib/tree-copy';
import { refreshAgentsSectionsAfterSetup } from '../../lib/agents/refresh';
import { AGENTS_PATH } from '../../lib/agents/types';
import { projectsForAgents, workspaceFilesInTree } from '../../lib/agents/tree';

const compatibility = JSON.parse(
  readFileSync(join(__dirname, '../../../compatibility.json'), 'utf8'),
) as {
  packageManagers: Record<PackageManager, string>;
};

/** These write to the workspace, so none is cached or runs beside others. */
function writingTarget(tree: Tree, executor: string) {
  return {
    executor,
    cache: false,
    ...(nxWorkspaceCapabilities(tree).targetParallelism
      ? { parallelism: false }
      : {}),
  };
}

const importTarget = (tree: Tree) =>
  writingTarget(tree, '@megamono/plugin:import');
const tidyTarget = (tree: Tree) => writingTarget(tree, '@megamono/plugin:tidy');
const agentsTarget = (tree: Tree) =>
  writingTarget(tree, '@megamono/plugin:agents-sync');

const packagePolicyInputs = [
  ...(['npm', 'pnpm', 'yarn', 'bun'] as const).flatMap((manager) =>
    packageManagerAdapter(manager).lockfiles.map(
      (file) => `{workspaceRoot}/${file}`,
    ),
  ),
  '{workspaceRoot}/pnpm-workspace.yaml',
  '{workspaceRoot}/.npmrc',
  '{workspaceRoot}/.yarnrc.yml',
  '{workspaceRoot}/yalc.lock',
];

const healthTarget = {
  executor: '@megamono/plugin:health',
  cache: false,
  inputs: [
    '{workspaceRoot}/megamono.json',
    '{workspaceRoot}/.megamono/artifacts.json',
    '{workspaceRoot}/package.json',
    '{workspaceRoot}/package-lock.json',
    '{workspaceRoot}/pnpm-lock.yaml',
    '{workspaceRoot}/yarn.lock',
    '{workspaceRoot}/bun.lock',
    '{workspaceRoot}/bun.lockb',
    '{workspaceRoot}/nx.json',
    '{workspaceRoot}/docs/**/*.md',
    '{workspaceRoot}/**/package.json',
    '{workspaceRoot}/**/app.json',
    '{workspaceRoot}/**/Cargo.toml',
    '{workspaceRoot}/**/Package.swift',
    '{workspaceRoot}/**/wrangler.jsonc',
    '{workspaceRoot}/**/wrangler.json',
    '{workspaceRoot}/**/wrangler.toml',
    '{workspaceRoot}/**/.megamono-integration.json',
    '{workspaceRoot}/.agents/skills/**/*',
  ],
  outputs: ['{workspaceRoot}/.megamono/health.json'],
};

const verifyRuntimeTarget = {
  executor: '@megamono/plugin:verify-runtime',
  cache: false,
};

function ensureCheckInputs(tree: Tree): void {
  const project = getProjects(tree).get('megamono');
  const current = project?.targets?.check;
  if (!project || current?.executor !== '@megamono/plugin:check') return;
  const inputs = [
    ...new Set([...(current.inputs ?? ['default']), ...packagePolicyInputs]),
  ];
  // Keep custom targets, executor options, and existing input definitions intact.
  // CI selects a stricter package-source profile even without an explicit flag.
  if (
    !inputs.some(
      (input) =>
        typeof input === 'object' && 'env' in input && input.env === 'CI',
    )
  )
    inputs.push({ env: 'CI' });
  updateProjectConfiguration(tree, 'megamono', {
    ...project,
    targets: {
      ...project.targets,
      check: { ...current, inputs, cache: false },
    },
  });
}

const verifyDependenciesTarget = {
  executor: '@megamono/plugin:verify-workspace-dependencies',
  cache: false,
};

const verifyContainerTarget = {
  executor: '@megamono/plugin:verify-container',
  cache: false,
};

const IGNORE_SECTION_START = '# megamono ignore entries start';
const IGNORE_SECTION_END = '# megamono ignore entries end';
const REGISTRY_SECTION_START = '# megamono package registries start';
const REGISTRY_SECTION_END = '# megamono package registries end';
const ESLINT_IMPORTS_START = '// megamono eslint imports start';
const ESLINT_IMPORTS_END = '// megamono eslint imports end';
const ESLINT_RULES_START = '  // megamono eslint rules start';
const ESLINT_RULES_END = '  // megamono eslint rules end';
const LEGACY_ESLINT_IMPORTS_MARKER = '// megamono eslint imports';
const LEGACY_ESLINT_RULES_MARKER = '// megamono eslint rules';
const ESLINT_IMPORTS_BODY = `
import megamonoConfig from './megamono.json' with { type: 'json' };
import megamonoPlugin from '@megamono/plugin/eslint';
`;
const ESLINT_REQUIRES_BODY = `
const megamonoConfig = require('./megamono.json');
const megamonoPlugin = require('@megamono/plugin/eslint');
`;
const ESLINT_RULES_BODY = `
  megamonoPlugin.createConfig(megamonoConfig),
`;
const SUPPORTED_PLATFORMS = new Set([
  'web',
  'node',
  'worker',
  'mobile',
  'apple',
  'android',
  'rust',
  'php',
  'extension',
]);
const SUPPORTED_SERVICES = new Set([
  'postgres',
  'redis',
  'clickhouse',
  'typesense',
]);

function inferenceDependencyVersion(
  tree: Tree,
  name: string,
  version: string,
): string {
  const localAddress = `file:.yalc/${name}`;
  try {
    const rootManifest = JSON.parse(
      tree.read('package.json', 'utf8') ?? '{}',
    ) as {
      devDependencies?: Record<string, unknown>;
    };
    if (rootManifest.devDependencies?.[name] !== localAddress) return version;
    const localManifest = JSON.parse(
      tree.read(`.yalc/${name}/package.json`, 'utf8') ?? '{}',
    ) as { name?: unknown; version?: unknown };
    return localManifest.name === name && localManifest.version === version
      ? localAddress
      : version;
  } catch {
    return version;
  }
}

function canPrompt(options: WorkspaceInitGeneratorSchema): boolean {
  return (
    options.interactive !== false &&
    process.stdin.isTTY === true &&
    process.stdout.isTTY === true
  );
}

async function promptForModules(): Promise<string> {
  const response = await prompt<{ modules: string[] }>({
    type: 'multiselect',
    name: 'modules',
    message: 'Which Megamono modules should this workspace adopt?',
    choices: WORKSPACE_INIT_MODULES.map((module) => ({
      name: module,
      message: module,
    })),
    validate: (value) =>
      Array.isArray(value) && value.length > 0
        ? true
        : 'Select at least one module.',
  });
  return response.modules.join(',');
}

async function promptForDefaultPlatform(): Promise<
  NonNullable<WorkspaceInitGeneratorSchema['defaultPlatform']>
> {
  const response = await prompt<{
    platform: NonNullable<WorkspaceInitGeneratorSchema['defaultPlatform']>;
  }>({
    type: 'select',
    name: 'platform',
    message: 'Which platform should untagged existing applications use?',
    choices: [...SUPPORTED_PLATFORMS].sort(),
  });
  return response.platform;
}

async function promptForConfirmation(): Promise<boolean> {
  const response = await prompt<{ confirmed: boolean }>({
    type: 'confirm',
    name: 'confirmed',
    message: 'Apply this workspace initialization plan?',
    initial: false,
  });
  return response.confirmed;
}

interface FileArtifactRegistration {
  readonly id: string;
  readonly module: string;
  readonly mode: ArtifactMode;
  readonly target: string;
  readonly ejectable: boolean;
  readonly templateContent?: string;
  readonly startDelimiter?: string;
  readonly endDelimiter?: string;
  readonly claimExisting?: boolean;
  readonly allowManagedUpdate?: boolean;
}

function artifactEntry(
  tree: Tree,
  id: string,
): ManagedArtifactEntry | undefined {
  return readArtifactRegistry(tree).artifacts.find(
    (artifact) => artifact.id === id,
  );
}

function artifactIsEjected(tree: Tree, id: string): boolean {
  return artifactEntry(tree, id)?.state === 'ejected';
}

/** What to say when someone edited a file, so that an update skips it. */
function modifiedMessage(
  tree: Tree,
  artifact: Pick<ManagedArtifactEntry, 'id' | 'mode' | 'target' | 'ejectable'>,
): string {
  const { id, mode, target } = artifact;
  const what = mode === 'managed-section' ? `its ${target} section` : target;
  const eject = ejectCommand(artifact, agentNxInTree(tree));
  return `Megamono artifact ${id} is modified; left ${what} unchanged. ${eject ? `To make it yours, run ${eject}.` : 'Restore it from Git.'}`;
}

function managedArtifactCanUpdate(
  tree: Tree,
  id: string,
  target: string,
  allowMissing = false,
): boolean {
  const current = artifactEntry(tree, id);
  if (!current) return !tree.exists(target);
  if (current.state === 'ejected' || current.mode !== 'managed') return false;
  if (!tree.exists(target)) return allowMissing;
  return (
    installedArtifactHash({ ...current, target }, (path) => tree.read(path)) ===
    current.installedHash
  );
}

function applyManagedFileTemplate(
  tree: Tree,
  id: string,
  target: string,
  template: string,
  allowMissing = false,
): boolean {
  if (!managedArtifactCanUpdate(tree, id, target, allowMissing)) {
    const current = artifactEntry(tree, id);
    if (!current)
      logger.warn(
        `${target} isn't one of Megamono's files, so Megamono left it unchanged.`,
      );
    else if (current.state !== 'ejected')
      logger.warn(modifiedMessage(tree, current));
    return false;
  }
  const source = tree.read(target, 'utf8');
  const updated = keepLineEndings(source, template);
  if (source !== updated) tree.write(target, updated);
  return true;
}

function applyManagedSectionTemplate(
  tree: Tree,
  id: string,
  target: string,
  template: string,
  startDelimiter: string,
  endDelimiter: string,
): boolean {
  const current = artifactEntry(tree, id);
  if (current?.state === 'ejected') return false;
  const source = tree.read(target, 'utf8') ?? '';
  const newline = usesCrlf(source) ? '\r\n' : '\n';
  const body = template.replaceAll('\n', newline);
  const section = extractManagedSection(source, startDelimiter, endDelimiter);
  if (!current) {
    if (section !== undefined) {
      logger.warn(
        `${target} contains unregistered Megamono delimiters; left it unchanged.`,
      );
      return false;
    }
    const separator =
      source.length === 0 || source.endsWith('\n') ? '' : newline;
    tree.write(
      target,
      `${source}${separator}${startDelimiter}${body}${endDelimiter}${newline}`,
    );
    return true;
  }
  if (
    section === undefined ||
    hashManagedText(section) !== current.installedHash
  ) {
    const nx = agentNxInTree(tree);
    logger.warn(
      section === undefined
        ? lostMarkersMessage(
            {
              id,
              target,
              startDelimiter,
              endDelimiter,
              ejectable: current.ejectable,
            },
            nx,
          )
        : modifiedMessage(tree, current),
    );
    return false;
  }
  const updated = replaceManagedSection(
    source,
    startDelimiter,
    endDelimiter,
    body,
  );
  if (updated !== source) tree.write(target, updated);
  return true;
}

function registerFileArtifact(
  tree: Tree,
  registration: FileArtifactRegistration,
  sourceVersion: string,
): void {
  const source = tree.read(registration.target, 'utf8');
  if (source === null) return;
  const registry = readArtifactRegistry(tree);
  const current = registry.artifacts.find(({ id }) => id === registration.id);
  if (current?.state === 'ejected' || current?.mode === 'seeded') return;
  const ownedContent =
    registration.mode === 'managed-section'
      ? extractManagedSection(
          source,
          registration.startDelimiter ?? '',
          registration.endDelimiter ?? '',
        )
      : source;
  if (ownedContent === undefined) return;
  const installedHash = hashManagedText(ownedContent);
  const templateHash = hashManagedText(
    registration.templateContent ?? ownedContent,
  );
  if (
    current &&
    current.installedHash !== installedHash &&
    current.installedHash !== hashArtifactBytes(ownedContent) &&
    !registration.allowManagedUpdate
  ) {
    logger.warn(modifiedMessage(tree, registration));
    return;
  }
  if (!current && !registration.claimExisting) {
    logger.warn(
      `${registration.target} is repository-owned and was not added to the Megamono artifact registry.`,
    );
    return;
  }
  const state =
    registration.mode === 'seeded'
      ? 'seeded'
      : registration.mode === 'derived'
        ? 'derived'
        : 'managed';
  writeArtifactRegistry(
    tree,
    upsertArtifactEntry(registry, {
      id: registration.id,
      module: registration.module,
      mode: registration.mode,
      target: registration.target,
      sourceVersion,
      templateHash,
      installedHash,
      state,
      ejectable: registration.ejectable,
      ...(registration.mode === 'managed-section'
        ? {
            startDelimiter: registration.startDelimiter,
            endDelimiter: registration.endDelimiter,
          }
        : {}),
    }),
  );
}

function ensureImportTarget(tree: Tree): boolean {
  const project = getProjects(tree).get('megamono');
  if (!project) {
    throw new Error(
      'Workspace initialization is incomplete; missing the megamono project.',
    );
  }
  const current = project.targets?.import;
  const expected = importTarget(tree);
  if (current) {
    if (JSON.stringify(current) !== JSON.stringify(expected)) {
      throw new Error(
        'megamono:import already exists with a different configuration.',
      );
    }
    return false;
  }
  updateProjectConfiguration(tree, 'megamono', {
    ...project,
    targets: { ...project.targets, import: expected },
  });
  return true;
}

/** Adds each target, unless the repository has its own with that name. */
function ensureTidyAndAgentsTargets(tree: Tree): void {
  const project = getProjects(tree).get('megamono');
  if (!project || (project.targets?.tidy && project.targets.agents)) return;
  updateProjectConfiguration(tree, 'megamono', {
    ...project,
    targets: {
      ...project.targets,
      tidy: project.targets?.tidy ?? tidyTarget(tree),
      agents: project.targets?.agents ?? agentsTarget(tree),
    },
  });
}

function ensureVerifyRuntimeTarget(tree: Tree): boolean {
  const project = getProjects(tree).get('megamono');
  if (!project) {
    throw new Error(
      'Workspace initialization is incomplete; missing the megamono project.',
    );
  }
  const current = project.targets?.['verify-runtime'];
  if (current) {
    if (JSON.stringify(current) !== JSON.stringify(verifyRuntimeTarget)) {
      throw new Error(
        'megamono:verify-runtime already exists with a different configuration.',
      );
    }
    return false;
  }
  updateProjectConfiguration(tree, 'megamono', {
    ...project,
    targets: {
      ...project.targets,
      'verify-runtime': verifyRuntimeTarget,
    },
  });
  return true;
}

function ensureVerifyDependenciesTarget(tree: Tree): boolean {
  const project = getProjects(tree).get('megamono');
  if (!project) {
    throw new Error(
      'Workspace initialization is incomplete; missing the megamono project.',
    );
  }
  const current = project.targets?.['verify-dependencies'];
  if (current) {
    if (JSON.stringify(current) !== JSON.stringify(verifyDependenciesTarget)) {
      throw new Error(
        'megamono:verify-dependencies already exists with a different configuration.',
      );
    }
    return false;
  }
  updateProjectConfiguration(tree, 'megamono', {
    ...project,
    targets: {
      ...project.targets,
      'verify-dependencies': verifyDependenciesTarget,
    },
  });
  return true;
}

function ensureVerifyContainerTarget(tree: Tree): boolean {
  const project = getProjects(tree).get('megamono');
  if (!project) {
    throw new Error(
      'Workspace initialization is incomplete; missing the megamono project.',
    );
  }
  const current = project.targets?.['verify-container'];
  if (current) {
    if (JSON.stringify(current) !== JSON.stringify(verifyContainerTarget)) {
      throw new Error(
        'megamono:verify-container already exists with a different configuration.',
      );
    }
    return false;
  }
  updateProjectConfiguration(tree, 'megamono', {
    ...project,
    targets: {
      ...project.targets,
      'verify-container': verifyContainerTarget,
    },
  });
  return true;
}

function ensureHealthTarget(tree: Tree): boolean {
  const project = getProjects(tree).get('megamono');
  if (!project) {
    throw new Error(
      'Workspace initialization is incomplete; missing the megamono project.',
    );
  }
  const current = project.targets?.health;
  if (current) {
    if (JSON.stringify(current) !== JSON.stringify(healthTarget)) {
      throw new Error(
        'megamono:health already exists with a different configuration.',
      );
    }
    return false;
  }
  updateProjectConfiguration(tree, 'megamono', {
    ...project,
    targets: { ...project.targets, health: healthTarget },
  });
  return true;
}

function logManagedSkills(results: readonly ManagedSkillInstallResult[]): void {
  for (const result of results) {
    if (result.state === 'installed' || result.state === 'updated') {
      logger.info(`Megamono skill ${result.name}: ${result.reason}.`);
    } else if (
      result.state === 'modified' ||
      result.state === 'unmanaged' ||
      result.state === 'invalid-provenance'
    ) {
      logger.warn(
        `Megamono skill ${result.name}: ${result.reason}; unchanged.`,
      );
    }
  }
}

function linkSkillsCallback(
  workspaceRoot: string,
  pluginVersion: string,
  allowRecreate: boolean,
): GeneratorCallback {
  return () => {
    const result = ensureManagedSkillsProjection(workspaceRoot, pluginVersion, {
      allowRecreate,
    });
    if (
      result.state === 'conflict' ||
      result.state === 'missing' ||
      result.state === 'unmanaged'
    ) {
      logger.warn(`Megamono skills projection: ${result.reason}; unchanged.`);
    }
  };
}

function renderContentCollectionsConfig(docsRoot: string): string {
  return `import { defineCollection, defineConfig } from '@content-collections/core';
import { repositoryContentCollectionSchema } from '@megamono/plugin';

const repoDocs = defineCollection({
  name: 'repoDocs',
  directory: ${JSON.stringify(docsRoot)},
  include: [
    'specs/**/*.md',
    'plans/**/*.md',
    'decisions/**/*.md',
    'audits/**/*.md',
    'research/**/*.md',
    'reports/**/*.md',
  ],
  exclude: ['**/README.md', '**/OVERVIEW.md', '**/INDEX.md'],
  schema: repositoryContentCollectionSchema,
});

const archivedDocs = defineCollection({
  name: 'archivedDocs',
  directory: ${JSON.stringify(`${docsRoot}/archives`)},
  include: ['**/*.md'],
  exclude: ['**/INDEX.md'],
  schema: repositoryContentCollectionSchema,
});

export default defineConfig({ content: [repoDocs, archivedDocs] });
`;
}

function renderHealthWorkflow(
  cadence: 'weekly' | 'daily',
  target: 'megamono:health' | 'megamono-docs:health',
  packageManager: PackageManager,
  toolchain: WorkflowToolchain,
): string {
  const cron = cadence === 'daily' ? '17 9 * * *' : '17 9 * * 1';
  const packageManagerSetup = renderPackageManagerSetup(
    packageManager,
    toolchain,
  );
  const adapter = packageManagerAdapter(packageManager);
  const install = frozenInstall(packageManager, toolchain);
  const nx = adapter.nx;
  return `name: Megamono repository health

on:
  schedule:
    - cron: '${cron}'
  workflow_dispatch:

permissions:
  contents: read
  issues: write

jobs:
  health:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v7
        with:
          fetch-depth: 0
${packageManagerSetup}
      - run: ${install}
      - run: ${nx} run ${target}
      - uses: actions/github-script@v8
        with:
          script: |
            const fs = require('node:fs');
            const { publishHealthIssue } = require('@megamono/plugin');
            const report = JSON.parse(fs.readFileSync('.megamono/health.json', 'utf8'));
            await publishHealthIssue({ github, context, core, report });
`;
}

interface WorkflowToolchain {
  readonly node: string;
  readonly packageManagerVersion?: string;
}

interface ReleaseProject {
  readonly name: string;
  readonly packageName: string;
  /** Publish candidates in order: an explicit build output, then the project root. */
  readonly directories: readonly string[];
}

function releaseProjects(tree: Tree): readonly ReleaseProject[] {
  return [...getProjects(tree).entries()]
    .flatMap(([name, project]) => {
      const manifestPath =
        project.root === '.' ? 'package.json' : `${project.root}/package.json`;
      let manifest: { name?: unknown; private?: unknown };
      try {
        manifest = JSON.parse(tree.read(manifestPath, 'utf8') ?? '{}');
      } catch {
        return [];
      }
      if (
        project.projectType !== 'library' ||
        typeof manifest.name !== 'string' ||
        manifest.private === true
      ) {
        return [];
      }
      // Inferred (@nx/js/typescript) and TS-solution builds keep the manifest
      // at the project root and emit into it; only an explicit output that
      // receives its own package.json is published from the output path.
      const configuredOutput = project.targets?.build?.options?.outputPath;
      const directories = [
        ...(typeof configuredOutput === 'string' &&
        configuredOutput.replace(/\/+$/, '') !== project.root
          ? [configuredOutput.replace(/\/+$/, '')]
          : []),
        project.root,
      ];
      return [{ name, packageName: manifest.name, directories }];
    })
    .sort((left, right) => left.name.localeCompare(right.name));
}

function renderYalcPublisher(
  projects: readonly ReleaseProject[],
  packageManager: PackageManager,
): string {
  const managerArgs: Readonly<Record<PackageManager, readonly string[]>> = {
    npm: ['exec', 'nx', '--', 'run-many', '-t', 'build', '-p'],
    pnpm: ['exec', 'nx', 'run-many', '-t', 'build', '-p'],
    yarn: ['nx', 'run-many', '-t', 'build', '-p'],
    bun: ['x', 'nx', 'run-many', '-t', 'build', '-p'],
  };
  return `#!/usr/bin/env node

import { spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const packageManager = process.platform === 'win32' ? '${packageManager}.cmd' : '${packageManager}';
const yalc = process.platform === 'win32' ? 'yalc.cmd' : 'yalc';
const projects = ${JSON.stringify(projects, null, 2)};

function run(command, args, cwd = root) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd,
      env: { ...process.env, NX_DAEMON: 'false' },
      shell: false,
      stdio: 'inherit',
    });
    child.once('error', (error) => reject(new Error(\`Unable to run \${command}: \${error.message}\`)));
    child.once('exit', (code, signal) => {
      if (code === 0) return resolve();
      reject(new Error(\`\${command} \${args.join(' ')} \${code === null ? \`stopped after signal \${signal ?? 'unknown'}\` : \`exited with code \${code}\`}\`));
    });
  });
}

try {
  await run(yalc, ['--version']);
  await run(packageManager, [...${JSON.stringify(managerArgs[packageManager])}, ...projects.map(({ name }) => name), '--output-style=static']);
  for (const { name, packageName, directories } of projects) {
    // Publish from the first candidate holding this package's own manifest.
    let selected;
    for (const candidate of directories) {
      try {
        const manifest = JSON.parse(await readFile(join(root, candidate, 'package.json'), 'utf8'));
        if (manifest.name === packageName && manifest.private !== true) {
          selected = candidate;
          break;
        }
      } catch {
        // Try the next candidate.
      }
    }
    if (!selected) throw new Error(\`No publishable package.json for \${packageName} in \${directories.join(' or ')} after building \${name}.\`);
    process.stdout.write(\`\\nPublishing \${name} from \${selected} to yalc...\\n\`);
    await run(yalc, ['publish'], join(root, selected));
  }
} catch (error) {
  process.stderr.write(\`\${error instanceof Error ? error.message : String(error)}\\n\`);
  process.exitCode = 1;
}
`;
}

/**
 * Registry auth for the generated release workflow. `nx release publish` runs
 * `npm publish` for npm and Yarn (Classic and Berry), `pnpm publish` for pnpm
 * and `bun publish` for Bun, so a token in the runner's user `.npmrc` reaches
 * every manager; Yarn Berry's own commands and Bun additionally read the
 * environment variables exported here.
 */
const RELEASE_TOKEN_ENVIRONMENT: Readonly<
  Record<PackageManager, readonly string[]>
> = {
  npm: [],
  pnpm: [],
  yarn: ['YARN_NPM_AUTH_TOKEN'],
  bun: ['NPM_CONFIG_TOKEN'],
};

function renderReleaseWorkflow(
  projects: readonly ReleaseProject[],
  packageManager: PackageManager,
  toolchain: WorkflowToolchain,
): string {
  const packageManagerSetup = renderPackageManagerSetup(
    packageManager,
    toolchain,
  );
  const adapter = packageManagerAdapter(packageManager);
  const install = frozenInstall(packageManager, toolchain);
  const nx = adapter.nx;
  const projectSelection = projects.map(({ name }) => name).join(',');
  const tokenExports = RELEASE_TOKEN_ENVIRONMENT[packageManager]
    .map((name) => `\n            echo "${name}=$NPM_TOKEN" >> "$GITHUB_ENV"`)
    .join('');
  const bunNote =
    packageManager === 'bun'
      ? `
#   bun publish cannot use trusted publishing; Nx 23 retries an unauthenticated bun publish with
#   npm publish, older Nx versions need NPM_TOKEN.`
      : '';
  return `name: Megamono package release

# Megamono artifact release.workflow (.megamono/artifacts.json): plugin upgrades replace this file while
# it is unmodified. Run workspace-eject before editing it.
#
# Run it from Actions -> "Megamono package release" -> Run workflow. Leave "dry_run" on to rehearse.
#   - publish-current: publish the versions already in package.json. Use it for a first release and
#     to retry a bump-and-publish run whose publish step failed.
#   - bump-and-publish: \`nx release version\` with a commit and tags, push them, then publish.
#
# Registry credentials, whichever is available:
#   - npm trusted publishing (preferred): on npmjs.com, each package -> Settings -> Trusted publishing
#     -> GitHub Actions, this repository, workflow megamono-release.yml, environment npm-next. npm
#     offers it only once a package exists, so a first publish needs a token. Provenance is added
#     automatically when the repository is public.
#   - NPM_TOKEN: a granular npm token with publish rights, stored as a secret on the npm-next
#     environment or the repository. Remove it once trusted publishing works.${bunNote}

on:
  workflow_dispatch:
    inputs:
      mode:
        description: publish-current, or bump-and-publish
        required: true
        default: publish-current
        type: choice
        options:
          - publish-current
          - bump-and-publish
      specifier:
        description: 'bump-and-publish only: semver keyword or exact version'
        required: true
        default: prerelease
        type: string
      preid:
        description: 'bump-and-publish only: prerelease identifier'
        required: true
        default: next
        type: string
      dist_tag:
        description: npm dist-tag
        required: true
        default: next
        type: string
      dry_run:
        description: Rehearse without pushing or publishing
        required: true
        default: true
        type: boolean

permissions:
  contents: write
  id-token: write

concurrency:
  group: megamono-release
  cancel-in-progress: false

# Inputs reach scripts only through the environment, never interpolated into \`run\`.
env:
  MODE: \${{ inputs.mode }}
  SPECIFIER: \${{ inputs.specifier }}
  PREID: \${{ inputs.preid }}
  DIST_TAG: \${{ inputs.dist_tag }}
  DRY_RUN: \${{ inputs.dry_run }}

jobs:
  release:
    runs-on: ubuntu-latest
    environment: npm-next
    steps:
      - uses: actions/checkout@v7
        with:
          fetch-depth: 0
${packageManagerSetup}
      - run: ${install}
      - run: ${nx} run-many -t lint test -p ${projectSelection} --output-style=static
      - name: Set the git identity for the release commit and tags
        run: |
          git config user.name 'github-actions[bot]'
          git config user.email '41898282+github-actions[bot]@users.noreply.github.com'
      - name: Version packages
        if: \${{ inputs.mode == 'bump-and-publish' }}
        run: |
          if [ "$GITHUB_REF_TYPE" != branch ]; then
            echo "bump-and-publish pushes a release commit, so run it from a branch, not $GITHUB_REF_TYPE $GITHUB_REF_NAME." >&2
            exit 1
          fi
          flags=(--git-commit --git-tag)
          if [ "$DRY_RUN" = true ]; then flags+=(--dry-run); fi
          ${nx} release version "$SPECIFIER" --preid "$PREID" "\${flags[@]}"
      - run: ${nx} run-many -t build -p ${projectSelection} --output-style=static
      # Pushed before publishing, so a failed publish can be retried with publish-current.
      - name: Push the release commit and tags
        if: \${{ inputs.mode == 'bump-and-publish' && !inputs.dry_run }}
        run: git push --follow-tags origin "HEAD:refs/heads/$GITHUB_REF_NAME"
      - name: Configure registry credentials
        env:
          NPM_TOKEN: \${{ secrets.NPM_TOKEN }}
        run: |
          if [ -n "$NPM_TOKEN" ]; then
            echo "//registry.npmjs.org/:_authToken=$NPM_TOKEN" >> "$HOME/.npmrc"${tokenExports}
            echo 'Publishing with NPM_TOKEN.'
          else
            echo 'No NPM_TOKEN: publishing through npm trusted publishing.'
          fi
          # Trusted publishing needs npm 11.5.1 or newer.
          if ! node -e 'const [major, minor, patch] = process.argv[1].split(".").map(Number); process.exit(major > 11 || (major === 11 && (minor > 5 || (minor === 5 && patch >= 1))) ? 0 : 1)' "$(npm --version)"; then
            npm install --global npm@^11.5.1
          fi
      - name: Publish packages
        run: |
          flags=(--tag "$DIST_TAG")
          if [ "$DRY_RUN" = true ]; then flags+=(--dry-run); fi
          ${nx} release publish "\${flags[@]}"
`;
}

function workflowToolchain(
  tree: Tree,
  packageManager: PackageManager,
): WorkflowToolchain {
  let manifest: {
    packageManager?: unknown;
    engines?: { node?: unknown };
  } = {};
  try {
    manifest = JSON.parse(tree.read('package.json', 'utf8') ?? '{}');
  } catch {
    // Preflight owns the structured invalid-manifest diagnostic.
  }
  const configuredNode =
    tree.read('.node-version', 'utf8')?.trim() ||
    tree.read('.nvmrc', 'utf8')?.trim() ||
    (typeof manifest.engines?.node === 'string'
      ? manifest.engines.node
      : undefined);
  const nxMajor = nxWorkspaceCapabilities(tree).major;
  // A major, so CI takes its newest patch. Older Nx stays on the oldest line
  // that still gets security fixes.
  const defaultNode =
    RUNTIME_POLICY.node[nxMajor >= 23 ? 'recommended' : 'minimum'].split(
      '.',
    )[0];
  const declaredManager =
    typeof manifest.packageManager === 'string'
      ? manifest.packageManager.split('@')[1]
      : undefined;
  const inferredYarnVersion =
    packageManager === 'yarn' &&
    /(?:^|\n)# yarn lockfile v1(?:\n|$)/.test(
      tree.read('yarn.lock', 'utf8') ?? '',
    )
      ? '1.22.22'
      : undefined;
  return {
    node: configuredNode ?? defaultNode,
    packageManagerVersion:
      declaredManager ??
      inferredYarnVersion ??
      compatibility.packageManagers[packageManager],
  };
}

function frozenInstall(
  packageManager: PackageManager,
  toolchain: WorkflowToolchain,
): string {
  if (
    packageManager === 'yarn' &&
    toolchain.packageManagerVersion?.startsWith('1.')
  ) {
    return 'yarn install --frozen-lockfile';
  }
  return packageManagerAdapter(packageManager).frozenInstall;
}

function renderPackageManagerSetup(
  packageManager: PackageManager,
  toolchain: WorkflowToolchain,
): string {
  const pnpmSetup =
    packageManager === 'pnpm'
      ? `      - uses: pnpm/action-setup@v4
        with:
          version: ${toolchain.packageManagerVersion}
`
      : '';
  const bunSetup =
    packageManager === 'bun'
      ? `      - uses: oven-sh/setup-bun@v2
        with:
          bun-version: ${toolchain.packageManagerVersion}
`
      : '';
  const nodeVersion = /^\d+\.\d+\.\d+$/.test(toolchain.node)
    ? toolchain.node
    : `'${toolchain.node.replaceAll("'", "''")}'`;
  // setup-node takes the runner's cached Node when it matches, and that one can
  // be older than the security fix megamono:check asks for in CI.
  const checkLatest = valid(toolchain.node)
    ? ''
    : '\n          check-latest: true';
  const yarnSetup =
    packageManager === 'yarn'
      ? '\n      - run: corepack --version || npm install --global corepack\n      - run: corepack enable'
      : '';
  // setup-node queries Yarn when caching, before Corepack can be installed on
  // Node 26. Activate the manager first; npm and pnpm keep their normal caches.
  const cache =
    packageManager === 'yarn'
      ? '\n          package-manager-cache: false'
      : packageManager === 'bun'
        ? ''
        : `\n          cache: ${packageManager}`;
  return `${pnpmSetup}${bunSetup}      - uses: actions/setup-node@v5
        with:
          node-version: ${nodeVersion}${checkLatest}${cache}${yarnSetup}`;
}

function renderCiWorkflow(
  platforms: ReadonlySet<string>,
  packageManager: PackageManager,
  toolchain: WorkflowToolchain,
  includeDocs: boolean,
  reusable = false,
): string {
  const linuxPlatforms = [
    'android',
    'web',
    'node',
    'worker',
    'mobile',
    'rust',
    'php',
    'extension',
  ];
  const hasLinux = linuxPlatforms.some((platform) => platforms.has(platform));
  const hasApple = platforms.has('apple');
  const gh = (expression: string) => '${{ ' + expression + ' }}';
  const packageManagerSetup = renderPackageManagerSetup(
    packageManager,
    toolchain,
  );
  const adapter = packageManagerAdapter(packageManager);
  const install = frozenInstall(packageManager, toolchain);
  const nx = adapter.nx;
  const trigger = reusable
    ? '  workflow_call:'
    : '  push:\n    branches: [main]\n  pull_request:\n  merge_group:';
  const planChecks = [
    ...(hasLinux
      ? [
          `          if [ -n "$(${nx} show projects --affected --exclude=tag:platform:apple)" ]; then
            echo "linux=true" >> "$GITHUB_OUTPUT"
          else
            echo "linux=false" >> "$GITHUB_OUTPUT"
          fi`,
        ]
      : []),
    ...(hasApple
      ? [
          `          if [ -n "$(${nx} show projects --affected${hasLinux ? ' --projects=tag:platform:apple' : ''})" ]; then
            echo "apple=true" >> "$GITHUB_OUTPUT"
          else
            echo "apple=false" >> "$GITHUB_OUTPUT"
          fi`,
        ]
      : []),
  ].join('\n');
  const jobs = [
    ...(hasLinux
      ? [
          `  linux:
    needs: plan
    if: needs.plan.outputs.linux == 'true'
    runs-on: ubuntu-latest
    env:
      NX_BASE: ${gh('needs.plan.outputs.base')}
      NX_HEAD: ${gh('needs.plan.outputs.head')}
    steps:
      - uses: actions/checkout@v7
        with:
          fetch-depth: 0
${packageManagerSetup}
${platforms.has('android') ? '      - uses: actions/setup-java@v5\n        with:\n          distribution: temurin\n          java-version: 17\n      - uses: android-actions/setup-android@v3\n        with:\n          packages: platform-tools\n      - run: sdkmanager "platforms;android-36" "build-tools;35.0.0"\n' : ''}\
${platforms.has('rust') ? '      - uses: dtolnay/rust-toolchain@stable\n' : ''}${platforms.has('php') ? '      - uses: shivammathur/setup-php@v2\n        with:\n          php-version: 8.4\n' : ''}      - run: ${install}
${includeDocs ? `      - run: ${nx} run megamono-docs:validate --output-style=static\n` : ''}
${platforms.has('mobile') ? `      - run: ${nx} affected -t expo-doctor --exclude=tag:platform:apple --output-style=static\n` : ''}\
      - run: ${nx} affected -t lint typecheck test build --exclude=tag:platform:apple --output-style=static`,
        ]
      : []),
    ...(hasApple
      ? [
          `  apple:
    needs: plan
    if: needs.plan.outputs.apple == 'true'
    runs-on: macos-latest
    env:
      NX_BASE: ${gh('needs.plan.outputs.base')}
      NX_HEAD: ${gh('needs.plan.outputs.head')}
    steps:
      - uses: actions/checkout@v7
        with:
          fetch-depth: 0
${packageManagerSetup}
      - run: ${install}
${includeDocs ? `      - run: ${nx} run megamono-docs:validate --output-style=static\n` : ''}
      - run: xcodebuild -downloadComponent MetalToolchain
      - run: ${nx} affected -t lint typecheck test build${hasLinux ? " --exclude='*,!tag:platform:apple'" : ''} --output-style=static`,
        ]
      : []),
  ].join('\n\n');
  return `name: ${reusable ? 'Megamono reusable CI' : 'CI'}

on:
${trigger}

permissions:
  actions: read
  contents: read
  pull-requests: read

jobs:
  plan:
    runs-on: ubuntu-latest
    outputs:
${hasLinux ? `      linux: ${gh('steps.affected.outputs.linux')}\n` : ''}${hasApple ? `      apple: ${gh('steps.affected.outputs.apple')}\n` : ''}      base: ${gh('steps.affected.outputs.base')}
      head: ${gh('steps.affected.outputs.head')}
    steps:
      - uses: actions/checkout@v7
        with:
          fetch-depth: 0
${packageManagerSetup}
      - run: ${install}
      - uses: nrwl/nx-set-shas@v5
      - run: ${nx} run megamono:check --ci --output-style=static
      - id: affected
        shell: bash
        run: |
${planChecks}
          echo "base=$NX_BASE" >> "$GITHUB_OUTPUT"
          echo "head=$NX_HEAD" >> "$GITHUB_OUTPUT"

${jobs}
`;
}

interface EslintWiringResult {
  readonly imports: boolean;
  readonly rules: boolean;
}

/** The root config that Megamono wires, or the one it creates. */
function rootEslintConfig(tree: Tree): string {
  return (
    artifactEntry(tree, 'lint.eslint-imports')?.target ??
    artifactEntry(tree, 'lint.eslint-rules')?.target ??
    findEslintFlatConfig((path) => tree.exists(path)) ??
    'eslint.config.mjs'
  );
}

/** Options that say how to run init, not what to set up. */
const RUN_OPTIONS = new Set([
  'only',
  'profile',
  'survey',
  'dryRun',
  'format',
  'report',
  'bootstrap',
]);

/** The command that repeats this init for other modules. */
function initCommand(
  options: WorkspaceInitGeneratorSchema,
  modules: readonly WorkspaceInitModule[],
): string {
  const defaults: Record<string, unknown> = {
    localPackages: 'registry',
    interactive: true,
    yes: false,
    ci: false,
    ciMode: 'auto',
    docsRoot: 'docs',
    defaultScope: 'shared',
    toolchainPin: 'none',
  };
  const flags = Object.entries(options)
    .filter(
      ([name, value]) =>
        !RUN_OPTIONS.has(name) &&
        ['string', 'number', 'boolean'].includes(typeof value) &&
        value !== defaults[name],
    )
    .map(([name, value]) => {
      if (value === true) return `--${name}`;
      const flag = `--${name}=${value}`;
      return /^[\w@%+=:,./-]+$/.test(flag)
        ? flag
        : `'${flag.replaceAll("'", "'\\''")}'`;
    });
  return ['megamono init', `--only=${modules.join(',')}`, ...flags].join(' ');
}

/**
 * What to do by hand when a config can't be edited without guessing. The lines
 * import megamono.json, so the rest of init has to come first. Renaming the
 * export works for any shape, and `await` and `flat` for whatever it returns.
 */
function eslintByHand(
  tree: Tree,
  path: string,
  source: string,
  options: WorkspaceInitGeneratorSchema,
  modules: readonly WorkspaceInitModule[],
): string {
  const exported = eslintConfigExport(source);
  const others = modules.filter((module) => module !== 'lint');
  const first = others.length > 0 ? others : (['health'] as const);
  if (!exported)
    return `${path} doesn't have one default export that Megamono can read. Nothing was changed. Fix the file, commit it and run init again, or leave lint out:

  ${initCommand(options, first)}`;
  const cjs = exported === 'module.exports =';
  const own = /\bownConfig\b/.test(source) ? 'repoConfig' : 'ownConfig';
  const steps = [
    ...(tree.exists('megamono.json')
      ? []
      : [
          `${others.length > 0 ? 'Set up everything else' : 'Lint needs megamono.json, so set up one other part'} first, and commit it:

  ${initCommand(options, first)}
  git add -A
  git commit -m "Adopt Megamono"`,
        ]),
    `In ${path}, change \`${exported}\` to \`const ${own} =\`.`,
    `Add these lines at the top of ${path}:
${cjs ? ESLINT_REQUIRES_BODY : ESLINT_IMPORTS_BODY}`.trimEnd(),
    `Add these lines at the end of ${path}. Your own rules come last, so they still win:

${exported} [
  megamonoPlugin.createConfig(megamonoConfig),
  ${cjs ? '' : 'await '}${own},
].flat();`,
    `Commit that, then set up lint:

  git add -A
  git commit -m "Add Megamono's lint rules"
  ${initCommand(options, ['lint'])}`,
  ];
  return `Megamono can't edit ${path} safely, so nothing was changed. To use its lint rules, add them yourself:

${steps.map((step, index) => `${index + 1}. ${step}`).join('\n\n')}`;
}

function wireEslintConfig(
  tree: Tree,
  policyVersion: number,
  bootstrap: boolean,
): EslintWiringResult {
  const path = rootEslintConfig(tree);
  if (!tree.exists(path))
    tree.write(
      path,
      !bootstrap && '@nx/eslint-plugin' in missingNxEslintPackages(tree)
        ? NEW_ESLINT_CONFIG
        : 'export default [\n];\n',
    );
  let current = tree.read(path, 'utf8') ?? '';
  const repositoryWired =
    !artifactEntry(tree, 'lint.eslint-imports') &&
    !artifactEntry(tree, 'lint.eslint-rules') &&
    !current.includes(ESLINT_IMPORTS_START) &&
    !current.includes(LEGACY_ESLINT_IMPORTS_MARKER) &&
    hasMegamonoEslintConfig(current);
  if (repositoryWired && policyVersion !== 2)
    return { imports: false, rules: false };
  const importsBody =
    locateEslintFlatConfig(current)?.module === 'cjs'
      ? ESLINT_REQUIRES_BODY
      : ESLINT_IMPORTS_BODY;
  let migratedImports = false;
  let migratedRules = false;
  const legacyImports = `${LEGACY_ESLINT_IMPORTS_MARKER}${ESLINT_IMPORTS_BODY}`;
  const legacyRules = `  ${LEGACY_ESLINT_RULES_MARKER}${ESLINT_RULES_BODY}`;
  if (current.includes(legacyImports) && current.includes(legacyRules)) {
    current = current
      .replace(
        legacyImports,
        `${ESLINT_IMPORTS_START}${ESLINT_IMPORTS_BODY}${ESLINT_IMPORTS_END}\n`,
      )
      .replace(
        legacyRules,
        `${ESLINT_RULES_START}${ESLINT_RULES_BODY}${ESLINT_RULES_END}\n`,
      );
    tree.write(path, current);
    migratedImports = true;
    migratedRules = true;
  }
  const ensureImports = (): boolean => {
    if (artifactIsEjected(tree, 'lint.eslint-imports')) return false;
    const registered = artifactEntry(tree, 'lint.eslint-imports');
    const source = tree.read(path, 'utf8') ?? '';
    if (source.includes(ESLINT_IMPORTS_START)) {
      if (!registered) return migratedImports;
      return applyManagedSectionTemplate(
        tree,
        'lint.eslint-imports',
        path,
        importsBody,
        ESLINT_IMPORTS_START,
        ESLINT_IMPORTS_END,
      );
    }
    if (!registered && source.includes(importsBody.trim())) {
      return false;
    }
    tree.write(
      path,
      prependEslintImports(
        source,
        `${ESLINT_IMPORTS_START}${importsBody}${ESLINT_IMPORTS_END}\n\n`,
      ),
    );
    return true;
  };
  const ensureRules = (): boolean => {
    if (artifactIsEjected(tree, 'lint.eslint-rules')) return false;
    const registered = artifactEntry(tree, 'lint.eslint-rules');
    const source = tree.read(path, 'utf8') ?? '';
    if (source.includes(ESLINT_RULES_START)) {
      if (!registered && !migratedRules) return false;
      const updated = registered
        ? applyManagedSectionTemplate(
            tree,
            'lint.eslint-rules',
            path,
            ESLINT_RULES_BODY,
            ESLINT_RULES_START,
            ESLINT_RULES_END,
          )
        : true;
      if (!updated) return false;
      // Move only a verified managed section; consumer entries must win.
      const current = tree.read(path, 'utf8') ?? '';
      const start = current.indexOf(ESLINT_RULES_START);
      const end =
        current.indexOf(ESLINT_RULES_END, start) + ESLINT_RULES_END.length;
      const array = locateEslintFlatConfig(current);
      // Leave defaults that already lead the array in place. Removing and
      // prepending them on every run accumulates whitespace without formatting.
      if (array && current.slice(array.opening + 1, start).trim() === '')
        return true;
      const moved = prependEslintFlatConfig(
        current.slice(0, start) + current.slice(end),
        current.slice(start, end),
      );
      if (moved === undefined)
        throw new WorkspaceInitError(
          'conflict',
          'Cannot place managed ESLint defaults before consumer configuration.',
        );
      tree.write(path, moved);
      return true;
    }
    if (!registered && source.includes(ESLINT_RULES_BODY.trim())) return false;
    const updated = prependEslintFlatConfig(
      source,
      `${ESLINT_RULES_START}${ESLINT_RULES_BODY}${ESLINT_RULES_END}`,
    );
    if (updated === undefined) {
      throw new WorkspaceInitError(
        'conflict',
        `Megamono can't edit ${path} safely.`,
      );
    }
    tree.write(path, updated);
    return true;
  };
  const imports = ensureImports();
  const rules = ensureRules();
  if (policyVersion === 2) {
    const wrapped = wrapEslintBoundaryAllowances(tree.read(path, 'utf8') ?? '');
    if (wrapped === undefined || !hasBoundaryAllowanceEslintActivation(wrapped))
      throw new WorkspaceInitError(
        'conflict',
        'Version 2 requires canonical Megamono ESLint imports, createConfig entry, and boundary policy wrapper. Review customized or ejected wiring before adoption.',
      );
    if (wrapped !== tree.read(path, 'utf8')) tree.write(path, wrapped);
  }
  return { imports, rules };
}

/**
 * Fresh workspaces only: allow `interface A extends B {}`, the declaration
 * merging pattern feature modules use to extend shared contracts. The block is
 * repository-owned (not a managed section) and needs typescript-eslint, which
 * the Nx TypeScript flat config registers for the same files. Later severity-only
 * entries keep these options.
 */
export const DECLARATION_MERGING_ESLINT_BLOCK = `  {
    files: ['**/*.ts', '**/*.tsx', '**/*.cts', '**/*.mts'],
    // Feature modules extend shared contracts by declaration merging.
    rules: {
      '@typescript-eslint/no-empty-interface': [
        'error',
        { allowSingleExtends: true },
      ],
      '@typescript-eslint/no-empty-object-type': [
        'error',
        { allowInterfaces: 'with-single-extends' },
      ],
    },
  },`;

/**
 * Fresh workspaces only. Next 16's Turbopack cannot map a library's
 * nodenext-style `./x.js` specifier to `./x.ts` source, so generated libraries
 * import `./x.ts`; tsc rewrites it to `.js` in emitted JavaScript. Every
 * project extends the base config, so apps that typecheck library source (Next
 * build) accept the same specifiers. Requires TypeScript 5.7+.
 */
function enableTypeScriptImportExtensions(tree: Tree): void {
  const path = tree.exists('tsconfig.base.json')
    ? 'tsconfig.base.json'
    : 'tsconfig.json';
  if (!tree.exists(path)) return;
  const manifest = readJson(tree, 'package.json');
  const declared =
    manifest.devDependencies?.typescript ?? manifest.dependencies?.typescript;
  const version = typeof declared === 'string' ? minVersion(declared) : null;
  if (!version || version.compare('5.7.0') < 0) return;
  updateJson(tree, path, (value) =>
    value.compilerOptions?.rewriteRelativeImportExtensions !== undefined
      ? value
      : {
          ...value,
          compilerOptions: {
            ...value.compilerOptions,
            rewriteRelativeImportExtensions: true,
          },
        },
  );
}

function addDeclarationMergingDefaults(tree: Tree): void {
  const path = 'eslint.config.mjs';
  const source = tree.read(path, 'utf8');
  if (
    !source ||
    !source.includes("configs['flat/typescript']") ||
    source.includes('no-empty-object-type') ||
    source.includes('no-empty-interface')
  )
    return;
  const updated = appendEslintFlatConfig(
    source,
    DECLARATION_MERGING_ESLINT_BLOCK,
  );
  if (updated !== undefined) tree.write(path, updated);
}

function delimiterCount(source: string, delimiter: string): number {
  return source.split(delimiter).length - 1;
}

function preflightEslintConfig(
  tree: Tree,
  options: WorkspaceInitGeneratorSchema,
  modules: readonly WorkspaceInitModule[],
  policyVersion = 1,
): void {
  const path = rootEslintConfig(tree);
  const current = tree.read(path, 'utf8');
  if (current === null) return;
  if (
    policyVersion === 2 &&
    (current.includes(ESLINT_RULES_START) ||
      artifactIsEjected(tree, 'lint.eslint-rules') ||
      artifactIsEjected(tree, 'lint.eslint-imports'))
  ) {
    const wrapped = wrapEslintBoundaryAllowances(current);
    if (wrapped === undefined || !hasBoundaryAllowanceEslintActivation(wrapped))
      throw new WorkspaceInitError(
        'conflict',
        'Version 2 requires canonical Megamono ESLint imports and createConfig wiring; customized policy activation must be reviewed before initialization.',
      );
  }
  for (const [id, start, end] of [
    ['lint.eslint-imports', ESLINT_IMPORTS_START, ESLINT_IMPORTS_END],
    ['lint.eslint-rules', ESLINT_RULES_START, ESLINT_RULES_END],
  ] as const) {
    if (artifactIsEjected(tree, id)) continue;
    const starts = delimiterCount(current, start);
    const ends = delimiterCount(current, end);
    if (starts !== ends || starts > 1) {
      throw new WorkspaceInitError(
        'conflict',
        `${path} contains malformed ownership delimiters for ${id}.`,
      );
    }
    if (starts === 1 && !artifactEntry(tree, id)) {
      throw new WorkspaceInitError(
        'conflict',
        `${path} contains unregistered ownership delimiters for ${id}.`,
      );
    }
  }
  const lines = current.split('\n').map((line) => line.trim());
  const legacyImports = lines.includes(LEGACY_ESLINT_IMPORTS_MARKER);
  const legacyRules = lines.includes(LEGACY_ESLINT_RULES_MARKER);
  if (legacyImports !== legacyRules) {
    throw new WorkspaceInitError(
      'conflict',
      `${path} contains a partial legacy Megamono ESLint configuration.`,
    );
  }
  const hasRegisteredWiring = Boolean(
    artifactEntry(tree, 'lint.eslint-imports') ||
    artifactEntry(tree, 'lint.eslint-rules'),
  );
  // Whoever wired it by hand owns it, in any file and any shape.
  if (
    !legacyImports &&
    !hasRegisteredWiring &&
    hasMegamonoEslintConfig(current)
  )
    return;
  const repositoryImports =
    current.includes(ESLINT_IMPORTS_BODY.trim()) ||
    current.includes(ESLINT_REQUIRES_BODY.trim());
  const repositoryRules = current.includes(ESLINT_RULES_BODY.trim());
  if (
    repositoryImports !== repositoryRules &&
    !legacyImports &&
    !hasRegisteredWiring
  ) {
    throw new WorkspaceInitError(
      'conflict',
      `${path} contains partial repository-owned Megamono ESLint wiring.`,
    );
  }
  if (legacyImports || repositoryRules) return;
  if (/\.[cm]?ts$/.test(path) || !locateEslintFlatConfig(current))
    throw new WorkspaceInitError(
      'conflict',
      eslintByHand(tree, path, current, options, modules),
    );
  if (!hasRegisteredWiring && registersOwnNxPlugin(current))
    throw new WorkspaceInitError(
      'conflict',
      `${path} registers the @nx plugin from a namespace import or FlatCompat, which would clash with Megamono's rules. Megamono didn't change anything. Use \`import nx from '@nx/eslint-plugin'\` and \`plugins: { '@nx': nx }\` instead, commit that and run init again. Or run init without the lint module.`,
    );
}

function parseConfiguredPlatforms(source?: string): readonly string[] {
  if (!source) return [];
  const platforms = [...new Set(source.split(',').map((value) => value.trim()))]
    .filter(Boolean)
    .sort();
  const unknown = platforms.filter(
    (platform) => !SUPPORTED_PLATFORMS.has(platform),
  );
  if (unknown.length > 0) {
    throw new Error(`Unsupported configured platforms: ${unknown.join(', ')}.`);
  }
  return platforms;
}

function parseConfiguredPorts(
  source?: string,
): Readonly<Record<string, number>> {
  if (!source) return {};
  let value: unknown;
  try {
    value = JSON.parse(source);
  } catch (error) {
    throw new Error('ports must be a valid JSON object.', { cause: error });
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('ports must be a JSON object.');
  }
  const ports = value as Record<string, unknown>;
  const invalid = Object.entries(ports).filter(
    ([name, port]) =>
      !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name) ||
      !Number.isInteger(port) ||
      (port as number) < 1024 ||
      (port as number) > 65535,
  );
  if (
    invalid.length > 0 ||
    new Set(Object.values(ports)).size !== Object.keys(ports).length
  ) {
    throw new Error(
      'ports must contain unique application ports from 1024 through 65535.',
    );
  }
  return ports as Record<string, number>;
}

function parseServiceRequirements(
  source?: string,
): Readonly<Record<string, string>> {
  if (!source) return {};
  let value: unknown;
  try {
    value = JSON.parse(source);
  } catch (error) {
    throw new Error('serviceRequirements must be a valid JSON object.', {
      cause: error,
    });
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('serviceRequirements must be a JSON object.');
  }
  const requirements = value as Record<string, unknown>;
  const invalid = Object.entries(requirements).filter(
    ([name, version]) =>
      !SUPPORTED_SERVICES.has(name) ||
      typeof version !== 'string' ||
      version.length === 0,
  );
  if (invalid.length > 0) {
    throw new Error(
      `Invalid service requirements: ${invalid
        .map(([name]) => name)
        .sort()
        .join(', ')}.`,
    );
  }
  return requirements as Record<string, string>;
}

function docsProjectConfiguration(
  docsRoot: string,
  includeHealth: boolean,
  docsLoader = 'content-collections.ts',
  docsOutput = '.content-collections',
) {
  return {
    root: docsRoot,
    projectType: 'library' as const,
    tags: ['type:util', 'scope:shared', 'platform:node'],
    targets: {
      validate: {
        executor: '@megamono/plugin:docs-validate',
        cache: false,
        inputs: [
          '{workspaceRoot}/megamono.json',
          `{workspaceRoot}/${docsLoader}`,
          `{workspaceRoot}/${docsRoot}/**/*.md`,
        ],
        outputs: [`{workspaceRoot}/${docsOutput}`],
        options: { contentConfig: docsLoader, outputDir: docsOutput },
      },
      index: { executor: '@megamono/plugin:docs-index', cache: false },
      archive: { executor: '@megamono/plugin:docs-archive', cache: false },
      'prune-reports': {
        executor: '@megamono/plugin:docs-prune-reports',
        cache: false,
      },
      relayout: { executor: '@megamono/plugin:docs-relayout', cache: false },
      ...(includeHealth ? { health: healthTarget } : {}),
    },
  };
}

function projectGraphFromTree(
  tree: Tree,
  resolutions = readProjectAdoptionResolutions(tree),
  defaultPlatform?: WorkspaceInitGeneratorSchema['defaultPlatform'],
): ProjectGraph {
  const projects = getProjects(tree);
  return {
    nodes: Object.fromEntries(
      [...projects.entries()].map(([name, project]) => {
        const classification = classifyProjectForAdoption(
          tree,
          name,
          project,
          resolutions,
          defaultPlatform,
          projects,
        );
        return [
          name,
          {
            name,
            type: classification.kind === 'application' ? 'app' : 'lib',
            data: project,
          },
        ];
      }),
    ),
    dependencies: Object.fromEntries(
      [...projects.keys()].map((name) => [name, []]),
    ),
  };
}

/** The plugins that take a `scope` option for the projects they infer. */
const SCOPED_PLUGINS = new Set([
  '@megamono/nx-apple',
  '@megamono/nx-cargo',
  '@megamono/nx-cloudflare',
  '@megamono/nx-extension',
  '@megamono/nx-laravel',
  '@megamono/nx-nativephp',
  '@megamono/nx-render',
]);

interface PluginRegistration {
  readonly plugin?: unknown;
  readonly options?: Readonly<Record<string, unknown>>;
}

function pluginRegistration(entry: unknown): PluginRegistration {
  if (typeof entry === 'string') return { plugin: entry };
  return entry && typeof entry === 'object' ? entry : {};
}

function readNxPlugins(tree: Tree): readonly unknown[] {
  const { plugins } = readJson<{ plugins?: unknown }>(tree, 'nx.json');
  return Array.isArray(plugins) ? plugins : [];
}

/** Add the reviewed service map to a Render plugin that's already registered. */
function withRenderMapping(
  plugins: readonly unknown[],
  serviceProjects: RenderServiceProjects,
): readonly unknown[] {
  if (Object.keys(serviceProjects).length === 0) return plugins;
  return plugins.map((entry) => {
    const registration = pluginRegistration(entry);
    return registration.plugin === '@megamono/nx-render'
      ? {
          ...registration,
          options: { ...registration.options, serviceProjects },
        }
      : entry;
  });
}

/**
 * An existing registration keeps its scope, so say when the requested one
 * wasn't used. Nx fills in `shared` when the flag is left out.
 */
function reportUnappliedScope(
  plugins: readonly unknown[],
  scope = 'shared',
): void {
  if (scope === 'shared') return;
  for (const entry of plugins) {
    const registration = pluginRegistration(entry);
    if (
      typeof registration.plugin !== 'string' ||
      !SCOPED_PLUGINS.has(registration.plugin) ||
      registration.options?.scope === scope
    )
      continue;
    const replacement = {
      ...registration,
      options: { ...registration.options, scope },
    };
    logger.warn(
      `--defaultScope=${scope} wasn't applied to ${registration.plugin}, because nx.json already registers it. To use this scope, replace its entry in "plugins" in nx.json with:\n${JSON.stringify(replacement, null, 2)}`,
    );
  }
}

/** Nx writes through symbolic links, also to files that aren't this repository's. */
function assertStaysInside(tree: Tree, writtenLater: readonly string[]): void {
  const outside = [
    ...new Set([
      ...tree.listChanges().map(({ path }) => path),
      ...writtenLater,
    ]),
  ].filter((path) => leadsOutside(tree.root, path));
  // Every run refreshes an adopted AGENTS.md, so no module can be left out for it.
  const leaveOut = outside.includes(AGENTS_PATH)
    ? ''
    : ' If only one module writes there, you can leave it out of --only instead.';
  if (outside.length > 0)
    throw new WorkspaceInitError(
      'conflict',
      `Nothing was changed, because symbolic links lead these paths outside the repository: ${outside.join(', ')}. Replace the links with files of this repository, then run workspace-init again.${leaveOut}`,
    );
}

export function workspaceInitGenerator(
  tree: Tree,
  options: WorkspaceInitGeneratorSchema,
): Promise<GeneratorCallback> {
  return initializeWorkspace(tree, options);
}

/**
 * With `preview`, the tree is a copy that shows what a dry run would change.
 * Without `checkHost`, the versions running now don't matter: an upgrade only
 * renders files.
 */
export async function initializeWorkspace(
  tree: Tree,
  options: WorkspaceInitGeneratorSchema,
  preview = false,
  checkHost = true,
): Promise<GeneratorCallback> {
  const outputFormat = options.format ?? 'markdown';
  const hostState =
    tree.root === '/virtual' || !checkHost
      ? undefined
      : await collectWorkspaceInitHostState(tree.root);
  const initialSurvey = surveyWorkspaceInit(tree, {
    adoptionMap: options.adoptionMap,
    defaultPlatform: options.defaultPlatform,
    ...(hostState
      ? {
          host: assessWorkspaceInitHostReadiness(tree, hostState, {
            packageManager: options.packageManager,
            ci: options.ci,
            bootstrap: options.bootstrap,
          }),
        }
      : {}),
  });
  const declaredPackageManager =
    initialSurvey.baseline.packageManager?.split('@')[0];
  if (
    options.packageManager &&
    declaredPackageManager &&
    declaredPackageManager !== options.packageManager
  ) {
    throw new WorkspaceInitError(
      'options',
      `Requested ${options.packageManager}, but package.json declares ${initialSurvey.baseline.packageManager}.`,
    );
  }
  const detectedManagers = lockfileManagers((path) => tree.exists(path));
  const inferredManager =
    detectedManagers[0] ??
    (declaredPackageManager as PackageManager | undefined);
  const packageManager = options.packageManager ?? inferredManager ?? 'npm';
  if (options.survey) {
    const report = renderWorkspaceInitSurvey(initialSurvey, outputFormat);
    const outputFile = process.env.MEGAMONO_SURVEY_OUTPUT_FILE;
    if (outputFormat === 'json' && outputFile) {
      // CLI-owned private handoff: Nx may exit before its stdout pipe drains.
      // Exclusive creation prevents overwriting a pre-existing user file.
      writeFileSync(outputFile, report, { encoding: 'utf8', flag: 'wx' });
    } else logger.info(report);
    return () => undefined;
  }
  if (
    tree.root !== '/virtual' &&
    !preview &&
    !options.dryRun &&
    process.env.NX_DRY_RUN !== 'true'
  ) {
    const runtime = assertWorkspaceInitPreflight(
      tree,
      hostState ?? (await collectWorkspaceInitHostState(tree.root)),
      { bootstrap: options.bootstrap, packageManager, ci: options.ci },
    );
    // The survey below lists the information; a warning also needs to stand out.
    for (const { message, severity } of runtime)
      if (severity === 'warning') logger.warn(message);
  }
  let existingConfig: ReturnType<typeof megamonoConfigSchema.parse> | undefined;
  if (tree.exists('megamono.json')) {
    let currentConfig: unknown;
    try {
      currentConfig = JSON.parse(tree.read('megamono.json', 'utf8') ?? '');
    } catch (error) {
      throw new Error('Existing megamono.json is not valid JSON.', {
        cause: error,
      });
    }
    assertSupportedMegamonoConfigVersion(currentConfig, 'megamono.json');
    const parsed = megamonoConfigSchema.safeParse(currentConfig);
    if (!parsed.success) {
      throw new Error(
        `Existing megamono.json is invalid:\n${parsed.error.issues
          .map(
            (issue) => `${issue.path.join('.') || '<root>'}: ${issue.message}`,
          )
          .join('\n')}`,
      );
    }
    existingConfig = parsed.data;
  }
  const workspaceSurvey = initialSurvey;
  logger.info(renderWorkspaceInitSurvey(workspaceSurvey, outputFormat));
  let only = options.only;
  if (only && options.profile) {
    throw new WorkspaceInitError(
      'options',
      'Select either --only or --profile, not both.',
    );
  }
  if (!only && options.profile) {
    only = parseWorkspaceInitModules(undefined, options.profile).join(',');
  }
  if (!only) {
    if (options.yes || !canPrompt(options)) {
      throw new WorkspaceInitError(
        'decision-required',
        'Provide --only with the modules to adopt in non-interactive mode.',
      );
    }
    only = await promptForModules();
  }
  const requestedModules = parseWorkspaceInitModules(only);
  const expoGraph =
    requestedModules.includes('ci') &&
    tree.root !== '/virtual' &&
    (workspaceSurvey.inventory.projects.some((project) =>
      project.frameworks.some((framework) => framework.value === 'expo'),
    ) ||
      [...getProjects(tree).values()].some(
        (project) =>
          tree.exists(`${project.root}/metro.config.js`) &&
          ['app.json', 'app.config.js', 'app.config.ts'].some((file) =>
            tree.exists(`${project.root}/${file}`),
          ),
      ))
      ? await createProjectGraphAsync({ exitOnError: false })
      : undefined;
  const resolvedExpoProjects = expoGraph
    ? Object.fromEntries(
        Object.entries(expoGraph.nodes).map(([name, node]) => [
          name,
          node.data,
        ]),
      )
    : undefined;
  const lintCanWire =
    !requestedModules.includes('lint') ||
    workspaceSurvey.existing.eslint.some((path) =>
      path.startsWith('eslint.config.'),
    ) ||
    !workspaceSurvey.existing.eslint.some((path) =>
      path.startsWith('.eslintrc'),
    );
  let defaultPlatform = options.defaultPlatform;
  let adoptionPlan = createWorkspaceInitPlan(tree, {
    ...options,
    resolvedExpoProjects,
    yes: false,
    only: requestedModules,
    profile: undefined,
    defaultPlatform,
    packageManager,
    host: initialSurvey.host,
  });
  if (
    adoptionPlan.decisions.length > 0 &&
    !defaultPlatform &&
    adoptionPlan.decisions.every((decision) =>
      decision.startsWith('defaultPlatform is required'),
    )
  ) {
    if (!canPrompt(options)) {
      throw new WorkspaceInitError(
        'decision-required',
        adoptionPlan.decisions.join(' '),
      );
    }
    defaultPlatform = await promptForDefaultPlatform();
    adoptionPlan = createWorkspaceInitPlan(tree, {
      ...options,
      resolvedExpoProjects,
      yes: false,
      only: requestedModules,
      profile: undefined,
      defaultPlatform,
      packageManager,
      host: initialSurvey.host,
    });
  }
  if (adoptionPlan.decisions.length > 0) {
    throw new WorkspaceInitError(
      'decision-required',
      adoptionPlan.decisions.join(' '),
    );
  }
  if (adoptionPlan.conflicts.length > 0) {
    throw new WorkspaceInitError('conflict', adoptionPlan.conflicts.join(' '));
  }
  if (requestedModules.includes('lint') && lintCanWire)
    preflightEslintConfig(
      tree,
      { ...options, ...(defaultPlatform ? { defaultPlatform } : {}) },
      requestedModules,
      existingConfig?.version,
    );
  logger.info(renderWorkspaceInitPlan(adoptionPlan, outputFormat));
  const inferenceNames =
    requestedModules.includes('inference') &&
    nxWorkspaceCapabilities(tree).major >= 18
      ? Object.entries(workspaceSurvey.manifests)
          .filter(
            ([platform, paths]) =>
              platform !== 'unsupported' && paths.length > 0,
          )
          .map(([platform]) => `@megamono/nx-${platform}`)
      : [];
  const localInference =
    options.localPackages === 'yalc' && inferenceNames.length
      ? planInferenceYalc(inferenceNames, readPluginVersion(), tree.root)
      : undefined;
  if (localInference)
    logger.info(
      JSON.stringify(
        {
          kind: 'yalc-inference-plan',
          packages: localInference.packages,
          dependencies: localInference.dependencies,
          install:
            'Yalc add and package-manager install run only after approved generator writes.',
        },
        null,
        2,
      ),
    );
  const renderServiceProjects = options.renderServiceProjects
    ? parseRenderServiceProjects(
        tree,
        options.renderServiceProjects,
        workspaceSurvey.inventory,
      )
    : {};
  if (requestedModules.includes('inference'))
    reportUnappliedScope(
      withRenderMapping(readNxPlugins(tree), renderServiceProjects),
      options.defaultScope,
    );
  // Writes everything to a copy, so a problem stops the plan and not the work.
  const rehearse = () =>
    runOnCopy(tree, (copy) =>
      initializeWorkspace(
        copy,
        {
          ...options,
          only: requestedModules.join(','),
          profile: undefined,
          defaultPlatform,
          dryRun: false,
          yes: true,
        },
        true,
      ),
    );
  if (!preview && (options.dryRun || process.env.NX_DRY_RUN === 'true')) {
    showAgentsMap(tree, await rehearse());
    return () => undefined;
  }
  if (!options.yes) {
    if (!canPrompt(options)) {
      throw new WorkspaceInitError(
        'decision-required',
        'Preview confirmation is required; rerun interactively or pass --yes.',
      );
    }
    await rehearse();
    if (!(await promptForConfirmation())) return () => undefined;
  }
  const planConfirmed = true;
  const modules = new Set(requestedModules);
  // Shared files describe the whole workspace, so render them from every
  // adopted module. `modules` holds only the ones this run was asked for.
  const adoptedModules = new Set([
    ...(existingConfig?.adoption.modules ?? []),
    ...requestedModules,
  ]);
  const docsAdoptionEntries = modules.has('docs')
    ? readDocsAdoptionMap(tree, options.docsAdoptionMap)
    : [];
  const ciMode = options.ciMode ?? 'auto';
  const equivalentCi = workspaceSurvey.recommendations.find(
    (recommendation) => recommendation.module === 'ci',
  );
  const ciShouldGenerate =
    modules.has('ci') && !(ciMode === 'auto' && equivalentCi);
  const ciTarget =
    ciMode === 'reusable'
      ? '.github/workflows/megamono-ci-reusable.yml'
      : '.github/workflows/megamono-ci.yml';
  const configuredReleaseProjects = modules.has('release')
    ? releaseProjects(tree)
    : [];
  const requestedPlatforms = parseConfiguredPlatforms(options.platforms);
  const configuredPorts = parseConfiguredPorts(options.ports);
  const serviceRequirements = parseServiceRequirements(
    options.serviceRequirements,
  );
  const packageRegistries =
    options.packageRegistries !== undefined
      ? parsePackageRegistries(options.packageRegistries)
      : (existingConfig?.packageSources.registries ?? {});
  const docsContract = resolveWorkspaceDocsContract(tree, options);
  const docsRoot = docsContract.root;
  // Formatting must not rewrite caller-owned handoff assets, including files
  // already changed in the Tree by a composing generator.
  const existingDesignAssets = new Map<string, Buffer>();
  const existingExpoConfigs = new Map<string, Buffer>();
  for (const project of getProjects(tree).values()) {
    for (const file of [
      'metro.config.js',
      'metro.config.cjs',
      'metro.config.mjs',
      'metro.config.ts',
      'app.config.js',
      'app.config.ts',
    ]) {
      const path = `${project.root}/${file}`.replace(/^\.\//, '');
      const bytes = tree.read(path);
      if (bytes) existingExpoConfigs.set(path, bytes);
    }
  }
  for (const { path, type } of tree.listChanges()) {
    if (type === 'DELETE' || !path.startsWith(`${docsRoot}/design/`)) continue;
    const bytes = tree.read(path);
    if (bytes) existingDesignAssets.set(path, bytes);
  }
  const designSeeds = designHandoffFiles(docsRoot).map((file) => ({
    ...file,
    created: !tree.exists(file.target),
  }));
  const docsStructureArtifacts = [
    ['docs.structure.specs', `${docsRoot}/specs/.gitkeep`],
    ['docs.structure.plans', `${docsRoot}/plans/.gitkeep`],
    ['docs.structure.decisions', `${docsRoot}/decisions/.gitkeep`],
    ['docs.structure.audits', `${docsRoot}/audits/.gitkeep`],
    ['docs.structure.research', `${docsRoot}/research/.gitkeep`],
    ['docs.structure.reports', `${docsRoot}/reports/.gitkeep`],
    ['docs.structure.archives-specs', `${docsRoot}/archives/specs/.gitkeep`],
    ['docs.structure.archives-plans', `${docsRoot}/archives/plans/.gitkeep`],
    [
      'docs.structure.archives-research',
      `${docsRoot}/archives/research/.gitkeep`,
    ],
  ] as const;
  if (options.report && !isSafeWorkspaceRelativePath(options.report)) {
    throw new WorkspaceInitError(
      'options',
      'report must be a safe workspace-relative path.',
    );
  }
  const created = {
    config: !tree.exists('megamono.json'),
    project: !tree.exists('.megamono/project.json'),
    docsProject: !tree.exists(`${docsRoot}/project.json`),
    docsLoader:
      docsContract.loaderMode === 'create' && !tree.exists(docsContract.loader),
    docsIndex: !tree.exists(`${docsRoot}/INDEX.md`),
    docsArchiveIndex: !tree.exists(`${docsRoot}/archives/INDEX.md`),
    design: !tree.exists(`${docsRoot}/DESIGN.md`),
    eslint: lintCanWire && !tree.exists(rootEslintConfig(tree)),
    agents: !tree.exists('AGENTS.md'),
    claude: !tree.exists('CLAUDE.md'),
    ci: ciShouldGenerate && !tree.exists(ciTarget),
    releaseWorkflow: !tree.exists('.github/workflows/megamono-release.yml'),
    yalcPublisher: !tree.exists('.megamono/publish-yalc.mjs'),
    health: !tree.exists('.github/workflows/megamono-health.yml'),
  };
  if (!isSafeWorkspaceRelativePath(docsRoot)) {
    throw new Error('docsRoot must be a safe workspace-relative path.');
  }
  if (existingConfig && options.docsRoot && options.docsRoot !== docsRoot) {
    throw new Error(
      `workspace-init already uses docsRoot=${docsRoot}; received ${options.docsRoot}.`,
    );
  }
  if (
    !existingConfig &&
    modules.has('docs') &&
    docsContract.loaderMode === 'create' &&
    tree.exists(docsContract.loader)
  ) {
    throw new Error(
      `${docsContract.loader} already exists. Adopt a compatible loader or select separate docs loader/module/output paths before running workspace-init.`,
    );
  }
  for (const [path, enabled] of [
    [ciTarget, ciShouldGenerate],
    ['.github/workflows/megamono-health.yml', modules.has('health')],
  ] as const) {
    if (!existingConfig && enabled && tree.exists(path)) {
      throw new Error(
        `${path} already exists without Megamono ownership metadata.`,
      );
    }
  }
  if (modules.has('release') && configuredReleaseProjects.length > 0) {
    for (const [id, path] of [
      ['release.workflow', '.github/workflows/megamono-release.yml'],
      ['release.yalc-publisher', '.megamono/publish-yalc.mjs'],
    ] as const) {
      if (!existingConfig && tree.exists(path) && !artifactEntry(tree, id)) {
        throw new Error(
          `${path} already exists without Megamono ownership metadata.`,
        );
      }
    }
    try {
      const manifest = JSON.parse(
        tree.read('package.json', 'utf8') ?? '{}',
      ) as { scripts?: Record<string, unknown> };
      const current = manifest.scripts?.['megamono:yalc-publish'];
      if (
        current !== undefined &&
        current !== 'node .megamono/publish-yalc.mjs'
      ) {
        throw new Error(
          'package.json script megamono:yalc-publish is already repository-owned with a different command.',
        );
      }
    } catch (error) {
      if (error instanceof SyntaxError) {
        throw new Error('package.json is not valid JSON.', { cause: error });
      }
      throw error;
    }
  }
  const defaultScope = options.defaultScope ?? 'shared';
  const projects = getProjects(tree);
  const lintAdoptionRatchets: Array<{
    readonly rule: (typeof ADOPTION_STRUCTURAL_RULES)[number];
    readonly initialCount: number;
    readonly targetSeverity: 'error';
  }> = [];
  if (
    modules.has('lint') &&
    !options.bootstrap &&
    existingConfig?.version !== 2 &&
    !existingConfig?.adoption.modules.includes('lint')
  ) {
    const graph =
      tree.root === '/virtual'
        ? projectGraphFromTree(
            tree,
            readProjectAdoptionResolutions(tree, options.adoptionMap),
            defaultPlatform,
          )
        : await createProjectGraphAsync({ exitOnError: false });
    const diagnostics = await checkWorkspaceStructure(
      tree.root,
      graph,
      existingConfig ?? DEFAULT_MEGAMONO_CONFIG,
    );
    for (const rule of ADOPTION_STRUCTURAL_RULES) {
      lintAdoptionRatchets.push({
        rule,
        initialCount: diagnostics.filter(({ code }) => code === rule).length,
        targetSeverity: 'error',
      });
    }
  }
  const configuredPlatforms = new Set<string>();
  const adoptionResolutions = readProjectAdoptionResolutions(
    tree,
    options.adoptionMap,
  );
  const projectClassifications = new Map(
    [...projects.entries()].map(([name, project]) => [
      name,
      classifyProjectForAdoption(
        tree,
        name,
        project,
        adoptionResolutions,
        defaultPlatform,
        projects,
      ),
    ]),
  );
  const isApplication = (name: string) =>
    projectClassifications.get(name)?.kind === 'application';
  const projectsNeedingPlatform = [...projects.entries()].filter(
    ([name, project]) =>
      name !== 'megamono' &&
      name !== 'megamono-docs' &&
      isApplication(name) &&
      !projectClassifications.get(name)?.platform &&
      !(project.tags ?? []).some((tag) => tag.startsWith('platform:')),
  );
  if (
    modules.has('lint') &&
    projectsNeedingPlatform.length > 0 &&
    !defaultPlatform
  ) {
    throw new Error(
      `Existing applications require --defaultPlatform before initialization: ${projectsNeedingPlatform
        .map(([name]) => name)
        .sort()
        .join(', ')}`,
    );
  }

  for (const [name, project] of projects) {
    if (name === 'megamono' || name === 'megamono-docs') continue;
    const tags = new Set(project.tags ?? []);
    if (
      modules.has('lint') &&
      ![...tags].some((tag) => tag.startsWith('type:'))
    ) {
      tags.add(
        `type:${
          projectClassifications.get(name)?.type ??
          (isApplication(name) ? 'app' : 'util')
        }`,
      );
    }
    if (
      modules.has('lint') &&
      ![...tags].some((tag) => tag.startsWith('scope:'))
    ) {
      tags.add(`scope:${defaultScope}`);
    }
    if (modules.has('lint') && isApplication(name)) {
      if (![...tags].some((tag) => tag.startsWith('platform:'))) {
        tags.add(
          `platform:${projectClassifications.get(name)?.platform ?? defaultPlatform}`,
        );
      }
      if (![...tags].some((tag) => tag.startsWith('visibility:'))) {
        tags.add('visibility:internal');
      }
      for (const tag of inferAppTypeTags(treeFiles(tree), project.root, {
        name,
        tags: [...tags],
      }))
        tags.add(tag);
    }
    if (modules.has('lint')) {
      updateProjectConfiguration(tree, name, {
        ...project,
        tags: [...tags].sort(),
      });
    }
    for (const tag of tags) {
      if (tag.startsWith('platform:')) {
        configuredPlatforms.add(tag.slice('platform:'.length));
      }
    }
  }
  if (modules.has('ci')) {
    const expo = wireExpoValidation(tree, resolvedExpoProjects);
    if (expo.length > 0) configuredPlatforms.add('mobile');
    if (expo.length > 0)
      logger.warn(
        'Expo validation uses a locally installed expo-doctor compatible with each app SDK and Node version. Megamono does not install or upgrade it. Run each app’s expo-doctor target before building; direct EAS commands need their own checks.',
      );
  }
  const docsProjectHasHealth = Boolean(
    projects.get('megamono-docs')?.targets?.health,
  );
  const coreProjectNeedsHealth =
    modules.has('health') && !modules.has('docs') && !docsProjectHasHealth;
  const coreProjectCanUpdate = managedArtifactCanUpdate(
    tree,
    'core.project',
    '.megamono/project.json',
    planConfirmed,
  );
  if (!projects.has('megamono')) {
    addProjectConfiguration(tree, 'megamono', {
      root: '.megamono',
      projectType: 'application',
      tags: [
        'type:app',
        'scope:shared',
        'platform:node',
        'visibility:internal',
      ],
      targets: {
        check: {
          executor: '@megamono/plugin:check',
          // The checker consumes the complete graph and installed artifacts.
          // Explicit file lists alone cannot safely represent that contract.
          cache: false,
          inputs: [
            '{workspaceRoot}/megamono.json',
            '{workspaceRoot}/.megamono/artifacts.json',
            '{workspaceRoot}/package.json',
            ...packagePolicyInputs,
            { env: 'CI' },
            '{workspaceRoot}/nx.json',
            '{workspaceRoot}/docs/**/*.md',
            '{workspaceRoot}/**/package.json',
            '{workspaceRoot}/.agents/skills/**/*',
          ],
        },
        tidy: tidyTarget(tree),
        agents: agentsTarget(tree),
        import: importTarget(tree),
        'verify-runtime': verifyRuntimeTarget,
        'verify-dependencies': verifyDependenciesTarget,
        'verify-container': verifyContainerTarget,
        ...(coreProjectNeedsHealth ? { health: healthTarget } : {}),
      },
    });
  } else if (coreProjectCanUpdate) {
    ensureCheckInputs(tree);
    ensureTidyAndAgentsTargets(tree);
    ensureImportTarget(tree);
    ensureVerifyRuntimeTarget(tree);
    ensureVerifyDependenciesTarget(tree);
    ensureVerifyContainerTarget(tree);
    if (coreProjectNeedsHealth) ensureHealthTarget(tree);
  } else {
    logger.warn(
      'Megamono artifact core.project is modified or repository-owned; left .megamono/project.json unchanged. Set megamono:check cache to false: cached governance checks are not qualified for all graph, source, and installed-artifact changes. If you edited it, restore it from Git to get automatic updates again.',
    );
  }
  if (!tree.exists('.megamono/artifacts.json')) {
    writeArtifactRegistry(tree, readArtifactRegistry(tree));
  }
  const docsProject = modules.has('docs')
    ? artifactEntry(tree, 'docs.project')
    : undefined;
  const docsProjectCanUpdate =
    modules.has('docs') &&
    managedArtifactCanUpdate(
      tree,
      'docs.project',
      `${docsRoot}/project.json`,
      planConfirmed,
    );
  if (modules.has('docs') && docsProjectCanUpdate) {
    if (getProjects(tree).has('megamono-docs')) {
      updateProjectConfiguration(
        tree,
        'megamono-docs',
        docsProjectConfiguration(
          docsRoot,
          modules.has('health') || docsProjectHasHealth,
          docsContract.loader,
          docsContract.output,
        ),
      );
    } else {
      addProjectConfiguration(
        tree,
        'megamono-docs',
        docsProjectConfiguration(
          docsRoot,
          modules.has('health') || docsProjectHasHealth,
          docsContract.loader,
          docsContract.output,
        ),
      );
    }
  } else if (docsProject && docsProject.state !== 'ejected') {
    logger.warn(modifiedMessage(tree, docsProject));
  }

  const inferenceSupported = nxWorkspaceCapabilities(tree).major >= 18;
  const inference = inferenceSupported
    ? {
        ...(workspaceSurvey.manifests.extension.length > 0
          ? {
              extension: {
                plugin: '@megamono/nx-extension' as const,
                manifests: workspaceSurvey.manifests.extension,
              },
            }
          : {}),
        ...(workspaceSurvey.manifests.apple.length > 0
          ? {
              apple: {
                plugin: '@megamono/nx-apple' as const,
                manifests: workspaceSurvey.manifests.apple,
              },
            }
          : {}),
        ...(workspaceSurvey.manifests.cargo.length > 0
          ? {
              cargo: {
                plugin: '@megamono/nx-cargo' as const,
                manifests: workspaceSurvey.manifests.cargo,
              },
            }
          : {}),
        ...(workspaceSurvey.manifests.cloudflare.length > 0
          ? {
              cloudflare: {
                plugin: '@megamono/nx-cloudflare' as const,
                manifests: workspaceSurvey.manifests.cloudflare,
              },
            }
          : {}),
        ...(workspaceSurvey.manifests.render.length > 0
          ? {
              render: {
                plugin: '@megamono/nx-render' as const,
                manifests: workspaceSurvey.manifests.render,
              },
            }
          : {}),
      }
    : {};
  if (modules.has('inference') && Object.keys(inference).length > 0) {
    updateJson(tree, 'nx.json', (value) => {
      const plugins: unknown[] = Array.isArray(value.plugins)
        ? value.plugins
        : [];
      const hasRenderMapping = Object.keys(renderServiceProjects).length > 0;
      const configuredPlugins = withRenderMapping(
        plugins,
        renderServiceProjects,
      );
      const pluginNames = new Set(
        configuredPlugins.flatMap((plugin) =>
          typeof plugin === 'string'
            ? [plugin]
            : plugin && typeof plugin === 'object' && 'plugin' in plugin
              ? [String(plugin.plugin)]
              : [],
        ),
      );
      const additions = Object.values(inference)
        .filter(({ plugin }) => !pluginNames.has(plugin))
        .map(({ plugin }) => {
          const pluginOptions = {
            // The plugins use `shared` themselves when no scope is set.
            ...(defaultScope === 'shared' ? {} : { scope: defaultScope }),
            ...(plugin === '@megamono/nx-render' && hasRenderMapping
              ? { serviceProjects: renderServiceProjects }
              : {}),
          };
          return Object.keys(pluginOptions).length > 0
            ? { plugin, options: pluginOptions }
            : plugin;
        });
      return { ...value, plugins: [...configuredPlugins, ...additions] };
    });
  }
  // Inferred projects have no tags to read here. Unless this run registers
  // their plugin, keep the platforms megamono.json already records for them.
  for (const [manifest, platform] of [
    ['apple', 'apple'],
    ['cargo', 'rust'],
    ['cloudflare', 'worker'],
    ['extension', 'extension'],
  ] as const) {
    if (
      manifest in inference &&
      (modules.has('inference') || existingConfig?.platforms.includes(platform))
    )
      configuredPlatforms.add(platform);
  }
  if (configuredPlatforms.size === 0) {
    configuredPlatforms.add(defaultPlatform ?? 'node');
  }
  if (requestedPlatforms.length > 0) {
    configuredPlatforms.clear();
    for (const platform of requestedPlatforms)
      configuredPlatforms.add(platform);
  }

  const reductions = [
    ...(existingConfig?.adoption.reductions ?? []).filter(
      ({ module }) => !requestedModules.includes(module),
    ),
    ...adoptionPlan.reductions,
  ];
  const ratchets = new Map(
    (existingConfig?.adoption.ratchets ?? []).map((ratchet) => [
      ratchet.rule,
      ratchet,
    ]),
  );
  for (const ratchet of lintAdoptionRatchets) {
    if (!ratchets.has(ratchet.rule)) ratchets.set(ratchet.rule, ratchet);
  }
  const lintWarningRules = Object.fromEntries(
    lintAdoptionRatchets.map(({ rule }) => [rule, { severity: 'warning' }]),
  );
  const config = megamonoConfigSchema.parse({
    ...(existingConfig ?? DEFAULT_MEGAMONO_CONFIG),
    conventions: {
      ...(existingConfig?.conventions ?? DEFAULT_MEGAMONO_CONFIG.conventions),
      packageManager,
      rules: {
        ...lintWarningRules,
        ...(existingConfig?.conventions.rules ??
          DEFAULT_MEGAMONO_CONFIG.conventions.rules),
      },
    },
    scaffolding: existingConfig?.scaffolding ?? {
      web: { styling: detectWebStyling(tree) },
    },
    platforms: [...configuredPlatforms].sort(),
    ports:
      options.ports !== undefined
        ? configuredPorts
        : (existingConfig?.ports ?? {}),
    docs: {
      ...(existingConfig?.docs ?? DEFAULT_MEGAMONO_CONFIG.docs),
      root: docsRoot,
      loader: docsContract.loader,
      module: docsContract.module,
      output: docsContract.output,
      loaderMode: docsContract.loaderMode,
      ...newWorkspaceDocsLayout(tree, existingConfig, docsRoot),
    },
    adoption: {
      ...(existingConfig?.adoption ?? DEFAULT_MEGAMONO_CONFIG.adoption),
      modules: parseWorkspaceInitModules([...adoptedModules]),
      reductions,
      ratchets:
        existingConfig?.version === 2
          ? existingConfig.adoption.ratchets
          : ADOPTION_STRUCTURAL_RULES.flatMap((rule) => {
              const ratchet = ratchets.get(rule);
              return ratchet ? [ratchet] : [];
            }),
      inference: modules.has('inference')
        ? inferenceSupported
          ? inference
          : (existingConfig?.adoption.inference ?? {})
        : (existingConfig?.adoption.inference ?? {}),
    },
    services: {
      runner:
        options.serviceRunner ?? existingConfig?.services.runner ?? 'none',
      requirements:
        options.serviceRequirements !== undefined
          ? serviceRequirements
          : (existingConfig?.services.requirements ?? {}),
    },
    packageSources: {
      ...(existingConfig?.packageSources ??
        DEFAULT_MEGAMONO_CONFIG.packageSources),
      registries: packageRegistries,
    },
  });
  updateJson(tree, 'package.json', (manifest) => ({
    ...manifest,
    ...(typeof manifest.packageManager === 'string'
      ? { packageManager: manifest.packageManager }
      : options.bootstrap
        ? {
            packageManager: `${packageManager}@${compatibility.packageManagers[packageManager]}`,
          }
        : {}),
    ...(configuredReleaseProjects.length > 0
      ? {
          scripts: {
            ...(manifest.scripts ?? {}),
            ...(!manifest.scripts?.['megamono:yalc-publish']
              ? {
                  'megamono:yalc-publish': 'node .megamono/publish-yalc.mjs',
                }
              : {}),
          },
        }
      : {}),
  }));
  if (options.toolchainPin && options.toolchainPin !== 'none') {
    if (!options.toolchainNode) {
      throw new WorkspaceInitError(
        'decision-required',
        `toolchainNode is required when toolchainPin=${options.toolchainPin}.`,
      );
    }
    if (options.toolchainPin === 'nvmrc' || options.toolchainPin === 'both')
      tree.write('.nvmrc', `${options.toolchainNode}\n`);
    if (
      options.toolchainPin === 'node-version' ||
      options.toolchainPin === 'both'
    )
      tree.write('.node-version', `${options.toolchainNode}\n`);
  }
  if (configuredReleaseProjects.length > 0) {
    updateJson(tree, 'nx.json', (nx) => {
      const namedInputs = nx.namedInputs ?? {};
      const sharedGlobals = new Set<string>(namedInputs.sharedGlobals ?? []);
      sharedGlobals.add('{workspaceRoot}/.yalc/**/*');
      return {
        ...nx,
        namedInputs: {
          ...namedInputs,
          sharedGlobals: [...sharedGlobals].sort(),
        },
        ...(nx.release === undefined
          ? {
              release: {
                groups: {
                  workspace: {
                    projects: configuredReleaseProjects.map(({ name }) => name),
                    projectsRelationship: 'fixed',
                    releaseTag: { pattern: 'workspace@{version}' },
                  },
                },
              },
            }
          : {}),
      };
    });
  }
  tree.write('megamono.json', `${JSON.stringify(config, null, 2)}\n`);
  await applyDocsAdoptionMap(tree, docsAdoptionEntries);
  // Before the ESLint config is written: a new one brings its packages.
  const dependencyAssessments = workspaceInitDependencyAssessments(
    tree,
    modules,
    { bootstrap: options.bootstrap },
  );
  const eslintConfigPath = rootEslintConfig(tree);
  const eslintWiring =
    modules.has('lint') && lintCanWire
      ? wireEslintConfig(tree, config.version, options.bootstrap === true)
      : { imports: false, rules: false };
  if (options.bootstrap && modules.has('lint') && lintCanWire)
    addDeclarationMergingDefaults(tree);
  if (options.bootstrap) enableTypeScriptImportExtensions(tree);
  const docsLoaderTemplate = renderContentCollectionsConfig(docsRoot);
  const docsLoaderCanUpdate =
    modules.has('docs') && docsContract.loaderMode === 'create'
      ? applyManagedFileTemplate(
          tree,
          'docs.loader',
          docsContract.loader,
          docsLoaderTemplate,
          planConfirmed,
        )
      : false;
  const ignored = [
    '.nx/apple/',
    ...(adoptedModules.has('docs') ? [`${docsContract.output}/`] : []),
    '.megamono/graph.json',
    ...(adoptedModules.has('health') ? ['.megamono/health.json'] : []),
    ...(adoptedModules.has('release') && releaseProjects(tree).length > 0
      ? ['.yalc/', 'yalc.lock']
      : []),
  ];
  const ignoreTemplate = `\n${ignored.join('\n')}\n`;
  const gitignoreCanUpdate = applyManagedSectionTemplate(
    tree,
    'core.gitignore',
    '.gitignore',
    ignoreTemplate,
    IGNORE_SECTION_START,
    IGNORE_SECTION_END,
  );
  const prettierignoreCanUpdate = applyManagedSectionTemplate(
    tree,
    'core.prettierignore',
    '.prettierignore',
    `\n${[
      ...new Set([
        ...ignored,
        '.yalc/',
        'yalc.lock',
        'pnpm-lock.yaml',
        'package-lock.json',
        'npm-shrinkwrap.json',
        'yarn.lock',
        'bun.lock',
        'bun.lockb',
      ]),
    ].join('\n')}\n`,
    IGNORE_SECTION_START,
    IGNORE_SECTION_END,
  );
  const registryTemplate = renderPackageRegistrySection(packageRegistries);
  const registryCanUpdate =
    options.packageRegistries !== undefined
      ? applyManagedSectionTemplate(
          tree,
          'core.package-registries',
          '.npmrc',
          registryTemplate,
          REGISTRY_SECTION_START,
          REGISTRY_SECTION_END,
        )
      : false;
  if (modules.has('docs')) {
    const { tsconfig, paths } = docsTypePaths(tree, docsContract);
    if (tsconfig)
      updateJson(tree, tsconfig, (value) => ({
        ...value,
        compilerOptions: {
          ...value.compilerOptions,
          paths: { ...value.compilerOptions?.paths, ...paths },
        },
      }));
  }
  const files: Readonly<Record<string, string>> = {
    ...(modules.has('docs')
      ? {
          [`${docsRoot}/INDEX.md`]:
            '# Repository documentation index\n\n[Design handoff](design/README.md) — visual references, tokens, and spec mappings (outside the lifecycle corpus).\n',
          [`${docsRoot}/archives/INDEX.md`]: '# Archived documentation index\n',
        }
      : {}),
    ...(modules.has('agents')
      ? {
          [`${docsRoot}/DESIGN.md`]:
            '# Design\n\n## Direction\n\n## Influences\n\n## Not this\n\n## System\n\n## Visual references\n\nKeep tokens, boards, screenshots, and their spec mappings in `design/` when the docs module is adopted. Declare which token source is authoritative.\n',
        }
      : {}),
    ...(modules.has('skills') ? { '.agents/skills/.gitkeep': '' } : {}),
  };
  for (const [path, content] of Object.entries(files)) {
    if (!tree.exists(path)) tree.write(path, content);
  }
  if (modules.has('docs')) {
    for (const [, path] of docsStructureArtifacts) tree.write(path, '');
    for (const file of designSeeds) {
      if (file.created) tree.write(file.target, file.content);
    }
  }
  if (modules.has('skills')) logManagedSkills(applyManagedSkillTemplates(tree));
  const healthTargetName =
    modules.has('docs') || docsProjectHasHealth
      ? 'megamono-docs:health'
      : 'megamono:health';
  const healthWorkflow = renderHealthWorkflow(
    config.health.cadence === 'disabled' ? 'weekly' : config.health.cadence,
    healthTargetName,
    packageManager,
    workflowToolchain(tree, packageManager),
  );
  const healthCanUpdate =
    modules.has('health') && config.health.cadence !== 'disabled'
      ? applyManagedFileTemplate(
          tree,
          'health.workflow',
          '.github/workflows/megamono-health.yml',
          healthWorkflow,
          planConfirmed,
        )
      : false;
  const ciWorkflow = renderCiWorkflow(
    configuredPlatforms,
    packageManager,
    workflowToolchain(tree, packageManager),
    config.adoption.modules.includes('docs'),
    ciMode === 'reusable',
  );
  const ciCanUpdate = ciShouldGenerate
    ? applyManagedFileTemplate(
        tree,
        'ci.affected',
        ciTarget,
        ciWorkflow,
        planConfirmed,
      )
    : false;
  const releaseWorkflow = renderReleaseWorkflow(
    configuredReleaseProjects,
    packageManager,
    workflowToolchain(tree, packageManager),
  );
  const releaseWorkflowCanUpdate =
    configuredReleaseProjects.length > 0
      ? applyManagedFileTemplate(
          tree,
          'release.workflow',
          '.github/workflows/megamono-release.yml',
          releaseWorkflow,
          planConfirmed,
        )
      : false;
  const yalcPublisher = renderYalcPublisher(
    configuredReleaseProjects,
    packageManager,
  );
  const yalcPublisherCanUpdate =
    configuredReleaseProjects.length > 0
      ? applyManagedFileTemplate(
          tree,
          'release.yalc-publisher',
          '.megamono/publish-yalc.mjs',
          yalcPublisher,
          planConfirmed,
        )
      : false;
  // The rules depend on which modules are adopted, and the map on the whole
  // workspace, so every run refreshes them once `agents` is adopted.
  const agentsSource = tree.read(AGENTS_PATH, 'utf8');
  if (
    (modules.has('agents') || adoptedModules.has('agents')) &&
    !isReadable(workspaceFilesInTree(tree), AGENTS_PATH)
  )
    throw new WorkspaceInitError(
      'conflict',
      `Nothing was changed. ${encodingProblem(AGENTS_PATH)}, then run workspace-init again.`,
    );
  const agentsContext =
    modules.has('agents') ||
    (adoptedModules.has('agents') && agentsSource !== null)
      ? readAgentsContext(
          workspaceFilesInTree(tree),
          await projectsForAgents(tree),
        )
      : undefined;
  // The refresh at the end removes what nothing needs. It has the whole graph.
  const notes =
    agentsContext &&
    planNotes(
      workspaceFilesInTree(tree),
      readArtifactRegistry(tree),
      agentsContext,
      { prune: false, restore: modules.has('agents') },
    );
  const agents =
    agentsContext &&
    applyAgentsSections(
      agentsSource,
      renderAgentsSections({ ...agentsContext, notePaths: notes?.paths }),
      readArtifactRegistry(tree).artifacts,
    );
  for (const warning of agents?.warnings ?? []) logger.warn(warning);
  for (const id of agents?.edited ?? [])
    logger.warn(editedSectionMessage(id, agentNxInTree(tree), agentsSource));
  for (const note of notes?.statuses ?? []) {
    const problem = noteProblem(note, agentNxInTree(tree), (path) =>
      tree.read(path, 'utf8'),
    );
    if (problem) logger.warn(problem);
  }
  if (
    modules.has('agents') &&
    !artifactIsEjected(tree, 'agents.claude-pointer') &&
    !tree.exists('CLAUDE.md')
  ) {
    tree.write('CLAUDE.md', '@AGENTS.md\n');
  }
  const pluginVersion = readPluginVersion();
  const developmentDependencies = {
    ...(modules.has('inference') && 'extension' in inference
      ? {
          '@megamono/nx-extension': inferenceDependencyVersion(
            tree,
            '@megamono/nx-extension',
            pluginVersion,
          ),
        }
      : {}),
    ...Object.fromEntries(
      dependencyAssessments
        .filter(({ action }) => action === 'add')
        .map(({ name, range }) => [name, range]),
    ),
    ...(modules.has('inference') && 'apple' in inference
      ? {
          '@megamono/nx-apple': inferenceDependencyVersion(
            tree,
            '@megamono/nx-apple',
            pluginVersion,
          ),
        }
      : {}),
    ...(modules.has('inference') && 'cargo' in inference
      ? {
          '@megamono/nx-cargo': inferenceDependencyVersion(
            tree,
            '@megamono/nx-cargo',
            pluginVersion,
          ),
        }
      : {}),
    ...(modules.has('inference') && 'cloudflare' in inference
      ? {
          '@megamono/nx-cloudflare': inferenceDependencyVersion(
            tree,
            '@megamono/nx-cloudflare',
            pluginVersion,
          ),
        }
      : {}),
    ...(modules.has('inference') && 'render' in inference
      ? {
          '@megamono/nx-render': inferenceDependencyVersion(
            tree,
            '@megamono/nx-render',
            pluginVersion,
          ),
        }
      : {}),
  };
  Object.assign(developmentDependencies, localInference?.dependencies);
  const hasDependencies = Object.keys(developmentDependencies).length > 0;
  const installTask = hasDependencies
    ? addDependenciesToPackageJson(tree, {}, developmentDependencies)
    : () => undefined;
  await formatFiles(tree);
  for (const [path, bytes] of existingDesignAssets) tree.write(path, bytes);
  for (const [path, bytes] of existingExpoConfigs) tree.write(path, bytes);
  // Written after formatting: the text around the sections is the repository's.
  if (agents && agents.written.size > 0) tree.write(AGENTS_PATH, agents.source);

  registerFileArtifact(
    tree,
    {
      id: 'config.workspace',
      module: 'baseline',
      mode: 'seeded',
      target: 'megamono.json',
      ejectable: false,
      claimExisting: created.config,
    },
    pluginVersion,
  );
  registerFileArtifact(
    tree,
    {
      id: 'core.project',
      module: 'baseline',
      mode: 'managed',
      target: '.megamono/project.json',
      ejectable: false,
      claimExisting: created.project || Boolean(existingConfig),
      allowManagedUpdate: coreProjectCanUpdate,
    },
    pluginVersion,
  );
  for (const [id, target, allowManagedUpdate] of [
    ['core.gitignore', '.gitignore', gitignoreCanUpdate],
    ['core.prettierignore', '.prettierignore', prettierignoreCanUpdate],
  ] as const) {
    registerFileArtifact(
      tree,
      {
        id,
        module: 'baseline',
        mode: 'managed-section',
        target,
        ejectable: true,
        startDelimiter: IGNORE_SECTION_START,
        endDelimiter: IGNORE_SECTION_END,
        templateContent: ignoreTemplate,
        claimExisting: allowManagedUpdate,
        allowManagedUpdate,
      },
      pluginVersion,
    );
  }
  if (registryCanUpdate || artifactEntry(tree, 'core.package-registries')) {
    registerFileArtifact(
      tree,
      {
        id: 'core.package-registries',
        module: 'baseline',
        mode: 'managed-section',
        target: '.npmrc',
        ejectable: true,
        startDelimiter: REGISTRY_SECTION_START,
        endDelimiter: REGISTRY_SECTION_END,
        templateContent: registryTemplate,
        claimExisting: registryCanUpdate,
        allowManagedUpdate: registryCanUpdate,
      },
      pluginVersion,
    );
  }
  if (modules.has('lint')) {
    for (const [id, startDelimiter, endDelimiter, updated] of [
      [
        'lint.eslint-imports',
        ESLINT_IMPORTS_START,
        ESLINT_IMPORTS_END,
        eslintWiring.imports,
      ],
      [
        'lint.eslint-rules',
        ESLINT_RULES_START,
        ESLINT_RULES_END,
        eslintWiring.rules,
      ],
    ] as const) {
      if (!updated && !artifactEntry(tree, id)) continue;
      registerFileArtifact(
        tree,
        {
          id,
          module: 'lint',
          mode: 'managed-section',
          target: eslintConfigPath,
          ejectable: true,
          startDelimiter,
          endDelimiter,
          claimExisting: updated,
          allowManagedUpdate: updated,
        },
        pluginVersion,
      );
    }
    if (created.eslint) {
      registerFileArtifact(
        tree,
        {
          id: 'lint.eslint-config-file',
          module: 'lint',
          mode: 'seeded',
          target: eslintConfigPath,
          ejectable: false,
          claimExisting: true,
        },
        pluginVersion,
      );
    }
  }
  if (modules.has('docs')) {
    registerFileArtifact(
      tree,
      {
        id: 'docs.project',
        module: 'docs',
        mode: 'managed',
        target: `${docsRoot}/project.json`,
        ejectable: true,
        claimExisting: created.docsProject,
        allowManagedUpdate: docsProjectCanUpdate,
      },
      pluginVersion,
    );
    if (docsContract.loaderMode === 'create') {
      registerFileArtifact(
        tree,
        {
          id: 'docs.loader',
          module: 'docs',
          mode: 'managed',
          target: docsContract.loader,
          ejectable: true,
          templateContent: docsLoaderTemplate,
          claimExisting: created.docsLoader,
          allowManagedUpdate: docsLoaderCanUpdate,
        },
        pluginVersion,
      );
    }
    for (const [id, target, wasCreated] of [
      ['docs.index', `${docsRoot}/INDEX.md`, created.docsIndex],
      [
        'docs.archive-index',
        `${docsRoot}/archives/INDEX.md`,
        created.docsArchiveIndex,
      ],
    ] as const) {
      registerFileArtifact(
        tree,
        {
          id,
          module: 'docs',
          mode: 'derived',
          target,
          ejectable: false,
          claimExisting: wasCreated,
        },
        pluginVersion,
      );
    }
    for (const [id, target] of docsStructureArtifacts) {
      registerFileArtifact(
        tree,
        {
          id,
          module: 'docs',
          mode: 'derived',
          target,
          ejectable: false,
          claimExisting: true,
          allowManagedUpdate: true,
        },
        pluginVersion,
      );
    }
    for (const file of designSeeds) {
      if (!file.created) continue;
      registerFileArtifact(
        tree,
        {
          id: file.id,
          module: 'docs',
          mode: 'seeded',
          target: file.target,
          ejectable: false,
          claimExisting: true,
        },
        pluginVersion,
      );
    }
  }
  if (notes && notes.entries.length > 0) {
    writeNoteFiles(tree, notes.files);
    writeArtifactRegistry(
      tree,
      withNoteEntries(readArtifactRegistry(tree), notes),
    );
  }
  if (agents) {
    for (const { id, startDelimiter, endDelimiter } of AGENTS_SECTIONS) {
      if (!agents.written.has(id)) continue;
      registerFileArtifact(
        tree,
        {
          id,
          module: 'agents',
          mode: 'managed-section',
          target: AGENTS_PATH,
          ejectable: true,
          startDelimiter,
          endDelimiter,
          claimExisting: true,
          allowManagedUpdate: true,
        },
        pluginVersion,
      );
    }
  }
  if (modules.has('agents')) {
    if (created.agents) {
      registerFileArtifact(
        tree,
        {
          id: 'agents.instructions-file',
          module: 'agents',
          mode: 'seeded',
          target: 'AGENTS.md',
          ejectable: false,
          claimExisting: true,
        },
        pluginVersion,
      );
    }
    if (created.claude) {
      registerFileArtifact(
        tree,
        {
          id: 'agents.claude-pointer',
          module: 'agents',
          mode: 'managed',
          target: 'CLAUDE.md',
          ejectable: true,
          templateContent: '@AGENTS.md\n',
          claimExisting: true,
        },
        pluginVersion,
      );
    }
    if (created.design) {
      registerFileArtifact(
        tree,
        {
          id: 'docs.design',
          module: 'agents',
          mode: 'seeded',
          target: `${docsRoot}/DESIGN.md`,
          ejectable: false,
          claimExisting: true,
        },
        pluginVersion,
      );
    }
  }
  if (ciShouldGenerate) {
    registerFileArtifact(
      tree,
      {
        id: 'ci.affected',
        module: 'ci',
        mode: 'managed',
        target: ciTarget,
        ejectable: true,
        templateContent: ciWorkflow,
        claimExisting: created.ci,
        allowManagedUpdate: ciCanUpdate,
      },
      pluginVersion,
    );
  }
  if (configuredReleaseProjects.length > 0) {
    registerFileArtifact(
      tree,
      {
        id: 'release.workflow',
        module: 'release',
        mode: 'managed',
        target: '.github/workflows/megamono-release.yml',
        ejectable: true,
        templateContent: releaseWorkflow,
        claimExisting: created.releaseWorkflow,
        allowManagedUpdate: releaseWorkflowCanUpdate,
      },
      pluginVersion,
    );
    registerFileArtifact(
      tree,
      {
        id: 'release.yalc-publisher',
        module: 'release',
        mode: 'managed',
        target: '.megamono/publish-yalc.mjs',
        ejectable: true,
        templateContent: yalcPublisher,
        claimExisting: created.yalcPublisher,
        allowManagedUpdate: yalcPublisherCanUpdate,
      },
      pluginVersion,
    );
  }
  if (modules.has('health') && config.health.cadence !== 'disabled') {
    registerFileArtifact(
      tree,
      {
        id: 'health.workflow',
        module: 'health',
        mode: 'managed',
        target: '.github/workflows/megamono-health.yml',
        ejectable: true,
        templateContent: healthWorkflow,
        claimExisting: created.health,
        allowManagedUpdate: healthCanUpdate,
      },
      pluginVersion,
    );
  }

  const completion = renderWorkspaceInitCompletion(
    adoptionPlan,
    healthTargetName,
  );
  if (!preview)
    assertStaysInside(tree, [
      // The callback below writes these after the tree is on disk.
      ...(modules.has('skills') &&
      skillsProjectionIsMissing(tree.root, readArtifactRegistry(tree))
        ? [dirname(SKILLS_PROJECTION_PATH), ARTIFACT_REGISTRY_PATH]
        : []),
    ]);
  logger.info(completion);
  if (options.report) tree.write(options.report, completion);

  const postFlushTasks = [
    ...(localInference
      ? [
          {
            id: 'install-inferred-yalc-closure',
            retry: `yalc add ${localInference.packages.join(' ')} --dev --no-pure`,
            run: localInference.install,
          },
        ]
      : []),
    ...(hasDependencies
      ? [
          {
            id: 'install-dependencies',
            retry: `${packageManager} install`,
            run: installTask,
          },
        ]
      : []),
  ];
  const externalCommands = createWorkspaceInitPostFlushCallback(
    tree.root,
    postFlushTasks,
  );
  return runTasksInSerial(
    externalCommands,
    ...(modules.has('skills')
      ? [linkSkillsCallback(tree.root, pluginVersion, planConfirmed)]
      : []),
    ...(agents && (agents.written.size > 0 || notes)
      ? [() => refreshAgentsSectionsAfterSetup(tree.root)]
      : []),
  );
}

export default workspaceInitGenerator;
