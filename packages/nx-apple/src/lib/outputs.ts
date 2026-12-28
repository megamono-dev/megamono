import {
  logger,
  type ExecutorContext,
  type TargetConfiguration,
} from '@nx/devkit';
import { existsSync } from 'node:fs';
import { join, posix } from 'node:path';
import { cachedBy } from './own-build';
import { literal } from './products';
import {
  inAnyConfiguration,
  matchingFiles,
  productsIn,
  publishProducts,
  stateOf,
  type PublishedProducts,
} from './publish';
import {
  builtByXcode,
  lastXcodeBuild,
  loadsFromBuildFolder,
} from './xcode-build';

interface Project {
  name?: string;
  root?: string;
}

/** A target's outputs from the workspace root. */
const outputPaths = (
  target: TargetConfiguration | undefined,
  { name = '', root = '' }: Project,
  options: object = target?.options ?? {},
) =>
  (target?.outputs ?? []).map((output) =>
    posix
      .normalize(
        output
          .replace(/^\{workspaceRoot\}\/?/, '')
          .replaceAll('{projectRoot}', root)
          .replaceAll('{projectName}', name)
          .replace(/\{options\.([^}]+)\}/g, (_, option) =>
            String((options as Record<string, unknown>)[option] ?? '*'),
          ),
      )
      .replace(/\/$/, ''),
  );

const prefixOf = (folder: string) => `${literal(posix.normalize(folder))}/`;

/**
 * The outputs of a target that are inside a folder, as paths from it. Nx puts
 * those back without the rest of the folder.
 */
export function outputsInside(
  folder: string,
  target: TargetConfiguration | undefined,
  options?: object,
  project: Project = {},
): string[] {
  const prefix = prefixOf(folder);
  return outputPaths(target, project, options)
    .filter((path) => path.startsWith(prefix))
    .map((path) => path.slice(prefix.length));
}

const projectOf = ({
  projectName: name = '',
  projectGraph,
}: ExecutorContext): Project => ({
  name,
  root: projectGraph?.nodes[name]?.data.root,
});

/** Fails if Nx would put part of the tool's own folder back. */
function checkOutputs(folder: string, context: ExecutorContext): void {
  const project = projectOf(context);
  if (outputsInside(folder, context.target, undefined, project).length > 0)
    throw new Error(
      `This target has outputs in ${folder}, where only Xcode or Swift can put anything. Remove them, and Nx stores the finished products.`,
    );
}

/** Whether a target's outputs leave out all of a folder. */
const storesNothing = (folder: string, context: ExecutorContext) =>
  !outputPaths(context.target, projectOf(context)).some(
    (path) =>
      path.startsWith(prefixOf(folder)) ||
      prefixOf(folder).startsWith(`${path}/`),
  );

/** A path up to the first thing in it that Nx reads as a pattern. */
const beforePattern = (path: string) =>
  path === '.' ? '' : `${path}/`.split(/[*?[\]{}()\\]|[@+!]\(/)[0];

/** What Nx 18 to 24 store for a target with one of these names, and no `outputs`. */
const withoutOutputs = ({ targetName = '' }: ExecutorContext, root = '') =>
  ['build', 'prepare'].includes(targetName)
    ? [`dist/${root}`, `${root}/dist`, `${root}/build`, `${root}/public`]
    : [];

/**
 * Whether Nx could store any of a folder. An output that starts with `!` is no
 * proof that it doesn't: Nx copies a folder that it lists as a whole. With only
 * those, it stores everything else in the workspace.
 */
function couldStore(folder: string, context: ExecutorContext): boolean {
  const project = projectOf(context);
  const paths = context.target?.outputs
    ? outputPaths(context.target, project)
    : withoutOutputs(context, project.root).map(posix.normalize);
  const stored = paths.filter((path) => !path.startsWith('!'));
  if (stored.length === 0) return paths.length > 0;
  const inside = posix.join(folder, '/');
  return stored
    .map(beforePattern)
    .some((path) => path.startsWith(inside) || inside.startsWith(path));
}

/**
 * Different every time, so nothing comes from the cache even when
 * `targetDefaults` sets `cache: true`, which a plugin can't override. If node
 * isn't there, sh or cmd answers with the time and a number.
 */
export const NEVER_THE_SAME = {
  runtime: 'node -p performance.timeOrigin || echo $$ $(date) %TIME% %RANDOM%',
};

/** Whether Nx can bring back what a target builds instead of building it. */
function isCached({
  target,
  targetName = '',
  nxJsonConfiguration,
}: ExecutorContext): boolean {
  const isNew = target?.inputs?.some(
    (input) =>
      typeof input === 'object' &&
      'runtime' in input &&
      input.runtime === NEVER_THE_SAME.runtime,
  );
  if (isNew) return false;
  // Nx 18 to 20 can also have a list of names.
  const { tasksRunnerOptions = {} } = (nxJsonConfiguration ?? {}) as {
    tasksRunnerOptions?: Record<
      string,
      { options?: { cacheableOperations?: string[] } }
    >;
  };
  return (
    target?.cache ??
    Object.values(tasksRunnerOptions).some(({ options }) =>
      options?.cacheableOperations?.includes(targetName),
    )
  );
}

/** What to add to a project to turn caching off for this target. */
function uncachedSetting(context: ExecutorContext): string {
  const { name, root = '' } = projectOf(context);
  const { targetName = 'build' } = context;
  const targets = { [targetName]: { cache: false } };
  const own = cachedBy(targetName, join(context.root, root));
  if (own)
    return `Change \`cache\` to \`false\` in ${posix.join(root, own)}:\n\n${JSON.stringify(
      own === 'package.json' ? { nx: { targets } } : { targets },
      null,
      2,
    )}\n`;
  const file = posix.join(root, 'project.json');
  // Without a name, Nx would name the project after its folder.
  const [does, setting] = existsSync(join(context.root, file))
    ? ['Add this to', JSON.stringify({ targets }, null, 2)]
    : ['Create', JSON.stringify({ name, targets }, null, 2)];
  return `${does} ${file}:\n\n${setting}\n`;
}

export interface BuildOptions {
  /** Why nobody can tell what this built, or where. */
  unknown?: string;
  /** For Swift. Xcode says itself what it built. */
  configuration?: 'debug' | 'release';
  /** Where to look for them, if it didn't build in the plugin's folder. */
  elsewhere?: string;
  /** What it certainly built, with nothing to compile too. */
  sure?: readonly string[];
  /** A folder in the tool's own that it could use instead. */
  other?: string;
  /** For Xcode, to check what's in a folder that Nx stores as it is. */
  isBuild?: boolean;
}

/**
 * Builds, then copies the products to where Nx stores them. A build that
 * passes leaves its product there, unless your own settings send it somewhere
 * else, and then it says so. An older product never stays there silently: it's
 * deleted, or named if it could be this build's too. Nx only gets what this
 * build made, and only what still runs with the right libraries when it comes
 * back from the cache.
 */
export async function buildAndPublish(
  context: ExecutorContext,
  from: string,
  products: PublishedProducts | undefined,
  build: () => Promise<{ success: boolean }>,
  {
    unknown,
    configuration,
    elsewhere: ownPlace,
    sure = [],
    other,
    isBuild,
  }: BuildOptions = {},
): Promise<{ success: boolean }> {
  const { root } = context;
  const cached = isCached(context);
  const find = async () =>
    !products || (ownPlace && configuration)
      ? []
      : productsIn(
          root,
          unknown ? inAnyConfiguration(products) : products,
          unknown ? undefined : (configuration ?? 'debug'),
        );
  /** Xcode has a list of what it built. Swift only leaves the files. */
  const states = async () =>
    new Map(
      unknown && configuration
        ? await Promise.all(
            (await find()).map(
              async (file) =>
                [file, await stateOf(join(root, from, file))] as const,
            ),
          )
        : [],
    );
  /** Stops a build that Nx would store and that needs this build folder. */
  const isSafe = async (built: readonly string[]) => {
    const library = cached
      ? await loadsFromBuildFolder(join(root, from), built)
      : undefined;
    if (library)
      logger.error(
        `Xcode built this, but Nx can't cache it. It uses ${library} in ${from}, and a later build replaces that, so a copy from the cache could run with the wrong library. Turn caching off for this target, and build again. ${uncachedSetting(context)}`,
      );
    return !library;
  };
  try {
    checkOutputs(from, context);
    if (products && unknown && cached)
      await publishProducts(root, products, []);
    const before = await lastXcodeBuild(join(root, from));
    const old = await states();
    const result = await build();
    if (!result.success) return result;
    if (!products) {
      // Your own target can store all of DerivedData, with its full paths.
      if (!isBuild || !cached || !couldStore(from, context)) return result;
      const all = await matchingFiles(join(root, from), 'Build/Products/*/*');
      const { built } = await builtByXcode(
        root,
        from,
        [],
        all.filter((file) => posix.basename(file) !== 'PackageFrameworks'),
        before,
      );
      return { success: await isSafe(built) };
    }
    const otherPlace =
      other && existsSync(join(root, from, other))
        ? ` The new ones could be in ${posix.join(from, other)}, which isn't copied.`
        : '';
    const found = await find();
    const { built, elsewhere } = configuration
      ? { built: found, elsewhere: [] }
      : await builtByXcode(root, from, products.files, found, before);
    const warnNothing = (because: string) => {
      const places = [
        ...(configuration ? [] : built.map((file) => posix.join(from, file))),
        ...elsewhere,
      ];
      logger.warn(
        `This build left nothing in ${products.to}, where its products usually are, because ${because}. ${
          places.length > 0
            ? `Look for ${places.join(' and ')}.`
            : ownPlace
              ? `Look ${ownPlace}.`
              : `Look in ${from}, or where your own ${
                  unknown
                    ? 'settings put them'
                    : 'build settings put them, such as `SYMROOT` in the project or an `.xcconfig` file'
                }.`
        }${otherPlace}${
          cached
            ? ' If this came from the cache, they may not be there. Build with `--skip-nx-cache`, or set `cache` to `false` for this target.'
            : ''
        }`,
      );
    };
    // An older one could be beside it, and Nx would store that.
    if (unknown && cached) {
      warnNothing(unknown);
      return result;
    }
    if (!(await isSafe(built))) return { success: false };
    await publishProducts(root, products, built);
    // A Swift package can have nothing but a library that isn't a file.
    if (built.length === 0 && (unknown || !configuration))
      warnNothing(unknown ?? `Xcode didn't list any products in ${from}`);
    else if (cached && storesNothing(products.to, context))
      logger.warn(
        "Nx stored none of what this built, because the target's `outputs` leave it out. Set `cache` to `false` for this target, or a build from the cache leaves you without it.",
      );
    const current = otherPlace
      ? []
      : await productsIn(root, { ...products, files: sure });
    const unchanged = [...(await states())]
      .filter(
        ([file, state]) => old.get(file) === state && !current.includes(file),
      )
      .map(([file]) => posix.join(products.to, file));
    if (unchanged.length > 0)
      logger.warn(
        `These can be from an earlier build, because ${unknown} and this build didn't change them: ${unchanged.join(', ')}${otherPlace && `.${otherPlace}`}`,
      );
    return result;
  } catch (error) {
    logger.error((error as Error).message);
    return { success: false };
  }
}
