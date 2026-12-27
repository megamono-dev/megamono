import type { ExecutorContext, TargetConfiguration } from '@nx/devkit';
import { posix } from 'node:path';
import { literal } from './products';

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
export function checkOutputs(folder: string, context: ExecutorContext): void {
  const project = projectOf(context);
  if (outputsInside(folder, context.target, undefined, project).length > 0)
    throw new Error(
      `This target has outputs in ${folder}, where only Xcode or Swift can put anything. Remove them, and Nx stores the finished products.`,
    );
}

/** Whether Nx caches a target and stores nothing from a folder. */
export const storesNothing = (folder: string, context: ExecutorContext) =>
  context.target?.cache === true &&
  !outputPaths(context.target, projectOf(context)).some(
    (path) =>
      path.startsWith(prefixOf(folder)) ||
      prefixOf(folder).startsWith(`${path}/`),
  );
