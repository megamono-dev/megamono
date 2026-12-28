import {
  logger,
  type ExecutorContext,
  type TargetConfiguration,
} from '@nx/devkit';
import { join, posix } from 'node:path';
import { literal } from './products';
import { productsIn, publishProducts, type PublishedProducts } from './publish';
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

/** Whether Nx caches a target and stores nothing from a folder. */
const storesNothing = (folder: string, context: ExecutorContext) =>
  context.target?.cache === true &&
  !outputPaths(context.target, projectOf(context)).some(
    (path) =>
      path.startsWith(prefixOf(folder)) ||
      prefixOf(folder).startsWith(`${path}/`),
  );

/**
 * Builds, then copies the products to where Nx stores them. When it can't tell
 * what this build made, it only removes the older ones, so Nx can't store
 * those. The configuration is for Swift, and Xcode says itself what it built.
 */
export async function buildAndPublish(
  context: ExecutorContext,
  from: string,
  products: PublishedProducts | undefined,
  build: () => Promise<{ success: boolean }>,
  unknown?: string,
  configuration?: 'debug' | 'release',
): Promise<{ success: boolean }> {
  const { root } = context;
  const warn = (because: string) =>
    logger.warn(
      `Nx stored none of what this built, because ${because}. Set \`cache\` to false for this target, or a build from the cache leaves you without it.`,
    );
  try {
    checkOutputs(from, context);
    if (products && unknown) await publishProducts(root, products, []);
    const before = await lastXcodeBuild(join(root, from));
    const result = await build();
    if (!result.success || !products) return result;
    if (unknown) {
      warn(unknown);
      return result;
    }
    const found = await productsIn(root, products, configuration);
    const built = configuration
      ? found
      : await builtByXcode(root, from, found, before);
    const library = await loadsFromBuildFolder(join(root, from), built);
    await publishProducts(root, products, library ? [] : built);
    if (library)
      warn(`it uses ${library} in ${from}, which a later build replaces`);
    // A Swift package can have nothing but a library that isn't a file.
    else if (built.length === 0 && !configuration)
      warn(`Xcode put no products in ${from}`);
    else if (storesNothing(products.to, context))
      warn("the target's `outputs` leave it out");
    return result;
  } catch (error) {
    logger.error((error as Error).message);
    return { success: false };
  }
}
