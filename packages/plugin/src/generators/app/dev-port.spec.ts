import {
  addProjectConfiguration,
  readProjectConfiguration,
  writeJson,
} from '@nx/devkit';
import { createTreeWithEmptyWorkspace } from '@nx/devkit/testing';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  apiDevPortSource,
  configureApiDevPort,
  configureWorkerDevPort,
  workerDevServerSource,
} from './dev-port';

let root: string;

function write(path: string, content: string): void {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), content);
}

/** Run a script from an unrelated directory, with PORT set only when given. */
function node(args: string[], port?: string): string {
  const env = { ...process.env };
  delete env.PORT;
  return execFileSync(process.execPath, args, {
    cwd: tmpdir(),
    env: port === undefined ? env : { ...env, PORT: port },
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'megamono-dev-port-'));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const cases = [
  [undefined, { ports: { app: 41001 } }, '41001'],
  ['48123', { ports: { app: 41001 } }, '48123'],
  ['', { ports: { app: 41001 } }, '41001'],
  [undefined, { ports: { other: 41001 } }, '45000'],
  [undefined, undefined, '45000'],
] as const;

describe('API development port', () => {
  it.each(cases)(
    'prefers PORT=%s, then megamono.json (%j)',
    (port, config, expected) => {
      write('apps/app/scripts/dev-port.cjs', apiDevPortSource(45000, 'app'));
      if (config) write('megamono.json', JSON.stringify(config));
      expect(
        node(
          [
            '--require',
            join(root, 'apps/app/scripts/dev-port.cjs'),
            '--print',
            'process.env.PORT',
          ],
          port,
        ),
      ).toBe(expected);
    },
  );

  it('preloads the port and keeps existing serve options', () => {
    const tree = createTreeWithEmptyWorkspace();
    addProjectConfiguration(tree, 'acme-api', {
      root: 'apps/api',
      targets: {
        serve: {
          executor: '@nx/js:node',
          options: {
            buildTarget: 'acme-api:build',
            runtimeArgs: ['--trace-warnings'],
          },
        },
      },
    });
    configureApiDevPort(tree, 'acme-api', 'apps/api', 45000, 'api');
    expect(readProjectConfiguration(tree, 'acme-api').targets?.serve).toEqual({
      executor: '@nx/js:node',
      options: {
        buildTarget: 'acme-api:build',
        runtimeArgs: [
          '--trace-warnings',
          '--require',
          './apps/api/scripts/dev-port.cjs',
        ],
      },
    });
    expect(tree.read('apps/api/scripts/dev-port.cjs', 'utf8')).toBe(
      apiDevPortSource(45000, 'api'),
    );
  });

  it('leaves a serve target with another executor alone', () => {
    const tree = createTreeWithEmptyWorkspace();
    addProjectConfiguration(tree, 'acme-api', {
      root: 'apps/api',
      targets: { serve: { command: 'node main.js' } },
    });
    configureApiDevPort(tree, 'acme-api', 'apps/api', 45000, 'api');
    expect(readProjectConfiguration(tree, 'acme-api').targets?.serve).toEqual({
      command: 'node main.js',
    });
    expect(tree.exists('apps/api/scripts/dev-port.cjs')).toBe(false);
  });
});

describe('Worker development server', () => {
  const launcher = () => join(root, 'apps/app/scripts/dev-server.cjs');
  beforeEach(() => {
    write(
      'apps/app/scripts/dev-server.cjs',
      workerDevServerSource(45000, 'app'),
    );
    write(
      'node_modules/wrangler/package.json',
      JSON.stringify({
        name: 'wrangler',
        bin: { wrangler: './bin/wrangler.js' },
      }),
    );
    write(
      'node_modules/wrangler/bin/wrangler.js',
      'console.log(JSON.stringify(process.argv.slice(2)));\n',
    );
  });

  it.each(cases)(
    'prefers PORT=%s, then megamono.json (%j)',
    (port, config, expected) => {
      if (config) write('megamono.json', JSON.stringify(config));
      const args = JSON.parse(node([launcher(), '--env=staging'], port));
      expect(args).toEqual([
        'dev',
        '--config',
        expect.stringMatching(/apps\/app\/wrangler\.jsonc$/),
        '--env=staging',
        '--port',
        expected,
      ]);
    },
  );

  it('lets an explicit --port argument win', () => {
    expect(
      JSON.parse(node([launcher(), '--port=9000'], '48123')).slice(3),
    ).toEqual(['--port=9000']);
  });

  it('rejects an invalid PORT before starting Wrangler', () => {
    expect(() => node([launcher()], '123x')).toThrow('PORT must be an integer');
  });

  it.each([
    [undefined, ['dev', 'serve']],
    ['develop', ['develop', 'serve']],
    [false, ['serve']],
  ] as const)('honors devTargetName %s', (devTargetName, expected) => {
    const tree = createTreeWithEmptyWorkspace();
    writeJson(tree, 'nx.json', {
      plugins: [
        {
          plugin: '@megamono/nx-cloudflare',
          options: devTargetName === undefined ? {} : { devTargetName },
        },
      ],
    });
    addProjectConfiguration(tree, 'acme-events', { root: 'apps/events' });
    configureWorkerDevPort(tree, 'acme-events', 'apps/events', 8787, 'events');
    const targets = readProjectConfiguration(tree, 'acme-events').targets ?? {};
    expect(Object.keys(targets).sort()).toEqual([...expected].sort());
    for (const target of Object.values(targets))
      expect(target).toMatchObject({
        executor: 'nx:run-commands',
        options: {
          command: 'node apps/events/scripts/dev-server.cjs',
          cwd: '{workspaceRoot}',
        },
      });
  });
});
