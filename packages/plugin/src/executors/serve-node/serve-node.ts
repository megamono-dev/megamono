import { runExecutor, type ExecutorContext } from '@nx/devkit';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ServeNodeExecutorSchema } from './schema';

const NODE_EXECUTOR = '@nx/js:node';

/** Read the port on every start, so megamono.json stays its only record. */
function configuredPort(root: string, name: string): string | undefined {
  const path = join(root, 'megamono.json');
  if (!existsSync(path)) return undefined;
  const { ports } = JSON.parse(readFileSync(path, 'utf8')) as {
    ports?: Record<string, unknown>;
  };
  const port = ports?.[name];
  return Number.isInteger(port) ? String(port) : undefined;
}

export default async function* serveNodeExecutor(
  { portName, ...options }: ServeNodeExecutorSchema,
  context: ExecutorContext,
): AsyncGenerator<{ success: boolean }> {
  const { projectName, targetName, configurationName, projectsConfigurations } =
    context;
  const project = projectsConfigurations.projects[projectName ?? ''];
  const target = project?.targets?.[targetName ?? ''];
  if (!projectName || !targetName || !target)
    throw new Error('serve-node must run as a project target.');
  // @nx/js:node starts the application with this process's environment. With
  // no recorded port, the application's own default applies.
  const port = process.env.PORT || configuredPort(context.root, portName);
  if (port) process.env.PORT = port;
  yield* await runExecutor<{ success: boolean }>(
    {
      project: projectName,
      target: targetName,
      // @nx/js:node derives NODE_ENV from the configuration's name.
      configuration: configurationName,
    },
    options,
    {
      ...context,
      projectsConfigurations: {
        ...projectsConfigurations,
        projects: {
          ...projectsConfigurations.projects,
          [projectName]: {
            ...project,
            targets: {
              ...project.targets,
              // The resolved options already include the configuration's.
              [targetName]: {
                ...target,
                executor: NODE_EXECUTOR,
                options: {},
                configurations: configurationName
                  ? { [configurationName]: {} }
                  : {},
                defaultConfiguration: undefined,
              },
            },
          },
        },
      },
    },
  );
}
