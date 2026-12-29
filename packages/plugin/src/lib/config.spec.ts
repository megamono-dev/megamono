import Ajv2020 from 'ajv/dist/2020';
import { readFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  DEFAULT_CACHE_SIZE,
  DEFAULT_MEGAMONO_CONFIG,
  getTopicVocabulary,
  megamonoConfigSchema,
  readMegamonoConfig,
} from './config';

const publishedSchema = () =>
  new Ajv2020({ strict: false, validateFormats: false }).compile(
    JSON.parse(
      readFileSync(
        join(__dirname, '../../schemas/megamono.schema.json'),
        'utf8',
      ),
    ),
  );

describe('Megamono configuration', () => {
  it.each([
    ['{\n  "url": do-not-print\n}', ' at line 2, column 10.'],
    ['{ "url": "do-not-print" x', ' at line 1, column 25.'],
    ['{\n  // do-not-print\n  "a": 1\n}', ' at line 2, column 3.'],
    ['{ "a": "do-not-print", }', ' at line 1, column 24.'],
    ['', ' at line 1, column 1.'],
    [
      '\uFEFF{ "a": "do-not-print" }',
      ": it starts with a byte order mark, which JSON can't have. Save the file as UTF-8 without one.",
    ],
  ])(
    'says where JSON goes wrong, without quoting it: %j',
    async (source, at) => {
      const root = await mkdtemp(join(tmpdir(), 'megamono-config-json-'));
      try {
        await writeFile(join(root, 'megamono.json'), source);
        const error: unknown = await readMegamonoConfig(root).catch(
          (reason: unknown) => reason,
        );
        expect(error).toEqual(
          new Error(`Invalid JSON in ${join(root, 'megamono.json')}${at}`),
        );
        expect((error as Error).cause).toBeUndefined();
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    },
  );

  it('parses the default configuration and exposes built-in topics', () => {
    const config = megamonoConfigSchema.parse(DEFAULT_MEGAMONO_CONFIG);
    expect(config.version).toBe(1);
    expect(config.adoption).toEqual({
      modules: [],
      reductions: [],
      inference: {},
      ratchets: [],
    });
    expect(config.services.requirements).toEqual({});
    expect(config.packageSources).toEqual({
      registries: {},
      profiles: {
        development: { localReferences: 'allow', approved: [] },
        migration: { localReferences: 'warn', approved: [] },
        ci: { localReferences: 'reject', approved: [] },
        release: { localReferences: 'reject', approved: [] },
      },
      forbidLocalInCi: true,
    });
    expect(config.databases).toEqual({});
    expect(config.conventions.packageManager).toBe('npm');
    expect(config.scaffolding.web.styling).toBe('auto');
    expect(getTopicVocabulary(config)).toContain('architecture');
  });

  it('keeps styling as a non-enforced scaffold preference', () => {
    const config = megamonoConfigSchema.parse({
      ...DEFAULT_MEGAMONO_CONFIG,
      scaffolding: { web: { styling: 'stylex' } },
    });
    expect(config.scaffolding.web.styling).toBe('stylex');
    expect(config.conventions.apps.web.ui).toBeUndefined();
  });

  it('accepts npm as an explicit compatibility option', () => {
    expect(
      megamonoConfigSchema.parse({
        ...DEFAULT_MEGAMONO_CONFIG,
        conventions: {
          ...DEFAULT_MEGAMONO_CONFIG.conventions,
          packageManager: 'npm',
        },
      }).conventions.packageManager,
    ).toBe('npm');
  });

  it('accepts mobile as a first-class workspace platform', () => {
    expect(
      megamonoConfigSchema.parse({
        ...DEFAULT_MEGAMONO_CONFIG,
        platforms: ['mobile'],
      }).platforms,
    ).toEqual(['mobile']);
  });

  it('records modular adoption, reductions, inference, and lint ratchets', () => {
    const config = megamonoConfigSchema.parse({
      ...DEFAULT_MEGAMONO_CONFIG,
      adoption: {
        modules: ['docs', 'health', 'inference'],
        reductions: [
          {
            module: 'health',
            capability: 'stale-plans',
            reason: 'Documentation migration remains pending.',
          },
        ],
        inference: {
          apple: {
            plugin: '@megamono/nx-apple',
            manifests: ['apps/apple/Package.swift'],
          },
          cloudflare: {
            plugin: '@megamono/nx-cloudflare',
            manifests: ['apps/worker/wrangler.jsonc'],
          },
          render: {
            plugin: '@megamono/nx-render',
            manifests: ['render.yaml'],
          },
        },
        ratchets: [
          {
            rule: 'module-boundaries',
            initialCount: 12,
            targetSeverity: 'error',
          },
        ],
      },
    });

    expect(config.adoption.modules).toEqual(['docs', 'health', 'inference']);
    expect(config.adoption.inference.apple?.manifests).toEqual([
      'apps/apple/Package.swift',
    ]);
    expect(config.adoption.inference.cloudflare?.manifests).toEqual([
      'apps/worker/wrangler.jsonc',
    ]);
    expect(config.adoption.inference.render?.manifests).toEqual([
      'render.yaml',
    ]);
  });

  it('rejects duplicate modules and unsafe inferred manifest paths', () => {
    expect(
      megamonoConfigSchema.safeParse({
        ...DEFAULT_MEGAMONO_CONFIG,
        adoption: {
          modules: ['docs', 'docs'],
          reductions: [],
          inference: {},
          ratchets: [],
        },
      }).success,
    ).toBe(false);
    expect(
      megamonoConfigSchema.safeParse({
        ...DEFAULT_MEGAMONO_CONFIG,
        adoption: {
          modules: ['inference'],
          reductions: [],
          inference: {
            cargo: {
              plugin: '@megamono/nx-cargo',
              manifests: ['../Cargo.toml'],
            },
          },
          ratchets: [],
        },
      }).success,
    ).toBe(false);
  });

  it('accepts pinned service requirements and rejects unknown service keys', () => {
    expect(
      megamonoConfigSchema.parse({
        ...DEFAULT_MEGAMONO_CONFIG,
        services: { runner: 'none', requirements: { postgres: '17' } },
      }).services.requirements,
    ).toEqual({ postgres: '17' });
    expect(
      megamonoConfigSchema.safeParse({
        ...DEFAULT_MEGAMONO_CONFIG,
        services: { runner: 'none', requirements: { mysql: '9' } },
      }).success,
    ).toBe(false);
  });

  it('accepts how worktrees share work, and writes no default', () => {
    const parse = (worktrees: unknown) =>
      megamonoConfigSchema.safeParse({ ...DEFAULT_MEGAMONO_CONFIG, worktrees });
    const validate = publishedSchema();
    expect(DEFAULT_MEGAMONO_CONFIG).not.toHaveProperty('worktrees');
    for (const [worktrees, valid] of [
      [{}, true],
      [{ rust: 'sccache' }, true],
      [{ rust: 'per-worktree' }, true],
      [{ rust: 'cachepot' }, false],
      [{ swift: 'sccache' }, false],
      [{ directory: '../{repo}.worktrees' }, true],
      [{ directory: '.worktrees' }, true],
      [{ directory: '' }, false],
      [{ directory: '../{branch}' }, false],
      [{ copy: ['.env.local', 'apps/api/.env.local'] }, true],
      [{ copy: ['../secrets'] }, false],
      [{ copy: ['/etc/passwd'] }, false],
      [{ copy: ['apps\\api'] }, false],
      [{ copy: [''] }, false],
      [{ packages: 'global-store' }, true],
      [{ packages: 'global' }, false],
    ] as const) {
      const result = parse(worktrees);
      expect(result.success, JSON.stringify(worktrees)).toBe(valid);
      expect(
        validate({ ...DEFAULT_MEGAMONO_CONFIG, worktrees }),
        JSON.stringify(worktrees),
      ).toBe(valid);
      if (result.success) expect(result.data.worktrees).toEqual(worktrees);
    }
  });

  it('accepts a size for the task cache that Nx accepts, and writes no default', () => {
    const validate = publishedSchema();
    expect(DEFAULT_MEGAMONO_CONFIG).not.toHaveProperty('cache');
    for (const [cache, valid] of [
      [{}, true],
      [{ maxSize: DEFAULT_CACHE_SIZE }, true],
      [{ maxSize: '1.5 GB' }, true],
      [{ maxSize: '500MB' }, true],
      [{ maxSize: '20gb' }, false],
      [{ maxSize: '0' }, false],
      [{ maxSize: '2TB' }, false],
      [{ maxSize: 20 }, false],
      [{ size: '20GB' }, false],
    ] as const) {
      const value = { ...DEFAULT_MEGAMONO_CONFIG, cache };
      expect(
        megamonoConfigSchema.safeParse(value).success,
        JSON.stringify(cache),
      ).toBe(valid);
      expect(validate(value), JSON.stringify(cache)).toBe(valid);
    }
  });

  it('takes three values for agents.projectNotes, and names them for any other', async () => {
    const validate = publishedSchema();
    expect(DEFAULT_MEGAMONO_CONFIG).not.toHaveProperty('agents');
    for (const [agents, valid] of [
      [{}, true],
      [{ projectNotes: 'platform' }, true],
      [{ projectNotes: 'all' }, true],
      [{ projectNotes: 'none' }, true],
      [{ projectNotes: 'some' }, false],
      [{ projectNotes: false }, false],
      [{ notes: 'all' }, false],
    ] as const) {
      const value = { ...DEFAULT_MEGAMONO_CONFIG, agents };
      const result = megamonoConfigSchema.safeParse(value);
      expect(result.success, JSON.stringify(agents)).toBe(valid);
      expect(validate(value), JSON.stringify(agents)).toBe(valid);
      if (result.success) expect(result.data.agents).toEqual(agents);
    }
    const root = await mkdtemp(join(tmpdir(), 'megamono-config-notes-'));
    try {
      await writeFile(
        join(root, 'megamono.json'),
        JSON.stringify({
          ...DEFAULT_MEGAMONO_CONFIG,
          agents: { projectNotes: 'some' },
        }),
      );
      await expect(readMegamonoConfig(root)).rejects.toThrow(
        'agents.projectNotes: Use "platform", "all" or "none".',
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('accepts named database adapters and normalizes legacy Prisma projects', () => {
    expect(
      megamonoConfigSchema.parse({
        ...DEFAULT_MEGAMONO_CONFIG,
        databases: {
          primary: { adapter: 'prisma', project: 'database-primary' },
          events: { adapter: 'drizzle', project: 'database-events' },
        },
      }).databases,
    ).toEqual({
      primary: { adapter: 'prisma', project: 'database-primary' },
      events: { adapter: 'drizzle', project: 'database-events' },
    });

    const legacyDefault = Object.fromEntries(
      Object.entries(DEFAULT_MEGAMONO_CONFIG).filter(
        ([key]) => key !== 'databases',
      ),
    );
    expect(
      megamonoConfigSchema.parse({
        ...legacyDefault,
        prisma: {
          composition: 'native-multi-file',
          projects: ['prisma-main', 'prisma-analytics'],
        },
      }).databases,
    ).toEqual({
      'prisma-main': { adapter: 'prisma', project: 'prisma-main' },
      'prisma-analytics': {
        adapter: 'prisma',
        project: 'prisma-analytics',
      },
    });
  });

  it('rejects ambiguous and invalid database configuration', () => {
    expect(
      megamonoConfigSchema.safeParse({
        ...DEFAULT_MEGAMONO_CONFIG,
        databases: {
          primary: { adapter: 'prisma', project: 'database-primary' },
        },
        prisma: {
          composition: 'native-multi-file',
          projects: ['prisma-main'],
        },
      }).success,
    ).toBe(false);
    expect(
      megamonoConfigSchema.safeParse({
        ...DEFAULT_MEGAMONO_CONFIG,
        databases: {
          primary: { adapter: 'typeorm', project: 'database-primary' },
        },
      }).success,
    ).toBe(false);
  });

  it('rejects built-in topic duplicates and disabled rules without decisions', () => {
    const result = megamonoConfigSchema.safeParse({
      ...DEFAULT_MEGAMONO_CONFIG,
      topics: { extend: ['architecture'] },
      conventions: {
        ...DEFAULT_MEGAMONO_CONFIG.conventions,
        rules: { 'module-boundaries': { severity: 'off' } },
      },
    });
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.issues.map((issue) => issue.message)).toEqual(
        expect.arrayContaining([
          expect.stringContaining('duplicates the built-in vocabulary'),
          expect.stringContaining('must reference an accepted decision'),
        ]),
      );
    }
  });

  it('allows warning-only rules to be disabled without a decision', () => {
    expect(
      megamonoConfigSchema.parse({
        ...DEFAULT_MEGAMONO_CONFIG,
        conventions: {
          ...DEFAULT_MEGAMONO_CONFIG.conventions,
          rules: { 'no-bare-jsx-strings': { severity: 'off' } },
        },
      }).conventions.rules,
    ).toEqual({ 'no-bare-jsx-strings': { severity: 'off' } });
  });

  it('loads a workspace-relative configuration', async () => {
    const root = await mkdtemp(join(tmpdir(), 'megamono-config-'));
    try {
      await mkdir(join(root, 'config'));
      await writeFile(
        join(root, 'config', 'megamono.json'),
        JSON.stringify(DEFAULT_MEGAMONO_CONFIG),
      );
      const config = await readMegamonoConfig(root, 'config/megamono.json');
      expect(config.conventions.packageManager).toBe('npm');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('rejects unknown versions with an actionable migration instruction', async () => {
    const root = await mkdtemp(join(tmpdir(), 'megamono-config-version-'));
    try {
      await writeFile(
        join(root, 'megamono.json'),
        JSON.stringify({ ...DEFAULT_MEGAMONO_CONFIG, version: 3 }),
      );
      await expect(readMegamonoConfig(root)).rejects.toThrow(
        /Unsupported Megamono configuration version 3.*supports versions 1 and 2.*documented configuration migration/s,
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('rejects documentation roots that escape the workspace', () => {
    expect(
      megamonoConfigSchema.safeParse({
        ...DEFAULT_MEGAMONO_CONFIG,
        docs: { ...DEFAULT_MEGAMONO_CONFIG.docs, root: '../docs' },
      }).success,
    ).toBe(false);
  });

  it('rejects wildcard health suppression fingerprints', () => {
    expect(
      megamonoConfigSchema.safeParse({
        ...DEFAULT_MEGAMONO_CONFIG,
        health: {
          ...DEFAULT_MEGAMONO_CONFIG.health,
          suppressions: [
            {
              check: 'dependency-alignment',
              fingerprint: 'react:*',
              decision: 'decision-20260823-react-split',
            },
          ],
        },
      }).success,
    ).toBe(false);
  });
});
