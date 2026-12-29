import type { ProjectGraph } from '@nx/devkit';
import { delimiter, dirname, join, resolve } from 'node:path';
import type { Diagnostic, DiagnosticSeverity } from './diagnostics';
import { findTool } from './run-tool.js';

export const PROJECT_PREFLIGHT_METADATA_KEY = 'megamono:preflight';

/**
 * The codes that mean a plugin couldn't use a project's config at all. The
 * project stays in the graph, without what the config says about it.
 */
const UNREADABLE_CONFIG_CODES: ReadonlySet<string> = new Set([
  'cloudflare-config-collision',
  'cloudflare-config-parse',
  'cloudflare-config-read',
  'cloudflare-config-shape',
  'cloudflare-pages-unsupported',
]);

export interface ProjectPreflightDiagnostic {
  readonly severity: DiagnosticSeverity;
  readonly code: string;
  readonly message: string;
  readonly path?: string;
}

export interface ProjectPreflightTool {
  readonly executable: string;
  readonly reason: string;
}

export interface ProjectPreflightMetadata {
  readonly diagnostics?: readonly ProjectPreflightDiagnostic[];
  readonly requiredTools?: readonly ProjectPreflightTool[];
}

export type ExecutableResolver = (executable: string) => Promise<boolean>;

function isProjectPreflightMetadata(
  value: unknown,
): value is ProjectPreflightMetadata {
  return typeof value === 'object' && value !== null;
}

/** What plugins say about configs they couldn't use, for the projects they kept. */
export function unreadableConfigs(
  graph: Pick<ProjectGraph, 'nodes'>,
): readonly string[] {
  return Object.values(graph.nodes).flatMap(({ data }) => {
    const metadata = data.metadata?.[PROJECT_PREFLIGHT_METADATA_KEY];
    if (!isProjectPreflightMetadata(metadata)) return [];
    return (metadata.diagnostics ?? []).flatMap(({ code, message }) =>
      UNREADABLE_CONFIG_CODES.has(code)
        ? [`@megamono/nx-${code.split('-')[0]}: ${message}`]
        : [],
    );
  });
}

/**
 * Where Nx looks first for a command's program: in the packages installed at the
 * root, or in a folder above it. Only `npm exec` and the like put these on PATH.
 */
function installedPrograms(workspaceRoot: string): readonly string[] {
  const folders: string[] = [];
  for (let folder = resolve(workspaceRoot); ; folder = dirname(folder)) {
    folders.push(join(folder, 'node_modules', '.bin'));
    if (folder === dirname(folder)) return folders;
  }
}

/** Whether a task that runs at `workspaceRoot` would find this program. */
export async function executableIsAvailable(
  executable: string,
  workspaceRoot?: string,
): Promise<boolean> {
  if (!executable || executable.includes('\0')) return false;
  const path = [
    ...(workspaceRoot === undefined ? [] : installedPrograms(workspaceRoot)),
    process.env.PATH ?? '',
  ].join(delimiter);
  return findTool(executable, path) !== undefined;
}

export async function checkProjectPreflights(
  graph: ProjectGraph,
  resolveExecutable: ExecutableResolver = executableIsAvailable,
): Promise<Diagnostic[]> {
  const diagnostics: Diagnostic[] = [];
  const availability = new Map<string, Promise<boolean>>();
  for (const projectName of Object.keys(graph.nodes).sort()) {
    const project = graph.nodes[projectName].data;
    const metadata = project.metadata?.[PROJECT_PREFLIGHT_METADATA_KEY];
    if (!isProjectPreflightMetadata(metadata)) continue;

    for (const diagnostic of metadata.diagnostics ?? []) {
      diagnostics.push({
        severity: diagnostic.severity,
        code: diagnostic.code,
        message: diagnostic.message,
        path: diagnostic.path ?? project.root,
      });
    }

    const tools = [...(metadata.requiredTools ?? [])].sort((left, right) =>
      left.executable.localeCompare(right.executable),
    );
    for (const tool of tools) {
      let available = availability.get(tool.executable);
      if (!available) {
        available = resolveExecutable(tool.executable);
        availability.set(tool.executable, available);
      }
      if (await available) continue;
      diagnostics.push({
        severity: 'error',
        code: 'missing-toolchain',
        path: project.root,
        message: `${projectName} requires ${tool.executable}: ${tool.reason}`,
      });
    }
  }
  return diagnostics;
}
