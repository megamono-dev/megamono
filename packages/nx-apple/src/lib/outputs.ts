import type { ExecutorContext, TargetConfiguration } from '@nx/devkit';
import { posix } from 'node:path';
import { literal } from './products';

/**
 * The outputs of a target that are inside a folder, as paths from it. Nx puts
 * those back without the rest of the folder.
 */
export function outputsInside(
  folder: string,
  target: TargetConfiguration | undefined,
  options: object = target?.options ?? {},
  project: { name?: string; root?: string } = {},
): string[] {
  const prefix = `${literal(posix.normalize(folder))}/`;
  return (target?.outputs ?? []).flatMap((output) => {
    const path = posix.normalize(
      output
        .replace(/^\{workspaceRoot\}\/?/, '')
        .replaceAll('{projectRoot}', project.root ?? '')
        .replaceAll('{projectName}', project.name ?? '')
        .replace(/\{options\.([^}]+)\}/g, (_, name) =>
          String((options as Record<string, unknown>)[name] ?? '*'),
        ),
    );
    return path.startsWith(prefix)
      ? [path.slice(prefix.length).replace(/\/$/, '')]
      : [];
  });
}

/** Fails if Nx would put part of the tool's own folder back. */
export function checkOutputs(folder: string, context: ExecutorContext): void {
  const name = context.projectName ?? '';
  const root = context.projectGraph?.nodes[name]?.data.root;
  const { target } = context;
  if (outputsInside(folder, target, undefined, { name, root }).length > 0)
    throw new Error(
      `This target has outputs in ${folder}, where only Xcode or Swift can put anything. Remove them, and Nx stores the finished products.`,
    );
}
