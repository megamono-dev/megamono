import {
  DependencyType,
  normalizePath,
  validateDependency,
  type CreateDependencies,
  type CreateNodes,
  type ProjectConfiguration,
  type RawProjectGraphDependency,
} from '@nx/devkit';
import { existsSync, readFileSync } from 'node:fs';
import { basename, resolve } from 'node:path';
import { inferAppTypeTags, workspaceFiles } from './app-type';
import {
  PROJECT_NOTES_METADATA_KEY,
  type ProjectNotesMetadata,
} from './project-notes';
import {
  collectWranglerConfigs,
  type CloudflareDiagnostic,
  type WranglerConfig,
  type WranglerConfigRecord,
  type WranglerConfigSelection,
} from './wrangler-config';

const PROJECT_PREFLIGHT_METADATA_KEY = 'megamono:preflight';
const CLOUDFLARE_METADATA_KEY = 'megamono:cloudflare';

const RESOURCE_FAMILIES = {
  kv_namespaces: ['id'],
  r2_buckets: ['bucket_name'],
  d1_databases: ['database_name', 'database_id'],
  hyperdrive: ['id'],
  vectorize: ['index_name'],
  ai: [],
  ai_search: ['catalog_name'],
  workflows: ['name'],
  analytics_engine_datasets: ['dataset'],
  browser: [],
  images: [],
  mtls_certificates: ['certificate_id'],
  dispatch_namespaces: ['namespace'],
  assets: ['directory'],
  version_metadata: [],
} as const;

const BINDING_FAMILIES = [
  'services',
  'durable_objects',
  'tail_consumers',
  'queues',
  ...Object.keys(RESOURCE_FAMILIES),
] as const;

export interface CloudflarePluginOptions extends WranglerConfigSelection {
  externalWorkers?: string[];
  scope?: string;
  devTargetName?: string | false;
  deployTargetName?: string | false;
  typegenTargetName?: string | false;
  tailTargetName?: string | false;
  typegenOutput?: string;
}

export interface CloudflareWorkerReference {
  kind: 'service' | 'durable-object' | 'workflow' | 'tail';
  worker: string;
  binding?: string;
}

export interface ResolvedCloudflareWorkerReference extends CloudflareWorkerReference {
  project: string;
  configPath: string;
}

export interface CloudflareResourceBinding {
  binding?: string;
  resource?: string;
  remote?: boolean;
  experimental?: boolean;
}

export interface CloudflareEnvironmentMetadata {
  name: string;
  workerName?: string;
  bindingFamilies: string[];
  bindingDifferences: string[];
}

export interface CloudflareProjectMetadata {
  schemaVersion: 1;
  inferenceStatus: 'ready' | 'blocked';
  configPath: string;
  workerName?: string;
  main?: string;
  compatibilityDate?: string;
  compatibilityFlags: string[];
  workerReferences: CloudflareWorkerReference[];
  resolvedWorkers: ResolvedCloudflareWorkerReference[];
  unresolvedWorkers: CloudflareWorkerReference[];
  externalWorkers: CloudflareWorkerReference[];
  resources: Record<string, CloudflareResourceBinding[]>;
  topLevelBindingFamilies: string[];
  unknownBindingFamilies: string[];
  queues: { producers: string[]; consumers: string[] };
  environments: CloudflareEnvironmentMetadata[];
  routes: unknown[];
  workersDev?: boolean;
  devPort?: number;
}

interface PreparedRecord {
  record: WranglerConfigRecord;
  projectName: string;
}

let lastRecords:
  | {
      workspaceRoot: string;
      records: WranglerConfigRecord[];
      options: CloudflarePluginOptions;
    }
  | undefined;
let diagnostics: CloudflareDiagnostic[] = [];

export function getCloudflareDiagnostics(): readonly CloudflareDiagnostic[] {
  return diagnostics;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function stringValue(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function recordArray(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value) ? value.filter(isRecord) : [];
}

function quote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

function command(parts: readonly string[]): string {
  return parts.map(quote).join(' ');
}

function workspaceOutput(path: string): string {
  return `{workspaceRoot}/${normalizePath(path).replace(/^\.\//, '')}`;
}

function projectNameFromManifest(path: string): string | undefined {
  try {
    const manifest = JSON.parse(readFileSync(path, 'utf8')) as {
      name?: unknown;
      nx?: { name?: unknown };
    };
    return stringValue(manifest.nx?.name) ?? stringValue(manifest.name);
  } catch {
    return undefined;
  }
}

function projectNameForRoot(
  record: WranglerConfigRecord,
  workspaceRoot: string,
): string {
  const absoluteRoot = resolve(workspaceRoot, record.root);
  return (
    (existsSync(resolve(absoluteRoot, 'project.json'))
      ? projectNameFromManifest(resolve(absoluteRoot, 'project.json'))
      : undefined) ??
    (existsSync(resolve(absoluteRoot, 'package.json'))
      ? projectNameFromManifest(resolve(absoluteRoot, 'package.json'))
      : undefined) ??
    (record.root === '.' ? 'worker' : basename(record.root))
  );
}

function workerReferences(config: WranglerConfig): CloudflareWorkerReference[] {
  const references: CloudflareWorkerReference[] = [];
  for (const service of recordArray(config.services)) {
    const worker = stringValue(service.service);
    if (worker)
      references.push({
        kind: 'service',
        worker,
        ...(stringValue(service.binding)
          ? { binding: stringValue(service.binding) }
          : {}),
      });
  }
  const durableObjects = isRecord(config.durable_objects)
    ? recordArray(config.durable_objects.bindings)
    : [];
  for (const binding of durableObjects) {
    const worker = stringValue(binding.script_name);
    if (worker)
      references.push({
        kind: 'durable-object',
        worker,
        ...(stringValue(binding.name)
          ? { binding: stringValue(binding.name) }
          : {}),
      });
  }
  for (const workflow of recordArray(config.workflows)) {
    const worker = stringValue(workflow.script_name);
    if (worker)
      references.push({
        kind: 'workflow',
        worker,
        ...(stringValue(workflow.binding)
          ? { binding: stringValue(workflow.binding) }
          : {}),
      });
  }
  for (const consumer of recordArray(config.tail_consumers)) {
    const worker = stringValue(consumer.service);
    if (worker) references.push({ kind: 'tail', worker });
  }
  return references.sort((left, right) =>
    `${left.kind}:${left.worker}:${left.binding ?? ''}`.localeCompare(
      `${right.kind}:${right.worker}:${right.binding ?? ''}`,
    ),
  );
}

function resourceBindings(
  config: WranglerConfig,
): Record<string, CloudflareResourceBinding[]> {
  const resources: Record<string, CloudflareResourceBinding[]> = {};
  for (const [family, resourceKeys] of Object.entries(RESOURCE_FAMILIES)) {
    const value = config[family];
    const entries = Array.isArray(value)
      ? recordArray(value)
      : isRecord(value)
        ? [value]
        : [];
    if (entries.length === 0) continue;
    resources[family] = entries.map((entry) => ({
      ...(stringValue(entry.binding)
        ? { binding: stringValue(entry.binding) }
        : {}),
      ...(() => {
        const resource = resourceKeys
          .map((key) => stringValue(entry[key]))
          .find(Boolean);
        return resource ? { resource } : {};
      })(),
      ...(typeof entry.remote === 'boolean' ? { remote: entry.remote } : {}),
      ...(typeof entry.experimental === 'boolean'
        ? { experimental: entry.experimental }
        : {}),
    }));
  }
  return resources;
}

function topLevelBindingFamilies(config: WranglerConfig): string[] {
  return BINDING_FAMILIES.filter((family) => config[family] !== undefined);
}

function unknownBindingFamilies(config: WranglerConfig): string[] {
  const known = new Set<string>([
    ...BINDING_FAMILIES,
    '$schema',
    'name',
    'main',
    'compatibility_date',
    'compatibility_flags',
    'env',
    'vars',
    'routes',
    'route',
    'workers_dev',
    'dev',
    'migrations',
    'observability',
    'placement',
    'limits',
    'triggers',
    'rules',
    'no_bundle',
    'minify',
    'upload_source_maps',
    'keep_names',
    'find_additional_modules',
    'base_dir',
    'tsconfig',
    'jsx_factory',
    'jsx_fragment',
    'define',
    'alias',
    'wasm_modules',
    'text_blobs',
    'data_blobs',
    'unsafe',
    'logpush',
    'send_metrics',
    'legacy_env',
  ]);
  return Object.entries(config)
    .filter(([family, value]) => {
      if (known.has(family)) return false;
      const entries = Array.isArray(value)
        ? recordArray(value)
        : isRecord(value)
          ? [value]
          : [];
      return entries.some((entry) => stringValue(entry.binding));
    })
    .map(([family]) => family)
    .sort();
}

function queueNames(config: WranglerConfig): {
  producers: string[];
  consumers: string[];
} {
  const queues = isRecord(config.queues) ? config.queues : {};
  const names = (value: unknown) =>
    [
      ...new Set(
        recordArray(value).flatMap((entry) => stringValue(entry.queue) ?? []),
      ),
    ].sort();
  return {
    producers: names(queues.producers),
    consumers: names(queues.consumers),
  };
}

function environmentMetadata(
  config: WranglerConfig,
): CloudflareEnvironmentMetadata[] {
  if (!isRecord(config.env)) return [];
  return Object.entries(config.env)
    .filter((entry): entry is [string, Record<string, unknown>] =>
      isRecord(entry[1]),
    )
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([name, environment]) => {
      const bindingFamilies = BINDING_FAMILIES.filter(
        (family) => environment[family] !== undefined,
      );
      return {
        name,
        ...(stringValue(environment.name)
          ? { workerName: stringValue(environment.name) }
          : {}),
        bindingFamilies: [...bindingFamilies],
        bindingDifferences: bindingFamilies.filter(
          (family) =>
            JSON.stringify(environment[family]) !==
            JSON.stringify(config[family]),
        ),
      };
    });
}

function routes(config: WranglerConfig): unknown[] {
  if (Array.isArray(config.routes)) return config.routes;
  return config.route === undefined ? [] : [config.route];
}

function projectDiagnostics(
  prepared: PreparedRecord,
  workers: Map<string, PreparedRecord[]>,
  externalWorkers: Set<string>,
): CloudflareDiagnostic[] {
  const result = [...prepared.record.diagnostics];
  const config = prepared.record.config;
  if (!config) return result;
  if (!stringValue(config.name)) {
    result.push({
      severity: 'warning',
      code: 'cloudflare-worker-name',
      message: `${prepared.record.configPath} has no top-level Worker name, so other Workers cannot resolve it as a local binding.`,
      path: prepared.record.configPath,
    });
  } else if ((workers.get(config.name as string)?.length ?? 0) > 1) {
    result.push({
      severity: 'error',
      code: 'cloudflare-worker-name-duplicate',
      message: `Worker name ${String(config.name)} is declared by more than one top-level Wrangler config. Local references to that name are ambiguous.`,
      path: prepared.record.configPath,
    });
  }
  for (const reference of workerReferences(config)) {
    if (
      !externalWorkers.has(reference.worker) &&
      (workers.get(reference.worker)?.length ?? 0) !== 1
    ) {
      result.push({
        severity: 'warning',
        code: 'cloudflare-worker-unresolved',
        message: `${reference.kind} reference ${reference.worker} does not resolve to exactly one local Worker. Add it to externalWorkers when it is intentionally external.`,
        path: prepared.record.configPath,
      });
    }
  }
  return result;
}

function metadataForProject(
  prepared: PreparedRecord,
  workers: Map<string, PreparedRecord[]>,
  options: CloudflarePluginOptions,
): CloudflareProjectMetadata {
  const config = prepared.record.config ?? {};
  const references = workerReferences(config);
  const externalNames = new Set(options.externalWorkers ?? []);
  const resolvedWorkers: ResolvedCloudflareWorkerReference[] = [];
  const unresolvedWorkers: CloudflareWorkerReference[] = [];
  const externalWorkers: CloudflareWorkerReference[] = [];
  for (const reference of references) {
    if (externalNames.has(reference.worker)) {
      externalWorkers.push(reference);
      continue;
    }
    const candidates = workers.get(reference.worker) ?? [];
    if (candidates.length === 1) {
      resolvedWorkers.push({
        ...reference,
        project: candidates[0].projectName,
        configPath: candidates[0].record.configPath,
      });
    } else {
      unresolvedWorkers.push(reference);
    }
  }
  const dev = isRecord(config.dev) ? config.dev : undefined;
  return {
    schemaVersion: 1,
    inferenceStatus: prepared.record.executable ? 'ready' : 'blocked',
    configPath: prepared.record.configPath,
    ...(stringValue(config.name) ? { workerName: config.name as string } : {}),
    ...(stringValue(config.main) ? { main: config.main as string } : {}),
    ...(stringValue(config.compatibility_date)
      ? { compatibilityDate: config.compatibility_date as string }
      : {}),
    compatibilityFlags: Array.isArray(config.compatibility_flags)
      ? config.compatibility_flags.filter(
          (flag): flag is string => typeof flag === 'string',
        )
      : [],
    workerReferences: references,
    resolvedWorkers,
    unresolvedWorkers,
    externalWorkers,
    resources: resourceBindings(config),
    topLevelBindingFamilies: topLevelBindingFamilies(config),
    unknownBindingFamilies: unknownBindingFamilies(config),
    queues: queueNames(config),
    environments: environmentMetadata(config),
    routes: routes(config),
    ...(typeof config.workers_dev === 'boolean'
      ? { workersDev: config.workers_dev }
      : {}),
    ...(typeof dev?.port === 'number' ? { devPort: dev.port } : {}),
  };
}

function targetConfigurations(
  environments: readonly CloudflareEnvironmentMetadata[],
  baseParts: readonly string[],
): Record<string, { command: string }> {
  return Object.fromEntries(
    environments.map(({ name }) => [
      name,
      { command: command([...baseParts, `--env=${name}`]) },
    ]),
  );
}

function targetName(
  configured: string | false | undefined,
  fallback: string,
): string | false {
  if (configured === false) return false;
  return configured?.trim() || fallback;
}

function createTargets(
  prepared: PreparedRecord,
  metadata: CloudflareProjectMetadata,
  options: CloudflarePluginOptions,
  continuousTargets: boolean,
): NonNullable<ProjectConfiguration['targets']> {
  if (!prepared.record.executable) return {};
  const configParts = ['--config', prepared.record.configPath];
  const inputs = ['default', workspaceOutput(prepared.record.configPath)];
  const typegenInputs = [
    ...inputs,
    ...new Set(
      metadata.resolvedWorkers.map((worker) =>
        workspaceOutput(worker.configPath),
      ),
    ),
  ];
  const typegenOutput = normalizePath(
    `${prepared.record.root}/${options.typegenOutput ?? 'worker-configuration.d.ts'}`,
  ).replace(/^\.\//, '');
  const targets: NonNullable<ProjectConfiguration['targets']> = {};
  for (const target of [
    {
      name: targetName(options.devTargetName, 'dev'),
      wrangler: 'dev',
      cache: false,
      continuous: true,
      inputs,
    },
    {
      name: targetName(options.deployTargetName, 'deploy'),
      wrangler: 'deploy',
      cache: false,
      continuous: false,
      inputs,
    },
    {
      name: targetName(options.typegenTargetName, 'typegen'),
      wrangler: 'types',
      cache: true,
      continuous: false,
      inputs: typegenInputs,
      outputs: [workspaceOutput(typegenOutput)],
    },
    {
      name: targetName(options.tailTargetName, 'tail'),
      wrangler: 'tail',
      cache: false,
      continuous: true,
      inputs,
    },
  ] as const) {
    if (target.name === false) continue;
    const parts = [
      'wrangler',
      target.wrangler,
      ...(target.wrangler === 'types' ? [typegenOutput] : []),
      ...configParts,
    ];
    targets[target.name] = {
      executor: 'nx:run-commands',
      cache: target.cache,
      inputs: [...target.inputs],
      ...('outputs' in target && target.outputs !== undefined
        ? { outputs: [...target.outputs] }
        : {}),
      ...(target.continuous && continuousTargets ? { continuous: true } : {}),
      options: {
        command: command(parts),
        cwd: '{workspaceRoot}',
      },
      configurations: targetConfigurations(metadata.environments, parts),
      metadata: {
        description: `${target.wrangler === 'types' ? 'Generate types for' : `Run wrangler ${target.wrangler} for`} ${prepared.projectName}.`,
      },
    };
  }
  return targets;
}

/** What the project's AGENTS.md says about Wrangler. */
function projectNotes(
  { configPath }: WranglerConfigRecord,
  options: CloudflarePluginOptions,
): ProjectNotesMetadata {
  const config = basename(configPath);
  const typegen = targetName(options.typegenTargetName, 'typegen');
  return {
    schemaVersion: 1,
    found: [{ what: 'Cloudflare Worker', from: config }],
    tools: ['wrangler'],
    generated: [
      {
        path: normalizePath(
          options.typegenOutput ?? 'worker-configuration.d.ts',
        ).replace(/^\.\//, ''),
        why: `Wrangler writes these types from ${config}. ${typegen === false ? 'Run wrangler types' : `Run the ${typegen} target`} after you change the bindings`,
      },
      { path: '.wrangler/', why: 'Wrangler keeps its local data here' },
    ],
    graph: [
      {
        path: config,
        why: 'a service, Durable Object, Workflow or tail consumer from another Worker in this repository makes this project depend on it, and so does a queue that Worker fills',
      },
    ],
  };
}

export function projectsFromWranglerConfigs(
  records: readonly WranglerConfigRecord[],
  workspaceRoot: string,
  options: CloudflarePluginOptions = {},
  capabilities: { readonly continuousTargets: boolean } = {
    continuousTargets: true,
  },
): Array<
  readonly [string, { projects: Record<string, ProjectConfiguration> }]
> {
  const prepared = records.map((record) => ({
    record,
    projectName: projectNameForRoot(record, workspaceRoot),
  }));
  const workers = new Map<string, PreparedRecord[]>();
  for (const item of prepared) {
    if (!item.record.executable) continue;
    const name = stringValue(item.record.config?.name);
    if (name) workers.set(name, [...(workers.get(name) ?? []), item]);
  }
  const externalWorkers = new Set(options.externalWorkers ?? []);
  return prepared.map((item) => {
    const metadata = metadataForProject(item, workers, options);
    const preflightDiagnostics = projectDiagnostics(
      item,
      workers,
      externalWorkers,
    );
    const targets = createTargets(
      item,
      metadata,
      options,
      capabilities.continuousTargets,
    );
    return [
      item.record.configPath,
      {
        projects: {
          [item.record.root]: {
            name: item.projectName,
            root: item.record.root,
            sourceRoot: normalizePath(`${item.record.root}/src`),
            projectType: 'application',
            tags: [
              ...inferAppTypeTags(
                workspaceFiles(workspaceRoot),
                item.record.root,
                { name: item.projectName },
              ),
              'platform:worker',
              `scope:${options.scope ?? 'shared'}`,
              'type:app',
              'visibility:internal',
            ],
            targets,
            metadata: {
              technologies: ['cloudflare-workers', 'wrangler'],
              [CLOUDFLARE_METADATA_KEY]: metadata,
              [PROJECT_NOTES_METADATA_KEY]: projectNotes(item.record, options),
              [PROJECT_PREFLIGHT_METADATA_KEY]: {
                diagnostics: preflightDiagnostics,
                requiredTools:
                  item.record.executable && Object.keys(targets).length > 0
                    ? [
                        {
                          executable: 'wrangler',
                          reason: 'Cloudflare Worker inferred targets',
                        },
                      ]
                    : [],
              },
            },
          },
        },
      },
    ] as const;
  });
}

export const createNodes: CreateNodes<CloudflarePluginOptions> = [
  '**/{wrangler.jsonc,wrangler.json,wrangler.toml}',
  async (
    configFiles: readonly string[] | string,
    options: CloudflarePluginOptions = {},
    context: { readonly workspaceRoot: string },
  ) => {
    const singleFileContract = typeof configFiles === 'string';
    const normalizedFiles = singleFileContract ? [configFiles] : configFiles;
    const records = await collectWranglerConfigs(
      normalizedFiles,
      context.workspaceRoot,
      options,
    );
    lastRecords = { workspaceRoot: context.workspaceRoot, records, options };
    const manifest = (() => {
      try {
        return JSON.parse(
          readFileSync(resolve(context.workspaceRoot, 'package.json'), 'utf8'),
        ) as Record<string, Record<string, unknown> | undefined>;
      } catch {
        return {};
      }
    })();
    const nxVersion = ['dependencies', 'devDependencies', 'peerDependencies']
      .map((field) => manifest[field]?.nx)
      .find((value): value is string => typeof value === 'string');
    const nxMajor = Number(nxVersion?.match(/(\d+)\./)?.[1] ?? 23);
    const results = projectsFromWranglerConfigs(
      records,
      context.workspaceRoot,
      options,
      { continuousTargets: nxMajor >= 21 },
    );
    diagnostics = results.flatMap(([, result]) =>
      Object.values(result.projects).flatMap((project) => {
        const preflight = project.metadata?.[PROJECT_PREFLIGHT_METADATA_KEY] as
          { diagnostics?: CloudflareDiagnostic[] } | undefined;
        return preflight?.diagnostics ?? [];
      }),
    );
    return singleFileContract
      ? {
          projects: Object.assign(
            {},
            ...results.map(([, result]) => result.projects),
          ),
        }
      : results;
  },
] as unknown as CreateNodes<CloudflarePluginOptions>;

// Nx 19 prefers this transitional export and Nx 21 requires it. Nx 18 and
// Nx 22+ continue to load createNodes, so both names intentionally share one
// implementation until the Nx 18/19 compatibility window closes.
export const createNodesV2 = createNodes;

function projectForRecord(
  record: WranglerConfigRecord,
  projects: Record<string, ProjectConfiguration>,
): string | undefined {
  return Object.entries(projects).find(
    ([, project]) => normalizePath(project.root) === normalizePath(record.root),
  )?.[0];
}

export function dependenciesFromWranglerConfigs(
  records: readonly WranglerConfigRecord[],
  projects: Record<string, ProjectConfiguration>,
): RawProjectGraphDependency[] {
  const executable = records.filter(
    (record): record is WranglerConfigRecord & { config: WranglerConfig } =>
      record.executable && record.config !== undefined,
  );
  const workers = new Map<string, WranglerConfigRecord[]>();
  const queueProducers = new Map<string, WranglerConfigRecord[]>();
  for (const record of executable) {
    const name = stringValue(record.config.name);
    if (name) workers.set(name, [...(workers.get(name) ?? []), record]);
    for (const queue of queueNames(record.config).producers) {
      queueProducers.set(queue, [...(queueProducers.get(queue) ?? []), record]);
    }
  }

  const dependencies: RawProjectGraphDependency[] = [];
  const seen = new Set<string>();
  const add = (
    sourceRecord: WranglerConfigRecord,
    targetRecord: WranglerConfigRecord,
  ) => {
    const source = projectForRecord(sourceRecord, projects);
    const target = projectForRecord(targetRecord, projects);
    if (!source || !target || source === target) return;
    const key = `${source}\0${target}\0${sourceRecord.configPath}`;
    if (seen.has(key)) return;
    seen.add(key);
    dependencies.push({
      source,
      target,
      sourceFile: sourceRecord.configPath,
      type: DependencyType.static,
    });
  };

  for (const record of executable) {
    for (const reference of workerReferences(record.config)) {
      const candidates = workers.get(reference.worker) ?? [];
      if (candidates.length === 1) add(record, candidates[0]);
    }
    for (const queue of queueNames(record.config).consumers) {
      for (const producer of queueProducers.get(queue) ?? []) {
        add(record, producer);
      }
    }
  }
  return dependencies.sort(
    (left, right) =>
      left.source.localeCompare(right.source) ||
      left.target.localeCompare(right.target) ||
      ('sourceFile' in left ? (left.sourceFile ?? '') : '').localeCompare(
        'sourceFile' in right ? (right.sourceFile ?? '') : '',
      ),
  );
}

export const createDependencies: CreateDependencies<
  CloudflarePluginOptions
> = async (_options, context) => {
  if (!lastRecords || lastRecords.workspaceRoot !== context.workspaceRoot)
    return [];
  const dependencies = dependenciesFromWranglerConfigs(
    lastRecords.records,
    context.projects,
  );
  for (const dependency of dependencies)
    validateDependency(dependency, context);
  return dependencies;
};

export function getLastCloudflareRecords():
  | {
      workspaceRoot: string;
      records: readonly WranglerConfigRecord[];
      options: CloudflarePluginOptions;
    }
  | undefined {
  return lastRecords;
}
