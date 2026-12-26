import type { ProjectConfiguration } from '@nx/devkit';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parse as parseYaml } from 'yaml';
import { GENERATOR_AVAILABILITY } from '../availability';
import { megamonoConfigSchema } from '../config';
import { resolveDocsLayout } from '../docs-layout';
import { packageManagerAdapter } from '../package-manager';
import {
  compareText,
  type AgentGenerator,
  type AgentProject,
  type AgentSkill,
  type AgentsContext,
  type AdoptedModule,
  type WorkspaceFiles,
} from './types';

const SKILLS_ROOT = '.agents/skills';
/** Skills sit one or two folders down. The limit also ends a symlink loop. */
const SKILL_SEARCH_DEPTH = 4;
const PACKAGE_ROOT = resolve(__dirname, '../../..');
const SOURCE_ROOT = resolve(__dirname, '../..');

export function workspaceFilesOnDisk(workspaceRoot: string): WorkspaceFiles {
  return {
    read: (path) => {
      const file = join(workspaceRoot, path);
      return existsSync(file) ? readFileSync(file, 'utf8') : null;
    },
    children: (path) => {
      try {
        return readdirSync(join(workspaceRoot, path));
      } catch {
        return [];
      }
    },
  };
}

/** Generators in the published collection that this release makes available. */
function publishedGenerators(): AgentGenerator[] {
  const { generators } = JSON.parse(
    readFileSync(join(PACKAGE_ROOT, 'generators.json'), 'utf8'),
  ) as { generators: Record<string, { schema: string }> };
  return Object.entries(generators)
    .filter(([name]) => GENERATOR_AVAILABILITY[name]?.status === 'available')
    .map(([name, { schema }]) => {
      const { properties, required } = JSON.parse(
        // Beside this file in both the source tree and the built package.
        readFileSync(
          join(SOURCE_ROOT, schema.replace(/^\.\/dist\//, '')),
          'utf8',
        ),
      ) as {
        properties?: AgentGenerator['options'];
        required?: readonly string[];
      };
      return { name, options: properties ?? {}, required: required ?? [] };
    });
}

/** Without `docs`, a generator that writes documents has nowhere to put them. */
function resolvesWith(
  generator: AgentGenerator,
  modules: ReadonlySet<AdoptedModule>,
): boolean {
  return (
    !/^(?:docs-(?!init$)|feature$)/.test(generator.name) || modules.has('docs')
  );
}

/**
 * Read only the YAML block at the top. Skills can come from third parties, and
 * a general front matter parser may also run JavaScript blocks.
 */
function readSkill(source: string, directory: string): AgentSkill {
  const block =
    /^\uFEFF?---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(
      source,
    )?.[1];
  let data: Record<string, unknown> = {};
  try {
    const value: unknown = block ? parseYaml(block) : undefined;
    if (value && typeof value === 'object')
      data = value as Record<string, unknown>;
  } catch {
    // The skill checks report invalid front matter. Here, name the folder.
  }
  const text = (value: unknown) =>
    typeof value === 'string' ? value.trim() : '';
  return {
    name: text(data.name) || directory,
    description: text(data.description),
  };
}

function readSkills(files: WorkspaceFiles): AgentSkill[] {
  const skills: AgentSkill[] = [];
  const visit = (directory: string, name: string, depth: number) => {
    const children = files.children(directory);
    if (children.includes('SKILL.md')) {
      const source = files.read(`${directory}/SKILL.md`);
      if (source !== null) skills.push(readSkill(source, name));
      return;
    }
    if (depth === 0) return;
    for (const child of children)
      visit(`${directory}/${child}`, child, depth - 1);
  };
  visit(SKILLS_ROOT, 'skills', SKILL_SEARCH_DEPTH);
  return skills.sort(
    (left, right) =>
      compareText(left.name, right.name) ||
      compareText(left.description, right.description),
  );
}

function tableCells(line: string): string[] {
  return line
    .trim()
    .replace(/^\||\|$/g, '')
    .split(/(?<!\\)\|/)
    .map((cell) => cell.trim());
}

/** Read accepted specs per project from the generated documentation index. */
export function readAcceptedSpecs(
  index: string,
): ReadonlyMap<string, readonly string[]> {
  const specs = new Map<string, string[]>();
  let columns: string[] | undefined;
  for (const line of index.split(/\r?\n/)) {
    if (!line.trim().startsWith('|')) {
      columns = undefined;
      continue;
    }
    const cells = tableCells(line);
    if (!columns) {
      columns = cells.map((cell) => cell.toLowerCase());
      continue;
    }
    const cell = (name: string) => cells[columns?.indexOf(name) ?? -1] ?? '';
    const id = /`([^`]+)`/.exec(cell('id'))?.[1];
    if (!id || cell('type') !== 'spec' || cell('status') !== 'accepted')
      continue;
    for (const project of cell('projects').split(',')) {
      const name = project.trim();
      if (name) specs.set(name, [...(specs.get(name) ?? []), id]);
    }
  }
  for (const ids of specs.values()) ids.sort(compareText);
  return specs;
}

/** Megamono's own target holders. The rules and Verify name their targets. */
export function isMegamonoProject(
  project: Pick<AgentProject, 'name' | 'root'>,
  docsRoot: string,
): boolean {
  return (
    (project.name === 'megamono' && project.root === '.megamono') ||
    (project.name === 'megamono-docs' && project.root === docsRoot)
  );
}

export function isE2eProject({
  name,
  projectType,
  tags,
}: AgentProject): boolean {
  return (
    tags.includes('role:e2e') ||
    (projectType === 'application' && /(?:^|-)e2e$/.test(name))
  );
}

export function mappedProjects(context: AgentsContext): AgentProject[] {
  return context.projects.filter(
    (project) =>
      !isMegamonoProject(project, context.docsRoot) && !isE2eProject(project),
  );
}

/** Read from the manifest, not node_modules, so every checkout agrees. */
function declaredPackages(files: WorkspaceFiles): ReadonlySet<string> {
  const manifest = JSON.parse(files.read('package.json') ?? '{}') as Record<
    string,
    object | undefined
  >;
  return new Set(
    ['dependencies', 'devDependencies', 'optionalDependencies'].flatMap(
      (section) => Object.keys(manifest[section] ?? {}),
    ),
  );
}

/**
 * Collect everything both sections use. Pass projects from the resolved Nx
 * graph, so inferred projects and targets are included.
 */
export function readAgentsContext(
  files: WorkspaceFiles,
  projects: ReadonlyMap<
    string,
    Pick<ProjectConfiguration, 'root' | 'projectType' | 'tags' | 'targets'>
  >,
): AgentsContext {
  const config = megamonoConfigSchema.parse(
    JSON.parse(files.read('megamono.json') ?? 'null'),
  );
  const modules = new Set(config.adoption.modules);
  const docsRoot = config.docs.root;
  const index = modules.has('docs')
    ? files.read(`${docsRoot}/INDEX.md`)
    : undefined;
  return {
    nx: packageManagerAdapter(config.conventions.packageManager).agentNx,
    modules,
    docsRoot,
    docsLayout: resolveDocsLayout(config),
    projects: [...projects].map(([name, project]) => ({
      name,
      root: project.root || '.',
      projectType: project.projectType,
      tags: project.tags ?? [],
      targets: Object.keys(project.targets ?? {}),
    })),
    ports: config.ports,
    services: {
      runner: config.services.runner,
      names: Object.keys(config.services.requirements).sort(compareText),
      ...(config.services.runner === 'springbar' &&
      files.read('springbar.toml') !== null
        ? { runnerFile: 'springbar.toml' }
        : {}),
    },
    databases: config.databases,
    packages: declaredPackages(files),
    generators: new Map(
      publishedGenerators()
        .filter((generator) => resolvesWith(generator, modules))
        .map((generator) => [generator.name, generator]),
    ),
    skills: readSkills(files),
    ...(typeof index === 'string' ? { specs: readAcceptedSpecs(index) } : {}),
  };
}
