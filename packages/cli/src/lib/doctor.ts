import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import {
  doctorExitCode,
  doctorReport,
  NOT_ADOPTED_NOTE,
  renderDoctorReport,
  type DoctorReport,
} from './doctor-report.js';
import {
  repositoryPackageManager,
  toolchainFindings,
} from './doctor-toolchain.js';
import type { DoctorFinding } from './doctor-types.js';
import { helpSections, type CommandDefinition } from './command-help.js';
import { localPackageManifest } from './local-package.js';
import type { PackageManager } from './package-manager.js';
import { findTool } from './run-tool.js';
import { RUNTIME_POLICY } from './runtime-data.js';

export const DOCTOR_COMMAND = {
  summary: 'Check this machine for what the projects need',
  usage: 'megamono doctor [options]',
  options: [
    {
      name: '--project',
      type: 'string',
      value: '<name>',
      description: 'Check only what this project and its dependencies need',
    },
    {
      name: '--json',
      type: 'boolean',
      description: 'Print only the report, as JSON',
    },
  ],
  exitCodes: [
    {
      code: 0,
      description: "Nothing needs fixing. Warnings don't change this",
    },
    { code: 1, description: 'Something needs fixing' },
    { code: 2, description: "An argument or option isn't valid" },
    {
      code: 3,
      description:
        "Doctor couldn't start, for example because there's no package.json",
    },
  ],
  examples: [
    'megamono doctor',
    'megamono doctor --project=web',
    'megamono doctor --json',
  ],
} as const satisfies CommandDefinition;

export const DOCTOR_HELP = `Usage: ${DOCTOR_COMMAND.usage}

${DOCTOR_COMMAND.summary}.

That's Node, the package manager, each platform's toolchain, and the services,
ports and env names in their settings. For anything that's missing or the wrong
version, it prints the command that fixes it.

It only reads. It installs nothing, changes no files and doesn't use the network,
and it never prints an env value.

${helpSections(DOCTOR_COMMAND)}`;

export interface DoctorArguments {
  readonly json: boolean;
  readonly project?: string;
}

/** The options, or what's wrong with them. */
export function doctorArguments(
  args: readonly string[],
): DoctorArguments | { readonly invalid: string } {
  let project: string | undefined;
  let json = false;
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index];
    if (argument === '--json') json = true;
    else if (argument === '--project' || argument.startsWith('--project=')) {
      const value =
        argument === '--project'
          ? args[++index]
          : argument.slice('--project='.length);
      if (!value || value.startsWith('-'))
        return { invalid: '--project takes the name of a project.' };
      if (project !== undefined)
        return { invalid: '--project can only be given once.' };
      project = value;
    } else return { invalid: `megamono doctor doesn't take ${argument}.` };
  }
  return { json, ...(project === undefined ? {} : { project }) };
}

/** Print a report the way `--json` asks for, and give its exit code. */
export function printDoctorReport(
  report: DoctorReport,
  json: boolean,
  io: { stdout(text: string): void; stderr(text: string): void },
): number {
  if (json) io.stdout(JSON.stringify(report, null, 2));
  else if (report.error) io.stderr(report.error.message);
  else io.stdout(renderDoctorReport(report));
  return doctorExitCode(report);
}

export function doctorFailure(
  code: 'invalid-options' | 'preflight',
  message: string,
  project?: string,
): DoctorReport {
  return doctorReport([], {
    complete: false,
    ...(project === undefined ? {} : { project }),
    error: { code, message },
  });
}

/**
 * The Nx workspace that contains a folder. Without one, the outermost folder
 * with a package.json in the same Git repository, which is where Nx would go.
 */
export function doctorRoot(start: string): string | undefined {
  let fallback: string | undefined;
  let inRepository = true;
  for (let folder = resolve(start); ; folder = dirname(folder)) {
    if (existsSync(join(folder, 'package.json'))) {
      if (existsSync(join(folder, 'nx.json'))) return folder;
      if (inRepository) fallback = folder;
    }
    // A worktree has a .git file, and the main checkout has a .git folder.
    if (existsSync(join(folder, '.git'))) inRepository = false;
    if (dirname(folder) === folder) return fallback;
  }
}

/** The plugin's file for a command: a path, or why there isn't one. */
export function pluginEntry(
  root: string,
  command: 'doctor' | 'explain' | 'cache' | 'setup',
): { readonly path: string } | { readonly missing: 'plugin' | 'command' } {
  let manifest: string;
  try {
    manifest = localPackageManifest(root, '@megamono/plugin');
  } catch {
    return { missing: 'plugin' };
  }
  const path = join(dirname(manifest), `dist/${command}.js`);
  return existsSync(path) ? { path } : { missing: 'command' };
}

/**
 * What can be said before the repository's own plugin is installed: Node, the
 * package manager, and what to do next.
 */
export async function doctorWithoutPlugin(
  root: string,
  {
    installPlugin,
    project,
  }: {
    readonly installPlugin: (manager: PackageManager) => string;
    readonly project?: string;
  },
): Promise<DoctorReport> {
  const read = (path: string) => {
    try {
      return readFileSync(join(root, path), 'utf8');
    } catch {
      return undefined;
    }
  };
  const exists = (path: string) => existsSync(join(root, path));
  const context = {
    read,
    which: (command: string) => findTool(command),
  };
  const findings: DoctorFinding[] = [
    ...(await toolchainFindings({
      root,
      context,
      exists,
      policy: RUNTIME_POLICY,
      node: process.version,
      nodePath: process.execPath,
    })),
  ];
  const manager = repositoryPackageManager({ context, exists }).selected;
  if (declaresPlugin(read('package.json')))
    findings.push({
      id: 'dependencies',
      category: 'dependencies',
      status: 'missing',
      message:
        "The repository's dependencies. Doctor needs them to check its projects",
      neededBy: [],
      fix: manager
        ? { commands: [`${manager} install`] }
        : { commands: [], note: 'Install them with your package manager.' },
    });
  else if (exists('megamono.json'))
    findings.push({
      id: 'dependencies',
      category: 'dependencies',
      status: 'missing',
      message:
        "@megamono/plugin. This repository has a megamono.json, but package.json doesn't list the plugin",
      neededBy: [],
      fix: { commands: [installPlugin(manager ?? 'npm')] },
    });
  else if (exists('nx.json')) findings.push(NOT_ADOPTED_NOTE);
  else
    findings.push({
      ...NOT_ADOPTED_NOTE,
      message:
        "This repository doesn't use Nx, which Megamono works with, so its projects weren't checked. To add Nx, run: npx nx@latest init",
    });
  return doctorReport(findings, {
    complete: false,
    ...(project === undefined ? {} : { project }),
  });
}

/** What to run when the repository's plugin can't answer a command yet. */
export function missingPluginMessage(
  root: string,
  missing: 'plugin' | 'command',
  {
    command,
    manager,
    installPlugin,
  }: {
    readonly command: string;
    readonly manager: PackageManager;
    readonly installPlugin: string;
  },
): string {
  if (missing === 'command')
    return `The installed @megamono/plugin doesn't have ${command} yet. To update it, run: ${installPlugin}.`;
  let manifest: string | undefined;
  try {
    manifest = readFileSync(join(root, 'package.json'), 'utf8');
  } catch {
    // The same as a package.json that doesn't list the plugin.
  }
  return declaresPlugin(manifest)
    ? `The repository's dependencies aren't installed, and ${command} needs them. To install them, run: ${manager} install`
    : `${command[0].toUpperCase()}${command.slice(1)} needs @megamono/plugin, which package.json doesn't list. To add it, run: ${installPlugin}.`;
}

export function declaresPlugin(manifest: string | undefined): boolean {
  try {
    const fields = JSON.parse(manifest ?? '{}') as Record<string, unknown>;
    return ['dependencies', 'devDependencies'].some((field) =>
      Object.hasOwn((fields[field] ?? {}) as object, '@megamono/plugin'),
    );
  } catch {
    return false;
  }
}
