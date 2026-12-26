import { parseJson, updateJson, type Tree } from '@nx/devkit';
import {
  isPackageManager,
  lockfileManagers,
  type PackageManager,
} from './package-manager';

export const RENAMED_NATIVEPHP_PACKAGE = {
  from: '@megamono/nx-phpnative',
  to: '@megamono/nx-nativephp',
} as const;

const DEPENDENCY_FIELDS = [
  'dependencies',
  'devDependencies',
  'optionalDependencies',
  'peerDependencies',
] as const;
type DependencyField = (typeof DEPENDENCY_FIELDS)[number];
type InstallField = Exclude<DependencyField, 'peerDependencies'>;

export interface RenamedPackageFinding {
  readonly from: string;
  readonly to: string;
  /** Root files that still use the old name. */
  readonly paths: readonly string[];
  /** Root package.json fields that declare the old name. */
  readonly dependencyFields: readonly DependencyField[];
  /** Whether nx.json registers the old name, as a string or an object. */
  readonly nxPlugin: boolean;
  readonly packageManager: PackageManager;
  /** Shell commands to run in order from the workspace root. */
  readonly commands: readonly string[];
  readonly message: string;
}

type WorkspaceFiles = Pick<Tree, 'exists'> & {
  read(path: string, encoding: 'utf8'): string | null;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readObject(
  files: WorkspaceFiles,
  path: string,
): Record<string, unknown> {
  if (!files.exists(path)) return {};
  try {
    // Nx accepts comments in nx.json, so this must too.
    const value: unknown = parseJson(files.read(path, 'utf8') ?? '{}');
    return isRecord(value) ? value : {};
  } catch {
    return {};
  }
}

function resolvePackageManager(
  files: WorkspaceFiles,
  manifest: Record<string, unknown>,
): PackageManager {
  const detected = lockfileManagers((path) => files.exists(path))[0];
  if (detected) return detected;
  const declared =
    typeof manifest.packageManager === 'string'
      ? manifest.packageManager.split('@')[0]
      : '';
  return isPackageManager(declared) ? declared : 'npm';
}

function isYarnClassic(
  files: WorkspaceFiles,
  manifest: Record<string, unknown>,
): boolean {
  const declared = /^yarn@(\d+)/.exec(String(manifest.packageManager ?? ''));
  if (declared) return declared[1] === '1';
  if (files.exists('yarn.lock'))
    return (files.read('yarn.lock', 'utf8') ?? '').includes(
      '# yarn lockfile v1',
    );
  return !files.exists('.yarnrc.yml');
}

/** pnpm and Yarn 1 refuse to change a workspace root's dependencies without a flag. */
function workspaceRootFlag(
  files: WorkspaceFiles,
  manifest: Record<string, unknown>,
  packageManager: PackageManager,
): string | null {
  if (packageManager === 'pnpm' && files.exists('pnpm-workspace.yaml'))
    return '--workspace-root';
  if (
    packageManager === 'yarn' &&
    manifest.workspaces &&
    isYarnClassic(files, manifest)
  )
    return '--ignore-workspace-root-check';
  return null;
}

/**
 * Find a workspace that still uses the NativePHP plugin's previous package
 * name, with the commands that replace it. Survey and any other health report
 * share this function, so they can't disagree. It only reads.
 */
export function findRenamedNativePhpPackage(
  files: WorkspaceFiles,
  options: { readonly packageManager?: PackageManager } = {},
): RenamedPackageFinding | null {
  const { from, to } = RENAMED_NATIVEPHP_PACKAGE;
  const manifest = readObject(files, 'package.json');
  const fieldsDeclaring = (name: string) =>
    DEPENDENCY_FIELDS.filter((field) => {
      const dependencies = manifest[field];
      return isRecord(dependencies) && Object.hasOwn(dependencies, name);
    });
  const dependencyFields = fieldsDeclaring(from);
  const plugins = readObject(files, 'nx.json').plugins;
  const registered = (Array.isArray(plugins) ? plugins : []).map(
    (entry: unknown) => (isRecord(entry) ? entry.plugin : entry),
  );
  const nxPlugin = registered.includes(from);
  if (dependencyFields.length === 0 && !nxPlugin) return null;

  const packageManager =
    options.packageManager ?? resolvePackageManager(files, manifest);
  const rootFlag = workspaceRootFlag(files, manifest, packageManager);
  const run = (...words: readonly (string | null)[]) =>
    [packageManager, ...words].filter(Boolean).join(' ');
  const saveFlag = (field: InstallField) => {
    if (field === 'dependencies') return null;
    const kind = field === 'devDependencies' ? 'dev' : 'optional';
    return packageManager === 'npm' || packageManager === 'pnpm'
      ? `--save-${kind}`
      : `--${kind}`;
  };
  // Managers disagree about peers: pnpm can't remove one, Yarn 1 won't list a
  // package twice and Bun 1.1 can't add one. Handle that field on its own.
  const isPeer = dependencyFields.includes('peerDependencies');
  const installedFields = dependencyFields.filter(
    (field): field is InstallField => field !== 'peerDependencies',
  );
  const installField = installedFields[0] ?? 'devDependencies';
  const alreadyRegistered = registered.includes(to);

  const commands = [
    // First, so the install that follows brings the lockfile up to date.
    ...(isPeer ? [`npm pkg delete peerDependencies.${from}`] : []),
    ...(fieldsDeclaring(to).length === 0
      ? [
          run(
            packageManager === 'npm' ? 'install' : 'add',
            rootFlag,
            saveFlag(installField),
            to,
          ),
        ]
      : []),
    // A text replacement keeps the entry's options, order and any comments.
    ...(nxPlugin && !alreadyRegistered
      ? [
          `node -e "const fs=require('fs');fs.writeFileSync('nx.json',fs.readFileSync('nx.json','utf8').replaceAll('${from}','${to}'))"`,
        ]
      : []),
    // Last, so nx.json never names a package that is no longer installed.
    ...(installedFields.length > 0
      ? [run(packageManager === 'npm' ? 'uninstall' : 'remove', rootFlag, from)]
      : []),
  ];
  const notes = [
    `${from} was renamed to ${to}.`,
    ...(nxPlugin && alreadyRegistered
      ? [
          `nx.json already registers ${to}, so delete the ${from} entry from its plugins by hand.`,
        ]
      : []),
    ...(isPeer
      ? [
          `If consumers need the peer dependency, declare ${to} in peerDependencies with the range you support.`,
        ]
      : []),
    ...(commands.length > 0
      ? [`Replace it with: ${commands.join(' && ')}`]
      : []),
  ];
  return {
    from,
    to,
    paths: [
      ...(dependencyFields.length > 0 ? ['package.json'] : []),
      ...(nxPlugin ? ['nx.json'] : []),
    ],
    dependencyFields,
    nxPlugin,
    packageManager,
    commands,
    message: notes.join(' '),
  };
}

/**
 * Do what the finding's commands do, inside a migration. Nx installs the new
 * package afterwards. Returns what is left for a person, in the same words as
 * survey and doctor, or null.
 */
export function replaceRenamedNativePhpPackage(
  tree: Tree,
  version: string,
): RenamedPackageFinding | null {
  const { from, to } = RENAMED_NATIVEPHP_PACKAGE;
  const finding = findRenamedNativePhpPackage(tree);
  if (!finding) return null;
  const fields = finding.dependencyFields.filter(
    (field) => field !== 'peerDependencies',
  );
  if (fields.length > 0)
    updateJson(tree, 'package.json', (manifest) => {
      const declared = DEPENDENCY_FIELDS.some(
        (field) => manifest[field]?.[to] !== undefined,
      );
      for (const [index, field] of fields.entries())
        manifest[field] = Object.fromEntries(
          Object.entries(manifest[field]).flatMap(([name, range]) =>
            name !== from
              ? [[name, range]]
              : declared || index > 0
                ? []
                : [[to, version]],
          ),
        );
      return manifest;
    });
  if (finding.nxPlugin) {
    const source = tree.read('nx.json', 'utf8') ?? '';
    if (!source.includes(`"${to}"`))
      tree.write('nx.json', source.replaceAll(`"${from}"`, `"${to}"`));
  }
  return findRenamedNativePhpPackage(tree);
}
