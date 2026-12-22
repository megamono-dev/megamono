import {
  getProjects,
  readJson,
  updateProjectConfiguration,
  type Tree,
} from '@nx/devkit';
import { nxWorkspaceCapabilities } from '../../lib/workspace-compatibility';

/**
 * Source of a CommonJS `configuredPort()` for a script in `<app>/scripts`.
 * Reading megamono.json at startup keeps `ports` the only place a development
 * port is recorded: nothing generated has to be rewritten when it changes.
 */
export function configuredPortSource(portKey: string): string {
  return `// megamono.json ports.${portKey} wins over the port recorded at generation.
function configuredPort() {
  const { existsSync, readFileSync } = require('node:fs');
  for (let directory = resolve(__dirname, '..'); ; ) {
    const file = resolve(directory, 'megamono.json');
    if (existsSync(file)) {
      const value = JSON.parse(readFileSync(file, 'utf8')).ports?.[${JSON.stringify(portKey)}];
      return Number.isInteger(value) ? String(value) : undefined;
    }
    const parent = resolve(directory, '..');
    if (parent === directory) return undefined;
    directory = parent;
  }
}`;
}

/** Preloaded by the API's serve target, so deployed code never reads megamono.json. */
export function apiDevPortSource(defaultPort: number, portKey: string): string {
  return `// Loaded before the API by its serve target and e2e tests. Deployments only see PORT.
const { resolve } = require('node:path');
${configuredPortSource(portKey)}
process.env.PORT ||= configuredPort() ?? '${defaultPort}';
`;
}

/** Give the API's serve target and its e2e project the megamono.json port. */
export function configureApiDevPort(
  tree: Tree,
  projectName: string,
  directory: string,
  port: number,
  portKey: string,
): void {
  const project = getProjects(tree).get(projectName);
  const serve = project?.targets?.serve;
  if (!project || serve?.executor !== '@nx/js:node') return;
  const script = `${directory}/scripts/dev-port.cjs`;
  tree.write(script, apiDevPortSource(port, portKey));
  updateProjectConfiguration(tree, projectName, {
    ...project,
    targets: {
      ...project.targets,
      serve: {
        ...serve,
        options: {
          ...serve.options,
          // The executor's own port option is the debugger port.
          runtimeArgs: [
            ...(serve.options?.runtimeArgs ?? []),
            '--require',
            `./${script}`,
          ],
        },
      },
    },
  });
}

/** `wrangler dev` ignores PORT, so the launcher passes the port explicitly. */
export function workerDevServerSource(
  defaultPort: number,
  portKey: string,
): string {
  return `// Run directly or through Nx; resolution never depends on the invoking directory.
const { spawn } = require('node:child_process');
const { dirname, resolve } = require('node:path');
${configuredPortSource(portKey)}
const args = process.argv.slice(2);
if (!args.some((arg) => arg === '--port' || arg.startsWith('--port='))) {
  const port = process.env.PORT || configuredPort() || '${defaultPort}';
  if (!/^\\d+$/.test(port) || Number(port) > 65535) throw new Error('PORT must be an integer from 0 to 65535.');
  args.push('--port', port);
}
const manifest = require.resolve('wrangler/package.json');
const wrangler = resolve(dirname(manifest), require(manifest).bin.wrangler);
const child = spawn(process.execPath, [wrangler, 'dev', '--config', resolve(__dirname, '../wrangler.jsonc'), ...args], { stdio: 'inherit' });
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => child.kill(signal));
child.once('error', error => { console.error(error.message); process.exitCode = 1; });
child.once('exit', (code, signal) => { process.exitCode = code ?? (signal ? 1 : 0); });
`;
}

/** Point the Worker's inferred dev target, and a familiar serve, at the launcher. */
export function configureWorkerDevPort(
  tree: Tree,
  projectName: string,
  directory: string,
  port: number,
  portKey: string,
): void {
  const project = getProjects(tree).get(projectName);
  if (!project) throw new Error(`Cloudflare did not generate ${projectName}.`);
  const nx = readJson<{
    plugins?: (
      string | { plugin: string; options?: { devTargetName?: string | false } }
    )[];
  }>(tree, 'nx.json');
  const registration = nx.plugins?.find(
    (entry) =>
      typeof entry === 'object' && entry.plugin === '@megamono/nx-cloudflare',
  );
  const dev =
    typeof registration === 'object'
      ? (registration.options?.devTargetName ?? 'dev')
      : 'dev';
  const script = `${directory}/scripts/dev-server.cjs`;
  const target = {
    executor: 'nx:run-commands',
    cache: false,
    ...(nxWorkspaceCapabilities(tree).continuousTargets
      ? { continuous: true }
      : {}),
    // Run from the workspace root, like the inferred per-environment commands.
    options: { command: `node ${script}`, cwd: '{workspaceRoot}' },
  };
  tree.write(script, workerDevServerSource(port, portKey));
  updateProjectConfiguration(tree, projectName, {
    ...project,
    targets: {
      ...project.targets,
      ...(dev ? { [dev]: target } : {}),
      serve: target,
    },
  });
}
