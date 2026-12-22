import type { ExecutorContext } from '@nx/devkit';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const runExecutor = vi.hoisted(() => vi.fn());
vi.mock('@nx/devkit', async (original) => ({
  ...(await original<typeof import('@nx/devkit')>()),
  runExecutor,
}));

import serveNode from './serve-node';

let root: string;
let served: string | undefined;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'megamono-serve-node-'));
  served = undefined;
  runExecutor.mockReset().mockImplementation(async () => {
    served = process.env.PORT;
    return (async function* () {
      yield { success: true };
    })();
  });
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

function context(): ExecutorContext {
  return {
    root,
    cwd: root,
    isVerbose: false,
    projectName: 'acme-api',
    targetName: 'serve',
    configurationName: 'development',
    projectsConfigurations: {
      version: 2,
      projects: {
        'acme-api': {
          root: 'apps/api',
          targets: {
            serve: {
              executor: '@megamono/plugin:serve-node',
              defaultConfiguration: 'development',
              options: { portName: 'api', buildTarget: 'acme-api:build' },
              configurations: { development: {} },
            },
          },
        },
      },
    },
  } as unknown as ExecutorContext;
}

describe('serve-node', () => {
  it.each([
    [undefined, { ports: { api: 41001 } }, '41001'],
    ['48123', { ports: { api: 41001 } }, '48123'],
    ['', { ports: { api: 41001 } }, '41001'],
    [undefined, { ports: { site: 41001 } }, undefined],
    [undefined, { ports: { api: '41001' } }, undefined],
    [undefined, undefined, undefined],
  ])(
    'prefers PORT=%s, then megamono.json (%j)',
    async (port, config, expected) => {
      vi.stubEnv('PORT', port);
      if (config)
        writeFileSync(join(root, 'megamono.json'), JSON.stringify(config));
      const results = [];
      for await (const result of serveNode(
        { portName: 'api', buildTarget: 'acme-api:build:development' },
        context(),
      ))
        results.push(result);
      expect(results).toEqual([{ success: true }]);
      expect(served).toBe(expected);
    },
  );

  it('delegates its resolved options to @nx/js:node once', async () => {
    vi.stubEnv('PORT', undefined);
    const original = context();
    for await (const _ of serveNode(
      {
        portName: 'api',
        buildTarget: 'acme-api:build:development',
        watch: false,
      },
      original,
    ));
    expect(runExecutor).toHaveBeenCalledOnce();
    const [description, options, delegated] = runExecutor.mock.calls[0];
    expect(description).toEqual({
      project: 'acme-api',
      target: 'serve',
      configuration: 'development',
    });
    expect(options).toEqual({
      buildTarget: 'acme-api:build:development',
      watch: false,
    });
    expect(
      delegated.projectsConfigurations.projects['acme-api'].targets.serve,
    ).toMatchObject({
      executor: '@nx/js:node',
      options: {},
      configurations: { development: {} },
    });
    expect(
      original.projectsConfigurations.projects['acme-api'].targets?.serve
        .executor,
    ).toBe('@megamono/plugin:serve-node');
  });

  it('keeps the selected configuration, which sets NODE_ENV', async () => {
    for await (const _ of serveNode(
      { portName: 'api', buildTarget: 'acme-api:build:production' },
      { ...context(), configurationName: 'production' },
    ));
    const [description, , delegated] = runExecutor.mock.calls[0];
    expect(description.configuration).toBe('production');
    // Nx rejects a configuration name that the target doesn't list.
    expect(
      delegated.projectsConfigurations.projects['acme-api'].targets.serve
        .configurations,
    ).toEqual({ production: {} });
  });
});
