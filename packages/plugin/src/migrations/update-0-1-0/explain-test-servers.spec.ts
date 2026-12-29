import {
  addProjectConfiguration,
  logger,
  updateJson,
  updateProjectConfiguration,
  type Tree,
} from '@nx/devkit';
import { createTreeWithEmptyWorkspace } from '@nx/devkit/testing';
import explain from './explain-test-servers';

const CONFIG = 'apps/web-e2e/playwright.config.mts';
const TEARDOWN = 'apps/api-e2e/src/support/global-teardown.ts';
const JEST = 'apps/api-e2e/jest.config.cjs';
const playwright = (
  command: string,
  more = '',
) => `const port = process.env['PORT'] || '4200';
export default defineConfig({
  webServer: {
    command: \`${command} run acme-web:serve --port=\${port}\`,
    cwd: workspaceRoot,${more}
  },
});
`;

/** A web app and an API with their tests, as an earlier prerelease made them. */
function repository(nx = '23.2.1'): Tree {
  const tree = createTreeWithEmptyWorkspace();
  updateJson(tree, 'package.json', (value) => ({
    ...value,
    devDependencies: { nx },
  }));
  for (const name of ['web', 'web-e2e', 'api', 'api-e2e'])
    addProjectConfiguration(tree, `acme-${name}`, { root: `apps/${name}` });
  tree.write(CONFIG, playwright('npm exec nx --'));
  startsApi(tree, 'acme-api:serve');
  tree.write(JEST, 'const swcJestConfig = JSON.parse(\n');
  tree.write(
    TEARDOWN,
    `import { killPort } from '@nx/node/utils';

module.exports = async function () {
  const port = process.env.PORT ? Number(process.env.PORT) : 3000;
  await killPort(port);
};
`,
  );
  return tree;
}

/** What the API's tests depend on besides the build. */
function startsApi(tree: Tree, ...tasks: string[]): void {
  updateProjectConfiguration(tree, 'acme-api-e2e', {
    root: 'apps/api-e2e',
    targets: { e2e: { dependsOn: ['acme-api:build', ...tasks] } },
  });
}

async function said(tree: Tree): Promise<string[]> {
  const contents = () =>
    tree.listChanges().map(({ path, content }) => [path, String(content)]);
  const before = contents();
  const info = vi.spyOn(logger, 'info').mockImplementation(() => undefined);
  await explain(tree);
  const lines = info.mock.calls.map(([line]) => String(line));
  info.mockRestore();
  expect(contents()).toEqual(before);
  return lines.sort();
}

describe('the note about the servers of tests', () => {
  it('names each file and what to change, and changes nothing', async () => {
    const [api, web, ...more] = await said(repository());
    expect(more).toEqual([]);
    expect(api).toContain(`\`${TEARDOWN}\``);
    expect(api).toContain('`await killPort(port)`');
    expect(web).toContain(`\`${CONFIG}\``);
    expect(web).toContain(
      "\n    gracefulShutdown: { signal: 'SIGTERM', timeout: 15_000 },\n",
    );
  });

  it.each(['npm exec nx --', 'pnpm exec nx', 'yarn nx'])(
    'finds a server that starts with %s',
    async (command) => {
      const tree = repository();
      tree.delete(TEARDOWN);
      tree.write(CONFIG, playwright(command));
      expect(await said(tree)).toHaveLength(1);
    },
  );

  it('says nothing once the files are changed', async () => {
    const tree = repository();
    tree.write(
      CONFIG,
      playwright(
        'npm exec nx --',
        "\n    gracefulShutdown: { signal: 'SIGTERM', timeout: 15_000 },",
      ),
    );
    tree.write(TEARDOWN, 'module.exports = async function () {};\n');
    expect(await said(tree)).toEqual([]);
  });

  it('says nothing about a server that Playwright can stop', async () => {
    const tree = repository();
    tree.delete(TEARDOWN);
    updateProjectConfiguration(tree, 'acme-web', {
      root: 'apps/web',
      targets: { serve: { executor: '@acme/tools:serve' } },
    });
    expect(await said(tree)).toEqual([]);

    tree.write(
      CONFIG,
      playwright('').replace(/command: .*/, "command: 'next dev',"),
    );
    updateProjectConfiguration(tree, 'acme-web', { root: 'apps/web' });
    expect(await said(tree)).toEqual([]);
  });

  it('names the target from 0.1.0-next.0 that Ctrl+C ends too early', async () => {
    const tree = repository();
    tree.delete(TEARDOWN);
    updateProjectConfiguration(tree, 'acme-web', {
      root: 'apps/web',
      targets: { serve: { executor: '@nx/next:server' } },
    });
    const e2e = (executor: string, options: object) =>
      updateProjectConfiguration(tree, 'acme-web-e2e', {
        root: 'apps/web-e2e',
        targets: { e2e: { executor, options } },
      });
    e2e('@nx/playwright:playwright', { config: CONFIG });
    const [line, ...more] = await said(tree);
    expect(more).toEqual([]);
    expect(line).toContain('`apps/web-e2e/project.json`');
    expect(line).toContain(
      '\n    "executor": "nx:run-commands",\n    "options": { "command": "playwright test", "cwd": "apps/web-e2e" },\n',
    );

    // The advice would lose somebody's own options.
    e2e('@nx/playwright:playwright', { config: CONFIG, workers: 1 });
    expect(await said(tree)).toEqual([]);
    e2e('nx:run-commands', { command: 'playwright test', cwd: 'apps/web-e2e' });
    expect(await said(tree)).toEqual([]);
  });

  it.each([
    ['npm', 'npm exec playwright -- install'],
    ['pnpm', 'pnpm exec playwright install'],
    ['yarn', 'yarn playwright install'],
    ['bun', 'bunx playwright install'],
  ])(
    'says how to install browsers with %s',
    async (packageManager, command) => {
      const tree = repository();
      tree.delete(TEARDOWN);
      tree.write(
        'megamono.json',
        JSON.stringify({ conventions: { packageManager } }),
      );
      updateProjectConfiguration(tree, 'acme-web', {
        root: 'apps/web',
        targets: { serve: { executor: '@nx/next:server' } },
      });
      updateProjectConfiguration(tree, 'acme-web-e2e', {
        root: 'apps/web-e2e',
        targets: {
          e2e: {
            executor: '@nx/playwright:playwright',
            options: { config: CONFIG },
          },
        },
      });
      expect(await said(tree)).toEqual([
        expect.stringContaining(
          `Run \`${command}\` on each new machine, in CI,`,
        ),
      ]);
    },
  );

  it("says nothing about API tests that Megamono didn't make", async () => {
    const tree = repository();
    tree.delete(CONFIG);
    expect(await said(tree)).toHaveLength(1);
    tree.write(JEST, 'module.exports = {};\n');
    expect(await said(tree)).toEqual([]);
  });

  it("says nothing about API tests that don't start the API", async () => {
    const tree = repository();
    tree.delete(CONFIG);
    startsApi(tree);
    expect(await said(tree)).toEqual([]);
  });

  it('says nothing before Nx 23', async () => {
    expect(await said(repository('23.0.0'))).toHaveLength(2);
    expect(await said(repository('22.7.12'))).toEqual([]);
  });
});
