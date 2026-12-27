import {
  logger,
  type ExecutorContext,
  type TargetConfiguration,
} from '@nx/devkit';
import { posix } from 'node:path';
import { literal } from './products';
import { publishProducts, type PublishedProducts } from './publish';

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
 * Builds, then copies the products to where Nx stores them. When something
 * moved them, it only removes the older ones, so Nx can't store those.
 */
export async function buildAndPublish(
  context: ExecutorContext,
  from: string,
  products: PublishedProducts | undefined,
  build: () => Promise<{ success: boolean }>,
  movedBy?: string,
  configuration?: 'debug' | 'release',
): Promise<{ success: boolean }> {
  const warn = (because?: string) =>
    logger.warn(
      `Nx stored none of what this built, because ${because ? `of ${because}` : `there are no products in ${from}`}. Set \`cache\` to false for this target, or a build from the cache leaves you without them.`,
    );
  try {
    checkOutputs(from, context);
    if (products && movedBy)
      await publishProducts(context.root, products, null);
    const result = await build();
    if (!result.success || !products) return result;
    if (movedBy) warn(movedBy);
    else {
      const count = await publishProducts(
        context.root,
        products,
        configuration,
      );
      // A Swift package can have nothing but a library that isn't a file.
      if (count === 0 && products.files[0]?.startsWith('Build/')) warn();
      else if (storesNothing(products.to, context))
        warn("the target's `outputs`");
    }
    return result;
  } catch (error) {
    logger.error((error as Error).message);
    return { success: false };
  }
}
