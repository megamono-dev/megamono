import type { ExecutorContext } from '@nx/devkit';
import { spawn } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { phpCommand } from '../lib/php-command';
import { phpEnvironment } from '../lib/task-environment';

export function safeRoot(workspaceRoot: string, root: string): string {
  if (!root || isAbsolute(root) || root.split(/[\\/]/).includes('..'))
    throw new Error('Expected a workspace-relative project root.');
  const workspace = realpathSync(workspaceRoot),
    target = realpathSync(resolve(workspace, root));
  const path = relative(workspace, target);
  if (
    path === '..' ||
    path.startsWith(`..${process.platform === 'win32' ? '\\' : '/'}`) ||
    isAbsolute(path)
  )
    throw new Error('Project root escapes the workspace.');
  return target;
}
export async function runTool(
  tool: string,
  args: readonly string[],
  cwd: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<void> {
  await new Promise<void>((resolvePromise, reject) => {
    const child = spawn(tool, [...args], {
      cwd,
      env,
      shell: false,
      stdio: 'inherit',
    });
    child.once('error', reject);
    child.once('exit', (code, signal) =>
      code === 0
        ? resolvePromise()
        : reject(new Error(`${tool} failed (${signal ?? code}).`)),
    );
  });
}
export interface CommandOptions {
  root: string;
  tool: 'php' | 'composer' | 'herd' | 'npm';
  args: string[];
  runtime?: 'system' | 'herd';
}
export default async function command(
  options: CommandOptions,
  context: ExecutorContext,
) {
  if (
    !['php', 'composer', 'herd', 'npm'].includes(options.tool) ||
    !Array.isArray(options.args) ||
    options.args.some((arg) => typeof arg !== 'string' || arg.includes('\0'))
  )
    throw new Error('Invalid PHP tool command.');
  const herd =
    options.runtime === 'herd' && ['php', 'composer'].includes(options.tool);
  const root = safeRoot(context.root, options.root);
  await runTool(
    herd ? 'herd' : options.tool,
    herd ? [options.tool, ...options.args] : options.args,
    root,
    commandEnvironment(options, context, root),
  );
  return { success: true };
}

function commandEnvironment(
  options: CommandOptions,
  context: ExecutorContext,
  appRoot: string,
): NodeJS.ProcessEnv {
  const { targetName: target, configurationName: configuration } = context;
  const command = phpCommand(options.tool, options.args, appRoot, target);
  const workspaceRoot = safeRoot(context.root, '.');
  const project =
    context.projectsConfigurations?.projects[context.projectName ?? ''];
  const { env, leftOut, setForTests } = phpEnvironment({
    command,
    workspaceRoot,
    projectRoot: project && join(workspaceRoot, project.root),
    target,
    configuration,
  });
  if (setForTests)
    console.log(
      `Nothing sets ${setForTests} for these tests, so they use the app's own database, from .env or config/database.php, and can empty it. To prevent that, set ${setForTests} in phpunit.xml.`,
    );
  // CI often copies its values into `.env`, and then the two look the same.
  if (leftOut.length && process.env.CI && process.env.CI !== 'false')
    console.log(
      `Left out of these tests, because an .env file sets the same value and your test settings come first: ${leftOut.join(', ')}. If CI sets one of these for tests, write it to .env.${target ?? 'test'} in the app's folder.`,
    );
  return env;
}
