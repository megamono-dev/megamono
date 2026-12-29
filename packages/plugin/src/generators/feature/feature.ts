import {
  installPackagesTask,
  logger,
  readJson,
  type GeneratorCallback,
  type Tree,
} from '@nx/devkit';
import { parse as parseYaml } from 'yaml';
import {
  planAgentsMap,
  updatesAgentsMap,
  type PlannedProject,
} from '../../lib/agents/generator';
import { isMegamonoProject } from '../../lib/agents/context';
import { blockedPath } from '../../lib/blocked-path';
import { boundaryConstraints } from '../../lib/boundary-policy';
import { megamonoConfigSchema, type MegamonoConfig } from '../../lib/config';
import {
  isDocumentProjectName,
  validateRepositoryDocs,
  type RepositoryDocument,
} from '../../lib/docs';
import { featureDocsSection } from '../../lib/feature-docs';
import { healthUsesDocs } from '../../lib/health';
import { keepLineEndings } from '../../lib/managed-artifacts';
import {
  missingNxPackages,
  missingNxPackagesNote,
} from '../../lib/nx-library-packages';
import { packageManagerAdapter } from '../../lib/package-manager';
import { resolvedProjects } from '../../lib/resolved-projects';
import { includedByWorkspace } from '../../lib/workspace-dependency-verification';
import {
  assertWorkspaceMutationGitPreflight,
  cliInstallChanges,
  collectWorkspaceInitHostState,
  isHostedWorkspaceTree,
} from '../../lib/workspace-init-preflight';
import { workspaceScope } from '../../lib/workspace-scope';
import { planRecord } from '../docs-plan/docs-plan';
import {
  stageDocsIndexes,
  writeRecord,
  type RecordDefinition,
} from '../docs-record';
import { specRecord } from '../docs-spec/docs-spec';
import {
  blockedLibrary,
  createLibrary,
  libraryConflict,
  planLibrary,
  plannedLibraryProject,
  starterExport,
  type LibraryPlan,
} from '../library/library';
import type { FeatureGeneratorSchema } from './schema';

const slug = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const LIBRARY_PLATFORMS = ['web', 'node', 'mobile', 'worker'] as const;
const COMPANIONS = ['ui', 'data'] as const;
type Platform = NonNullable<FeatureGeneratorSchema['platform']>;
type Companion = (typeof COMPANIONS)[number];

/** Who the feature is for, and the tags that follow from it. */
interface FeatureTarget {
  readonly app?: PlannedProject;
  readonly scope: string;
  readonly platform: Platform;
}

interface FeatureDocs {
  readonly documents: readonly RepositoryDocument[];
  readonly spec: RecordDefinition;
  readonly plan: RecordDefinition;
}

function tagValue(
  { tags = [] }: Pick<PlannedProject, 'tags'>,
  family: string,
): string | undefined {
  return tags
    .find((tag) => tag.startsWith(`${family}:`))
    ?.slice(family.length + 1);
}

function sentence(name: string): string {
  const words = name.replaceAll('-', ' ');
  return `${words[0].toUpperCase()}${words.slice(1)}`;
}

function parseCompanions(value: string | undefined): readonly Companion[] {
  if (value === undefined) return [];
  const names = value.split(',').map((name) => name.trim());
  if (names.some((name) => !COMPANIONS.includes(name as Companion)))
    throw new Error(`--with takes ui, data or ui,data, not ${value}.`);
  return COMPANIONS.filter((name) => names.includes(name));
}

function isApp(project: PlannedProject): boolean {
  return (
    !project.tags?.includes('role:e2e') &&
    !/-e2e$/.test(project.name) &&
    (project.projectType === 'application' ||
      tagValue(project, 'type') === 'app')
  );
}

/** The platform tag a TypeScript library for this app can have. */
function appPlatform(tree: Tree, app: PlannedProject): Platform {
  const platform = tagValue(app, 'platform');
  if (!platform)
    throw new Error(
      `${app.name} has no platform tag. Tag it, or add --platform=<${['neutral', ...LIBRARY_PLATFORMS].join('|')}>.`,
    );
  const own = LIBRARY_PLATFORMS.find((name) => name === platform);
  if (own) return own;
  // An extension or a Tauri app can still import code that has no platform.
  if (tree.exists(`${app.root}/package.json`)) return 'neutral';
  throw new Error(
    `${app.name} is a ${platform} app with no package.json, so it can't import a feature library. Those are TypeScript.`,
  );
}

async function resolveTarget(
  tree: Tree,
  options: FeatureGeneratorSchema,
  docsRoot: string,
): Promise<FeatureTarget> {
  const { app: name, scope, platform } = options;
  if (
    platform !== undefined &&
    platform !== 'neutral' &&
    !LIBRARY_PLATFORMS.includes(platform)
  )
    throw new Error(
      `--platform takes ${['neutral', ...LIBRARY_PLATFORMS].join(', ')}, not ${platform}.`,
    );
  if (name === undefined && scope && platform) return { scope, platform };
  const projects = [...(await resolvedProjects(tree))].map(
    ([projectName, { root, projectType, tags, targets }]): PlannedProject => ({
      name: projectName,
      root,
      projectType,
      tags,
      targets,
    }),
  );
  const apps = projects.filter(
    (project) => isApp(project) && !isMegamonoProject(project, docsRoot),
  );
  const names = apps.map((project) => project.name).sort();
  const known = names.length
    ? `The apps here are ${names.join(', ')}.`
    : 'There are no apps here yet.';
  if (name === undefined)
    throw new Error(
      `Which app will use this feature? Add --app=<project>. ${known} For a feature that several apps will use, add --scope and --platform instead.`,
    );
  const app = projects.find((project) => project.name === name);
  if (!app) throw new Error(`There's no project called ${name}. ${known}`);
  if (!apps.includes(app)) throw new Error(`${name} isn't an app. ${known}`);
  const selected = scope ?? tagValue(app, 'scope');
  if (!selected)
    throw new Error(
      `${name} has no scope tag. Tag it, or add --scope=<scope>.`,
    );
  return {
    app,
    scope: selected,
    platform: platform ?? appPlatform(tree, app),
  };
}

function planLibraries(
  tree: Tree,
  options: FeatureGeneratorSchema,
  { scope, platform }: FeatureTarget,
  config: MegamonoConfig,
): readonly LibraryPlan[] {
  // The naming rule covers every Node feature, whether or not its app is Nest.
  const nest = platform === 'node' && config.conventions.nestFeatureLibraries;
  const workspace = workspaceScope(readJson(tree, 'package.json'));
  const base =
    nest && !options.name.startsWith('nest-')
      ? `nest-${options.name}`
      : options.name;
  return (['feature', ...parseCompanions(options.with)] as const).map((type) =>
    planLibrary(tree, {
      name: type === 'feature' ? base : `${base}-${type}`,
      type,
      scope,
      platform,
      ...(nest && slug.test(workspace) ? { packageScope: workspace } : {}),
      ...(options.skipInstall ? { skipInstall: true } : {}),
    }),
  );
}

/** Whether the app may import the feature, by the repo's own import rules. */
function assertImportable(
  { app, platform }: FeatureTarget,
  [feature]: readonly LibraryPlan[],
): void {
  if (!app) return;
  const own = tagValue(app, 'platform');
  if (own && platform !== 'neutral' && platform !== own)
    throw new Error(
      `${app.name} runs on ${own}, so it can't import a ${platform} library. Use --platform=neutral, or leave --platform out.`,
    );
  if (
    boundaryConstraints(app.tags ?? [], feature.tags).includes(
      'module-boundaries:scope-direction',
    )
  )
    throw new Error(
      `${app.name} is in scope:${tagValue(app, 'scope')}, so it can't import a library in ${feature.tags[0]}. Use --scope=shared, or leave --scope out.`,
    );
}

async function planDocs(
  tree: Tree,
  options: FeatureGeneratorSchema,
  { app }: FeatureTarget,
  libraries: readonly LibraryPlan[],
  config: MegamonoConfig,
): Promise<FeatureDocs> {
  if (!healthUsesDocs(config))
    throw new Error(
      'This repo has no Megamono docs for the spec and the plan. Set them up with megamono add docs, or add --no-docs to create only the library.',
    );
  // Docs name projects as Nx does, and a spec for another name points nowhere.
  if (app && !isDocumentProjectName(app.name))
    throw new Error(
      `Nothing was written. Docs can only name a project like web or @acme/web, and this one is called ${app.name}. Rename the project, or add --no-docs to create only the library.`,
    );
  // Anything already wrong would stop the index after the files are written.
  const { documents, diagnostics } = await validateRepositoryDocs(
    tree.root,
    config,
  );
  const errors = diagnostics.filter(({ severity }) => severity === 'error');
  if (errors.length > 0)
    throw new Error(
      `Nothing was written. Fix the docs first, or add --no-docs to create only the library:\n\n${errors
        .slice(0, 5)
        .map(({ path, message }) =>
          path ? `- ${config.docs.root}/${path}: ${message}` : `- ${message}`,
        )
        .join(
          '\n',
        )}${errors.length > 5 ? `\n- and ${errors.length - 5} more` : ''}\n\nTo see them all, run: ${packageManagerAdapter(config.conventions.packageManager).agentNx} run megamono-docs:validate`,
    );
  const title = options.title?.trim() || sentence(options.name);
  const names = libraries.map(({ name }) => name);
  const projects = app ? [app.name, ...names] : names;
  const spec = specRecord(tree, { project: projects[0], projects, title });
  return {
    documents,
    spec: {
      ...spec,
      sections: spec.sections.flatMap((section) =>
        section === 'Scope'
          ? [
              section,
              {
                title: 'Where the code lives',
                body: whereTheCodeLives(libraries, app),
              },
            ]
          : [section],
      ),
    },
    plan: planRecord(tree, { project: projects[0], title }, projects),
  };
}

function whereTheCodeLives(
  libraries: readonly LibraryPlan[],
  app: PlannedProject | undefined,
): string {
  return [
    '| Library | Folder | Import path |',
    '| --- | --- | --- |',
    ...libraries.map(
      ({ name, root, importPath }) =>
        `| \`${name}\` | \`${root}\` | \`${importPath}\` |`,
    ),
    '',
    app
      ? `\`${app.name}\`, in \`${app.root}\`, uses \`${libraries[0].name}\`.`
      : `Several apps can use \`${libraries[0].name}\`.`,
  ].join('\n');
}

/** Name everything that would stop a write, so one run is enough to see it all. */
function assertNothingInTheWay(
  tree: Tree,
  libraries: readonly LibraryPlan[],
  docs: FeatureDocs | undefined,
  docsRoot: string,
): void {
  const found = [
    ...libraries.flatMap(
      (library) =>
        libraryConflict(tree, library) ?? blockedLibrary(tree, library) ?? [],
    ),
    ...(docs
      ? [docs.spec, docs.plan].flatMap(({ id, path }) => {
          if (tree.exists(path)) return [`the document ${path} already exists`];
          const same = docs.documents.find(({ data }) => data.id === id);
          return same
            ? [`${docsRoot}/${same.relativePath} already has the ID ${id}`]
            : (blockedPath(tree, path) ?? []);
        })
      : []),
  ];
  if (found.length > 0)
    throw new Error(
      `Nothing was written, because of this:\n\n${found.map((entry) => `- ${entry}`).join('\n')}\n\nChoose another feature name${docs ? ', or another --title if only a document is in the way' : ''}.`,
    );
}

function renderPlan(
  { app }: FeatureTarget,
  libraries: readonly LibraryPlan[],
  docs: FeatureDocs | undefined,
): string {
  return [
    '# Megamono feature plan',
    '',
    ...(app ? [`- App: ${app.name}`] : []),
    ...libraries.map(
      ({ name, root, importPath, tags }) =>
        `- Library: ${name} in ${root}, imported as ${importPath} (${tags.join(', ')})`,
    ),
    ...(docs
      ? [
          `- Spec: ${docs.spec.id} in ${docs.spec.path}`,
          `- Plan: ${docs.plan.id} in ${docs.plan.path}`,
        ]
      : ['- Docs: none']),
    '',
  ].join('\n');
}

/** Whether the package manager links this folder, so a manifest can name it. */
function isWorkspacePackage(tree: Tree, root: string): boolean {
  const { workspaces } = readJson<{
    workspaces?: string[] | { packages?: string[] };
  }>(tree, 'package.json');
  const pnpm = parseYaml(tree.read('pnpm-workspace.yaml', 'utf8') ?? '') as {
    packages?: string[];
  } | null;
  return includedByWorkspace(root, [
    ...(Array.isArray(workspaces) ? workspaces : (workspaces?.packages ?? [])),
    ...(pnpm?.packages ?? []),
  ]);
}

/** Nx refuses to build until tsconfig references match a new import. */
function syncsTypeScript(tree: Tree): boolean {
  const { plugins = [] } = readJson<{
    plugins?: (string | { plugin: string })[];
  }>(tree, 'nx.json');
  return plugins.some(
    (entry) =>
      (typeof entry === 'string' ? entry : entry.plugin) ===
      '@nx/js/typescript',
  );
}

/** How an app starts using the feature. The generator never edits the app. */
function wiringSteps(
  tree: Tree,
  { app }: FeatureTarget,
  { root, importPath }: LibraryPlan,
  config: MegamonoConfig,
): readonly string[] {
  const adapter = packageManagerAdapter(config.conventions.packageManager);
  const exported = starterExport(tree, root);
  const importLine = exported
    ? `import { ${exported} } from '${importPath}';`
    : `import '${importPath}';`;
  const manifest = `${app?.root ?? '<app>'}/package.json`;
  const module =
    app &&
    ['src/app/app.module.ts', 'src/app.module.ts']
      .map((path) => `${app.root}/${path}`)
      .find((path) => tree.exists(path));
  return [
    ...((!app || tree.exists(manifest)) && isWorkspacePackage(tree, root)
      ? [
          `Add \`"${importPath}": "${adapter.workspaceDependency('*')}"\` to \`dependencies\` in \`${manifest}\`, then run \`${adapter.install}\`.`,
        ]
      : []),
    `Import it where the app needs it: \`${importLine}\``,
    ...(syncsTypeScript(tree)
      ? [`Run \`${adapter.agentNx} sync\` to update the TypeScript references.`]
      : []),
    ...(module
      ? [
          `The library starts without a Nest module. Once it exports one, import that instead, and add it to \`imports\` in \`${module}\`.`,
        ]
      : []),
  ];
}

function planSections(
  { app }: FeatureTarget,
  libraries: readonly LibraryPlan[],
  spec: RecordDefinition,
  wiring: readonly string[],
): RecordDefinition['sections'] {
  const step = (text: string, details: readonly string[] = []) =>
    [`- [ ] ${text}`, ...details.map((detail) => `  - ${detail}`)].join('\n');
  return [
    { title: 'Outcome', body: `This plan builds \`${spec.id}\`.` },
    {
      title: 'Work',
      body: [
        ...libraries.map(({ name, root }) =>
          step(`Build \`${name}\` in \`${root}\``),
        ),
        step(
          app
            ? `Wire into \`${app.name}\``
            : 'Wire into each app that needs it',
          wiring,
        ),
      ].join('\n'),
    },
    {
      title: 'Verification',
      body: `Every item under "Acceptance criteria" in \`${spec.id}\` passes.`,
    },
  ];
}

async function generateFeature(
  tree: Tree,
  options: FeatureGeneratorSchema,
): Promise<GeneratorCallback> {
  if (!tree.exists('megamono.json'))
    throw new Error('Run megamono init before adding features.');
  const config = megamonoConfigSchema.parse(readJson(tree, 'megamono.json'));
  if (!slug.test(options.name ?? ''))
    throw new Error(
      'A feature needs a name in kebab case, such as billing or customer-portal.',
    );
  const target = await resolveTarget(tree, options, config.docs.root);
  const libraries = planLibraries(tree, options, target, config);
  const [feature] = libraries;
  assertImportable(target, libraries);
  // A dry run still puts the files in Nx's tree, so Nx can list them.
  const listOnly = process.env.NX_DRY_RUN === 'true';
  if (isHostedWorkspaceTree(tree) && !listOnly && !options.dryRun)
    assertWorkspaceMutationGitPreflight(
      await collectWorkspaceInitHostState(tree.root),
      'Feature addition',
      { allowedChanges: cliInstallChanges() },
    );
  const docs =
    options.docs === false
      ? undefined
      : await planDocs(tree, options, target, libraries, config);
  assertNothingInTheWay(tree, libraries, docs, config.docs.root);
  logger.info(renderPlan(target, libraries, docs));
  await planAgentsMap(tree, {
    projects: libraries.map(plannedLibraryProject),
  });
  const planned = listOnly || options.dryRun === true;
  const missing = planned ? missingNxPackages() : [];
  if (missing.length)
    logger.info(
      missingNxPackagesNote(
        missing,
        packageManagerAdapter(config.conventions.packageManager),
      ),
    );
  if (missing.length || (planned && !listOnly)) return () => undefined;

  for (const library of libraries) await createLibrary(tree, library, true);
  const wiring = wiringSteps(tree, target, feature, config);
  if (docs) {
    await writeRecord(tree, docs.spec);
    const plan = {
      ...docs.plan,
      data: { ...docs.plan.data, references: [docs.spec.id] },
      sections: planSections(target, libraries, docs.spec, wiring),
    };
    await writeRecord(tree, plan);
    for (const { root } of libraries) {
      const readme = tree.read(`${root}/README.md`, 'utf8') ?? '';
      tree.write(
        `${root}/README.md`,
        keepLineEndings(
          readme,
          `${readme.trimEnd()}\n\n${featureDocsSection({ spec: docs.spec.id, plan: plan.id })}`,
        ),
      );
    }
    await stageDocsIndexes(tree, config, docs.documents, [docs.spec, plan]);
  }
  logger.info(
    `## Wire it into ${target.app?.name ?? 'each app that needs it'}\n\n${wiring.map((step) => `- ${step.replaceAll('`', '')}`).join('\n')}\n`,
  );
  return options.skipInstall
    ? () => undefined
    : () => installPackagesTask(tree, true);
}

export const featureGenerator = updatesAgentsMap(generateFeature);

export default featureGenerator;
