/**
 * An Nx plugin that doctor loads in place of `@megamono/nx-apple`. That plugin
 * asks SwiftPM about each Package.swift, which runs it, and SwiftPM then runs
 * Git. Doctor only needs names, tags and local dependencies, so this one hands
 * the installed plugin's own functions what the file says, without running it.
 */
import type {
  CreateNodesContext,
  ProjectConfiguration,
  RawProjectGraphDependency,
} from '@nx/devkit';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { basename, join } from 'node:path';

/** The part of `swift package dump-package` that `@megamono/nx-apple` reads. */
interface SwiftPackage {
  readonly name: string;
  readonly dependencies: readonly {
    readonly fileSystem: readonly { readonly path: string }[];
  }[];
  readonly targets: readonly { readonly name: string; readonly type: string }[];
}

type Projects = Readonly<Record<string, ProjectConfiguration>>;
type Nodes = readonly (readonly [string, { readonly projects: Projects }])[];

/** What every published `@megamono/nx-apple` exports. */
interface ApplePlugin {
  collectAppleManifests(
    files: readonly string[],
    workspaceRoot: string,
    runner: (packageRoot: string) => Promise<SwiftPackage>,
  ): Promise<{ readonly records: readonly unknown[] }>;
  projectsFromAppleManifests(
    records: readonly unknown[],
    workspaceRoot: string,
    options: object,
  ): Nodes;
  dependenciesFromAppleManifests(
    records: readonly unknown[],
    projects: Projects,
    workspaceRoot: string,
  ): RawProjectGraphDependency[];
}

/** Reads a Package.swift as text. A name that it computes becomes the folder's. */
export function readSwiftPackage(source: string, folder: string): SwiftPackage {
  const code = source.replace(
    /"(?:\\.|[^"\\\n])*"|\/\/[^\n]*|\/\*[\s\S]*?\*\//g,
    (match) => (match.startsWith('"') ? match : ' '),
  );
  const app =
    /\.(?:executableTarget|macro)\s*\(|\.plugin\s*\(\s*name\s*:\s*"[^"]*"\s*,\s*capability\s*:/;
  return {
    name: /\bPackage\s*\(\s*name\s*:\s*"([^"\\]+)"/.exec(code)?.[1] ?? folder,
    dependencies: [
      ...code.matchAll(
        /\.package\s*\(\s*(?:name\s*:\s*"[^"]*"\s*,\s*)?path\s*:\s*"([^"\\]+)"/g,
      ),
    ].map(([, path]) => ({ fileSystem: [{ path }] })),
    targets: app.test(code) ? [{ name: '', type: 'executable' }] : [],
  };
}

function applePlugin(workspaceRoot: string): ApplePlugin {
  return createRequire(join(workspaceRoot, 'package.json'))(
    '@megamono/nx-apple',
  ) as ApplePlugin;
}

let records: unknown[] = [];

export const name = 'megamono-doctor-apple-projects';

export const createNodes = [
  // The same files as `@megamono/nx-apple`.
  '**/{Package.swift,*.xcodeproj/project.pbxproj,*.xcworkspace/contents.xcworkspacedata,megamono.apple.json}',
  async (
    files: string | readonly string[],
    options: object | undefined,
    { workspaceRoot }: Pick<CreateNodesContext, 'workspaceRoot'>,
  ): Promise<Nodes> => {
    const plugin = applePlugin(workspaceRoot);
    // Nx 17 and 18 pass one file at a time, and want only its projects.
    const single = typeof files === 'string';
    const found = await plugin.collectAppleManifests(
      single ? [files] : files,
      workspaceRoot,
      (root) =>
        Promise.resolve(
          readSwiftPackage(
            readFileSync(join(root, 'Package.swift'), 'utf8'),
            basename(root),
          ),
        ),
    );
    records = [...(single ? records : []), ...found.records];
    const nodes = plugin.projectsFromAppleManifests(
      found.records,
      workspaceRoot,
      options ?? {},
    );
    return single
      ? ({
          projects: Object.assign(
            {},
            ...nodes.map(([, node]) => node.projects),
          ),
        } as unknown as Nodes)
      : nodes;
  },
] as const;
export const createNodesV2 = createNodes;

export function createDependencies(
  _options: unknown,
  {
    projects,
    workspaceRoot,
  }: { readonly projects: Projects; readonly workspaceRoot: string },
): RawProjectGraphDependency[] {
  return records.length === 0
    ? []
    : applePlugin(workspaceRoot).dependenciesFromAppleManifests(
        records,
        projects,
        workspaceRoot,
      );
}
