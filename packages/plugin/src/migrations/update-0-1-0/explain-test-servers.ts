import { isDeepStrictEqual } from 'node:util';
import {
  getProjects,
  logger,
  type ProjectConfiguration,
  type Tree,
} from '@nx/devkit';
import { packageManagerInTree } from '../../lib/package-manager';
import { nxWorkspaceCapabilities } from '../../lib/workspace-compatibility';

/**
 * From 0.1.0-next.0 or 0.1.0-next.1. The browser tests left their server
 * running, and the API tests stopped any server on the API's port, even one that
 * somebody else had started. An upgrade never edits a repository's projects, so
 * this only says what to change in the files that Megamono made.
 */
export default async function explainTestServers(tree: Tree): Promise<void> {
  // Nx 23 gives a command a process group of its own. Playwright then kills Nx,
  // but not the server. Older versions don't always wait until an API has stopped.
  if (nxWorkspaceCapabilities(tree).major < 23) return;
  const projects = getProjects(tree);
  for (const { root, targets } of projects.values()) {
    if (!root.endsWith('-e2e')) continue;
    const server = testedServer(tree, root, projects);
    if (server?.isCommand && !server.stops)
      logger.info(
        `The browser tests in \`${root}\` leave their development server running. In the \`webServer\` of \`${root}/playwright.config.mts\`, add this line, which needs Playwright 1.50 or newer:\n\n    gracefulShutdown: { signal: 'SIGTERM', timeout: 15_000 },\n`,
      );
    // In 0.1.0-next.0. On Ctrl+C, this executor ends before Playwright has stopped
    // the server.
    if (
      server &&
      targets?.e2e?.executor === '@nx/playwright:playwright' &&
      isDeepStrictEqual(targets.e2e.options, {
        config: `${root}/playwright.config.mts`,
      })
    )
      logger.info(
        `When you stop the browser tests in \`${root}\` with Ctrl+C, their development server keeps running. In \`${root}/project.json\`, set these in the \`e2e\` target:\n\n    "executor": "nx:run-commands",\n    "options": { "command": "playwright test", "cwd": "${root}" },\n\nThe target then no longer installs browsers. Run \`${packageManagerInTree(tree).exec('playwright', ['install'])}\` on each new machine, in CI, and after you update Playwright.`,
      );
    const teardown = `${root}/src/support/global-teardown.ts`;
    // Apps made before Nx 21 have tests that don't start the API.
    if (
      /^const swcJestConfig = /m.test(
        tree.read(`${root}/jest.config.cjs`, 'utf8') ?? '',
      ) &&
      targets?.e2e?.dependsOn?.some(
        (task) => typeof task === 'string' && task.endsWith(':serve'),
      ) &&
      /^\s*await killPort\(port\);/m.test(tree.read(teardown, 'utf8') ?? '')
    )
      logger.info(
        `The API tests in \`${root}\` stop whatever uses the API's port when they end, even a server that you started yourself. Nx already stops the one that it starts for them. In \`${teardown}\`, remove the \`killPort\` import, \`const port\` and \`await killPort(port)\`.`,
      );
  }
}

/** The server that Playwright starts through Nx, in Megamono's config. */
function testedServer(
  tree: Tree,
  root: string,
  projects: ReadonlyMap<string, ProjectConfiguration>,
): { isCommand: boolean; stops: boolean } | undefined {
  const config = tree.read(`${root}/playwright.config.mts`, 'utf8') ?? '';
  const [, name] =
    /^\s*command: `[^`]*\bnx (?:-- )?run (\S+):serve --port=/m.exec(config) ??
    [];
  if (!name) return undefined;
  // Without a target of its own, Nx's plugin for Next.js infers a command.
  const executor = projects.get(name)?.targets?.serve?.executor;
  return {
    isCommand: !executor || executor === 'nx:run-commands',
    stops: /\bgracefulShutdown\b/.test(config),
  };
}
