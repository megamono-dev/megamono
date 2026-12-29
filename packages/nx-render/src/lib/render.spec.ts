import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import type { ProjectConfiguration } from '@nx/devkit';
import {
  createNodes,
  getRenderDiagnostics,
  parseRenderBlueprint,
  projectsFromRenderBlueprint,
  type RenderProjectMetadata,
} from './render';

const blueprint = `
services:
  - type: web
    name: starterpacks-api
    runtime: node
    rootDir: apps/api
    buildCommand: yarn nx run api:build
    startCommand: yarn nx run api:serve:production
    healthCheckPath: /health
    numInstances: 2
    buildFilter:
      paths: [apps/api/**, libs/**, yarn.lock]
    envVars:
      - key: DATABASE_URL
        fromDatabase: { name: primary, property: connectionString }
      - key: REDIS_URL
        fromService: { name: cache, type: keyvalue, property: connectionString }
  - type: worker
    name: firehose
    runtime: node
    rootDir: apps/firehose
    buildCommand: yarn nx run firehose:build
    startCommand: yarn nx run firehose:serve:production
  - type: keyvalue
    name: cache
    maxmemoryPolicy: allkeys-lru
databases:
  - name: primary
`;

describe('Render Blueprint inference', () => {
  it('parses selected services and resources without secret values', () => {
    const parsed = parseRenderBlueprint(blueprint);
    expect(parsed.diagnostics).toEqual([]);
    expect(parsed.resources).toEqual([
      { name: 'cache', type: 'keyvalue', maxmemoryPolicy: 'allkeys-lru' },
      { name: 'primary', type: 'postgres' },
    ]);
    expect(parsed.services[0]).toMatchObject({
      name: 'firehose',
      type: 'worker',
    });
    expect(parsed.services[1]).toMatchObject({
      name: 'starterpacks-api',
      healthCheckPath: '/health',
      environmentNames: ['DATABASE_URL', 'REDIS_URL'],
      serviceReferences: ['cache'],
      databaseReferences: ['primary'],
      instances: 2,
    });
  });

  it('attaches bounded command targets and metadata to explicit service roots', async () => {
    const root = await mkdtemp(resolve(tmpdir(), 'nx-render-'));
    await mkdir(resolve(root, 'apps/api'), { recursive: true });
    await mkdir(resolve(root, 'apps/firehose'), { recursive: true });
    await writeFile(resolve(root, 'apps/api/project.json'), '{"name":"api"}');
    await writeFile(
      resolve(root, 'apps/api/next.config.js'),
      'module.exports={}',
    );
    await writeFile(
      resolve(root, 'apps/firehose/project.json'),
      '{"name":"firehose"}',
    );
    const parsed = parseRenderBlueprint(blueprint);
    const projects = projectsFromRenderBlueprint(parsed, 'render.yaml', root);

    // Neither a Next app called "api" nor a Render worker has a clear type.
    expect(projects['apps/api']?.tags).toBeUndefined();
    expect(projects['apps/firehose']?.tags).toBeUndefined();
    await mkdir(resolve(root, 'apps/firehose/src'));
    await writeFile(
      resolve(root, 'apps/firehose/src/main.ts'),
      "import { NestFactory } from '@nestjs/core';\nNestFactory.create(App);",
    );
    expect(
      projectsFromRenderBlueprint(parsed, 'render.yaml', root)['apps/firehose']
        ?.tags,
    ).toEqual(['app:api']);
    expect(projects['apps/api']).toMatchObject({
      name: 'api',
      root: 'apps/api',
      targets: {
        'render-build': {
          cache: false,
          options: {
            command: 'yarn nx run api:build',
            cwd: '{workspaceRoot}/apps/api',
          },
        },
        'render-start': { continuous: true },
      },
    });
    const metadata = projects['apps/api']?.metadata?.[
      'megamono:render'
    ] as RenderProjectMetadata;
    expect(metadata).toMatchObject({
      schemaVersion: 1,
      blueprintPath: 'render.yaml',
      resources: [{ name: 'cache' }, { name: 'primary' }],
    });
    // Render writes nothing into the repository, so nothing is off limits.
    expect(projects['apps/api']?.metadata?.['megamono:notes']).toEqual({
      schemaVersion: 1,
      found: [{ what: 'Render service', from: '../../render.yaml' }],
      tools: [],
      generated: [],
      graph: [
        {
          path: '../../render.yaml',
          why: 'the build, start and pre-deploy commands of its services become targets',
        },
      ],
    });
    expect(projects['apps/api']?.targets?.['render-build']?.metadata).toEqual({
      description:
        'Run the build command of the Render service starterpacks-api.',
    });
    expect(
      projectsFromRenderBlueprint(parsed, 'render.yaml', root, {
        buildTargetName: false,
        startTargetName: false,
        preDeployTargetName: false,
      })['apps/api']?.metadata?.['megamono:notes'],
    ).toMatchObject({ graph: [] });
    expect(
      projects['apps/api']?.metadata?.['megamono:preflight'],
    ).toMatchObject({
      diagnostics: [
        expect.objectContaining({ code: 'render-next-isr-shared-cache' }),
      ],
    });
  });

  it('fails closed around unsafe roots, invalid health checks, and implicit root projects', () => {
    const parsed = parseRenderBlueprint(`
services:
  - { type: web, name: unsafe, rootDir: ../outside, healthCheckPath: health }
  - { type: worker, name: dashboard-owned }
`);
    expect(parsed.diagnostics.map(({ code }) => code)).toEqual([
      'render-root-unsafe',
    ]);
    projectsFromRenderBlueprint(parsed, 'render.yaml', '/tmp');
    expect(getRenderDiagnostics()).toContainEqual(
      expect.objectContaining({ code: 'render-service-project-ambiguous' }),
    );
  });

  it("keeps the YAML parser's warnings, which quote the blueprint, to itself", () => {
    const warn = vi.spyOn(process, 'emitWarning').mockReturnValue(undefined);
    try {
      parseRenderBlueprint('services: [{ name: !do-not-print api }]');
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  it.each([
    [
      'services:\n  - type: web\n   value: do-not-print\n bad: [',
      '@megamono/nx-render: Cannot parse render.yaml at line 3, column 1.\n',
    ],
    ['- a', '@megamono/nx-render: render.yaml must contain a YAML object.\n'],
    [
      undefined,
      /^@megamono\/nx-render: Cannot read render\.yaml: ENOENT[^\n]*\n$/,
    ],
    [
      'services: [{ name: api, value: *do-not-print }]',
      '@megamono/nx-render: Cannot parse render.yaml: it uses an alias that has no anchor before it.\n',
    ],
    [
      'services: [{ name: api, value: |do-not-print }]',
      '@megamono/nx-render: Cannot parse render.yaml at line 1, column 32.\n',
    ],
    [
      'services: [{ name: api, type: nope }]',
      "@megamono/nx-render: render.yaml: Render service api is left out, because Megamono doesn't support its type, nope. These are supported: web, pserv, worker, cron, keyvalue, redis.\n",
    ],
    [
      'services: [{ name: api }]',
      '@megamono/nx-render: render.yaml: Render service api is left out, because it has no type. These are supported: web, pserv, worker, cron, keyvalue, redis.\n',
    ],
    [
      'services: [{ type: web }]',
      "@megamono/nx-render: render.yaml: A Render service of type web has no name, so it's left out.\n",
    ],
    [
      'services: [{ plan: free }]',
      "@megamono/nx-render: render.yaml: A Render service has no name and no type, so it's left out.\n",
    ],
    [
      'services: [{ name: api, type: worker, rootDir: ../api }]',
      '@megamono/nx-render: render.yaml: Service api has unsafe rootDir ../api.\n',
    ],
    [
      'services: [{ name: api, type: worker, rootDir: gone }]',
      '@megamono/nx-render: render.yaml: Service api resolves to missing workspace root gone.\n',
    ],
  ])('says on stderr what it leaves out: %j', async (source, message) => {
    const root = await mkdtemp(resolve(tmpdir(), 'nx-render-left-out-'));
    if (source) await writeFile(resolve(root, 'render.yaml'), source);
    const written = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    try {
      const infer = createNodes[1] as unknown as (
        files: readonly string[],
        options: object,
        context: { workspaceRoot: string },
      ) => Promise<[string, { projects: object }][]>;
      const results = await infer(['render.yaml'], {}, { workspaceRoot: root });
      expect(results.map(([, { projects }]) => projects)).toEqual([{}]);
      expect(written.mock.calls).toEqual([
        [
          typeof message === 'string'
            ? message
            : expect.stringMatching(message),
        ],
      ]);
    } finally {
      written.mockRestore();
    }
  });

  it('writes nothing about a blueprint that it can use', async () => {
    const root = await mkdtemp(resolve(tmpdir(), 'nx-render-quiet-'));
    await mkdir(resolve(root, 'apps/api'), { recursive: true });
    // A health check is missing, which is no reason to leave the service out.
    await writeFile(
      resolve(root, 'render.yaml'),
      'services: [{ name: api, type: web, rootDir: apps/api }, { name: site, type: worker }]',
    );
    const written = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    try {
      const infer = createNodes[1] as unknown as (
        files: readonly string[],
        options: object,
        context: { workspaceRoot: string },
      ) => Promise<[string, { projects: object }][]>;
      const results = await infer(['render.yaml'], {}, { workspaceRoot: root });
      expect(Object.keys(results[0][1].projects)).toEqual(['apps/api']);
      expect(getRenderDiagnostics()).not.toEqual([]);
      expect(written).not.toHaveBeenCalled();
    } finally {
      written.mockRestore();
    }
  });

  it('adapts the Nx 18/19 single-file createNodes contract', async () => {
    const root = await mkdtemp(resolve(tmpdir(), 'nx-render-node-'));
    await mkdir(resolve(root, 'apps/api'), { recursive: true });
    await writeFile(resolve(root, 'render.yaml'), blueprint);
    await writeFile(
      resolve(root, 'package.json'),
      '{"devDependencies":{"nx":"20.0.0"}}',
    );
    const callback = createNodes[1] as unknown as (
      configFile: string,
      options: Record<string, never>,
      context: { workspaceRoot: string },
    ) => Promise<{ projects: Record<string, ProjectConfiguration> }>;

    const result = await callback('render.yaml', {}, { workspaceRoot: root });

    expect(
      result.projects['apps/api']?.targets?.['render-start'],
    ).not.toHaveProperty('continuous');
  });
});
