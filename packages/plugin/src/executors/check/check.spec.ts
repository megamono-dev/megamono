import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { logger, type ExecutorContext } from '@nx/devkit';
import { describe, it, expect, vi, afterAll, afterEach } from 'vitest';
import {
  DEFAULT_MEGAMONO_CONFIG,
  megamonoConfigSchema,
  readMegamonoConfig,
} from '../../lib/config';
import { analyzeWorkspaceStructure } from '../../lib/structural-check';
import type { Diagnostic } from '../../lib/diagnostics';
import type { DependencyFindingIdentity } from '../../lib/dependency-policy-contract';
import { inspectWorkspaceDependencies } from '../../lib/workspace-dependency-health';
import { workspaceRuntimeFindings } from '../../lib/workspace-runtime';
import check, { collectCheckFindings } from './check';

vi.mock('../../lib/config', async (original) => ({
  ...(await original<object>()),
  readMegamonoConfig: vi.fn(),
}));
vi.mock('../../lib/structural-check', () => ({
  analyzeWorkspaceStructure: vi.fn(),
}));
vi.mock('../../lib/managed-skills', () => ({
  validateInstalledSkills: () => [],
}));
vi.mock('../../lib/managed-artifacts', () => ({
  validateManagedArtifactRegistry: () => [],
}));
vi.mock('../../lib/package-sources', () => ({
  validatePackageSources: vi.fn(async () => []),
}));
vi.mock('../../lib/workspace-runtime', () => ({
  workspaceRuntimeFindings: vi.fn(() => []),
}));
vi.mock('../../lib/workspace-dependency-health', () => ({
  inspectWorkspaceDependencies: vi.fn(() => ({
    findings: [],
    inspection: undefined,
  })),
}));

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe('public checker warning budgets', () => {
  it.each([
    ['at ceiling', 2, 2, 'warning', 'platform-boundary', true],
    ['increase', 2, 3, 'warning', 'platform-boundary', false],
    ['unbaselined category', 2, 1, 'warning', 'module-boundaries', false],
    ['fixed debt', 2, 1, 'warning', 'platform-boundary', true],
    ['lowered baseline', 1, 1, 'warning', 'platform-boundary', true],
    ['zero baseline', 0, 1, 'warning', 'platform-boundary', false],
    ['error below budget', 10, 1, 'error', 'platform-boundary', false],
  ] as const)('%s', async (_, budget, count, severity, code, success) => {
    vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
    vi.spyOn(logger, 'error').mockImplementation(() => undefined);
    const config = megamonoConfigSchema.parse({
      ...DEFAULT_MEGAMONO_CONFIG,
      adoption: {
        modules: ['lint'],
        ratchets: [
          {
            rule: 'platform-boundary',
            initialCount: budget,
            targetSeverity: 'error',
          },
        ],
      },
    });
    const before = JSON.stringify(config);
    vi.mocked(readMegamonoConfig).mockResolvedValue(config);
    const findings = Array.from({ length: count }, (): Diagnostic => ({
      code,
      severity,
      message: 'fixture',
    }));
    vi.mocked(analyzeWorkspaceStructure).mockResolvedValue({
      diagnostics: findings,
      rawDiagnostics: findings,
      allowed: [],
    });
    expect(
      await check({}, {
        root: '/fixture',
        projectGraph: { nodes: {}, dependencies: {} },
      } as ExecutorContext),
    ).toEqual({ success });
    expect(JSON.stringify(config)).toBe(before);
  });

  it('rejects duplicate ratchet categories', () => {
    const ratchet = {
      rule: 'platform-boundary',
      initialCount: 1,
      targetSeverity: 'error',
    };
    expect(
      megamonoConfigSchema.safeParse({
        ...DEFAULT_MEGAMONO_CONFIG,
        adoption: { ratchets: [ratchet, ratchet] },
      }).success,
    ).toBe(false);
  });
});

describe('public checker identity reports', () => {
  const identity = (): DependencyFindingIdentity => ({
    rule: 'module-boundaries',
    constraint: 'module-boundaries:type-direction',
    source: 'consumer',
    target: 'provider',
    classification: {
      dependencyKind: 'static',
      source: { kind: 'lib', tags: ['scope:shared', 'type:util'] },
      target: { kind: 'lib', tags: ['scope:shared', 'type:feature'] },
    },
  });
  const finding = (): Diagnostic => ({
    severity: 'warning',
    code: 'module-boundaries',
    message: 'fixture',
    path: 'consumer',
    identity: identity(),
  });
  const policy = () =>
    megamonoConfigSchema.parse({
      ...DEFAULT_MEGAMONO_CONFIG,
      version: 2,
      adoption: {
        modules: ['lint'],
        warningBaseline: {
          identityVersion: 1,
          rules: ['module-boundaries'],
          entries: [
            {
              identity: identity(),
              reason: 'Reviewed debt',
              reviewReference: 'review-123',
              revision: 'b'.repeat(40),
            },
          ],
        },
      },
    });
  async function run(
    config: ReturnType<typeof policy>,
    analysis: Awaited<ReturnType<typeof analyzeWorkspaceStructure>>,
  ) {
    const info = vi.spyOn(logger, 'info').mockImplementation(() => undefined);
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
    const error = vi.spyOn(logger, 'error').mockImplementation(() => undefined);
    vi.mocked(readMegamonoConfig).mockResolvedValue(config);
    vi.mocked(analyzeWorkspaceStructure).mockResolvedValue(analysis);
    const before = JSON.stringify(config);
    const result = await check({ json: true }, {
      root: '/fixture',
      projectGraph: { nodes: {}, dependencies: {} },
    } as ExecutorContext);
    expect(JSON.stringify(config)).toBe(before);
    expect(warn).not.toHaveBeenCalled();
    expect(error).not.toHaveBeenCalled();
    expect(info).toHaveBeenCalledTimes(1);
    return { result, report: JSON.parse(String(info.mock.calls[0][0])) };
  }

  it('reports raw warning severity and reviewed baseline evidence without changing policy', async () => {
    const diagnostic = finding();
    const { result, report } = await run(policy(), {
      diagnostics: [diagnostic],
      rawDiagnostics: [diagnostic],
      allowed: [],
    });
    expect(result).toEqual({ success: true });
    expect(report.raw).toEqual([diagnostic]);
    expect(report.baselined).toEqual([
      {
        diagnostic,
        entry: expect.objectContaining({
          reviewReference: 'review-123',
          revision: 'b'.repeat(40),
        }),
      },
    ]);
    expect(report.new).toEqual([]);
    expect(report.resolved).toEqual([]);
    expect(report.errors).toEqual([]);
  });

  it('assesses identity-governed rules even without the lint adoption module', async () => {
    const config = policy();
    config.adoption.modules = [];
    const diagnostic = finding();
    const { result } = await run(config, {
      diagnostics: [diagnostic],
      rawDiagnostics: [diagnostic],
      allowed: [],
    });
    expect(result).toEqual({ success: true });
    expect(vi.mocked(analyzeWorkspaceStructure).mock.calls.at(-1)?.[4]).toEqual(
      new Set([
        'megamono-dev-only',
        'playstack-direction',
        'module-boundaries',
      ]),
    );
    expect(config.adoption.modules).toEqual([]);
  });

  it('fails same-count substitution and makes both new and resolved debt reviewable', async () => {
    const diagnostic = {
      ...finding(),
      identity: { ...identity(), target: 'replacement' },
    };
    const { result, report } = await run(policy(), {
      diagnostics: [diagnostic],
      rawDiagnostics: [diagnostic],
      allowed: [],
    });
    expect(result).toEqual({ success: false });
    expect(report.new[0].identity.target).toBe('replacement');
    expect(report.resolved[0].identity.target).toBe('provider');
    expect(report.errors.map((entry: Diagnostic) => entry.code)).toEqual([
      'adoption-baseline-new',
      'adoption-baseline-resolved',
    ]);
  });

  it('separates reviewed allowances from effective warnings and identity baseline consumption', async () => {
    const config = policy();
    if (!config.adoption.warningBaseline)
      throw new Error('Fixture requires identity mode.');
    config.adoption.warningBaseline = {
      ...config.adoption.warningBaseline,
      entries: [],
    };
    const diagnostic = finding();
    const allowance = {
      source: 'consumer',
      target: 'provider',
      constraint: identity().constraint,
      classification: identity().classification,
      rationale: 'Reviewed design',
      decision: 'decision-20261105-reviewed-edge',
    };
    const { result, report } = await run(config, {
      diagnostics: [],
      rawDiagnostics: [diagnostic],
      allowed: [{ diagnostic, allowance }],
    });
    expect(result).toEqual({ success: true });
    expect(report.raw).toEqual([diagnostic]);
    expect(report.allowed).toEqual([{ diagnostic, allowance }]);
    expect(report.baselined).toEqual([]);
    expect(report.new).toEqual([]);
  });

  it('retains errors and rejects unsupported identity warnings or zero-budget structural categories', async () => {
    const error: Diagnostic = { ...finding(), severity: 'error' };
    const unsupported: Diagnostic = {
      severity: 'warning',
      code: 'module-boundaries',
      message: 'Missing metadata',
    };
    const other: Diagnostic = {
      severity: 'warning',
      code: 'platform-boundary',
      message: 'Other warning',
    };
    const { result, report } = await run(policy(), {
      diagnostics: [error, unsupported, other],
      rawDiagnostics: [error, unsupported, other],
      allowed: [],
    });
    expect(result).toEqual({ success: false });
    expect(report.errors).toContainEqual(error);
    expect(report.errors).toContainEqual(
      expect.objectContaining({ code: 'adoption-baseline-unsupported' }),
    );
    expect(report.errors).toContainEqual(
      expect.objectContaining({ code: 'adoption-ratchet-exceeded' }),
    );
    expect(report.baselined).toEqual([]);
    expect(report.raw[0].severity).toBe('error');
  });

  it('requires reviewed baseline pruning when an exact allowance resolves the warning', async () => {
    const config = policy();
    const diagnostic = finding();
    const allowance = {
      source: 'consumer',
      target: 'provider',
      constraint: identity().constraint,
      classification: identity().classification,
      rationale: 'Reviewed design',
      decision: 'decision-20261105-reviewed-edge',
    };
    config.conventions.boundaryAllowances = [allowance];
    const { result, report } = await run(config, {
      diagnostics: [],
      rawDiagnostics: [diagnostic],
      allowed: [{ diagnostic, allowance }],
    });
    expect(result).toEqual({ success: false });
    expect(report.allowed).toEqual([{ diagnostic, allowance }]);
    expect(report.baselined).toEqual([]);
    expect(report.resolved).toEqual(config.adoption.warningBaseline?.entries);
    expect(report.errors).toEqual([
      expect.objectContaining({ code: 'adoption-baseline-resolved' }),
    ]);
  });

  it('emits structured failure JSON when configuration cannot be read', async () => {
    const info = vi.spyOn(logger, 'info').mockImplementation(() => undefined);
    const error = vi.spyOn(logger, 'error').mockImplementation(() => undefined);
    vi.mocked(readMegamonoConfig).mockRejectedValue(
      new Error('Invalid reviewed policy'),
    );
    expect(
      await check({ json: true }, { root: '/fixture' } as ExecutorContext),
    ).toEqual({ success: false });
    expect(JSON.parse(String(info.mock.calls[0][0]))).toMatchObject({
      success: false,
      raw: [],
      allowed: [],
      baselined: [],
      new: [],
      resolved: [],
      errors: [{ severity: 'error', message: 'Invalid reviewed policy' }],
    });
    expect(error).not.toHaveBeenCalled();
  });

  it.each([true, false])(
    'puts the report in the file that a caller names, and prints none (success: %s)',
    async (success) => {
      const directory = mkdtempSync(join(tmpdir(), 'megamono-check-'));
      const file = join(directory, 'report.json');
      const info = vi.spyOn(logger, 'info').mockImplementation(() => undefined);
      vi.stubEnv('MEGAMONO_CHECK_OUTPUT_FILE', file);
      if (success) {
        vi.mocked(readMegamonoConfig).mockResolvedValue(
          megamonoConfigSchema.parse({
            ...DEFAULT_MEGAMONO_CONFIG,
            adoption: { modules: ['lint'] },
          }),
        );
        vi.mocked(analyzeWorkspaceStructure).mockResolvedValue({
          diagnostics: [],
          rawDiagnostics: [],
          allowed: [],
        } as Awaited<ReturnType<typeof analyzeWorkspaceStructure>>);
      } else vi.mocked(readMegamonoConfig).mockRejectedValue(new Error('No'));
      try {
        expect(
          await check({ json: true }, {
            root: '/fixture',
            projectGraph: { nodes: {}, dependencies: {} },
          } as ExecutorContext),
        ).toEqual({ success });
        expect(JSON.parse(readFileSync(file, 'utf8'))).toMatchObject({
          schemaVersion: 1,
          success,
        });
        expect(info).not.toHaveBeenCalled();
      } finally {
        rmSync(directory, { recursive: true });
      }
    },
  );

  it('does not label accepted legacy count-budget warnings as new identities', async () => {
    const config = megamonoConfigSchema.parse({
      ...DEFAULT_MEGAMONO_CONFIG,
      adoption: {
        modules: ['lint'],
        ratchets: [
          {
            rule: 'module-boundaries',
            initialCount: 2,
            targetSeverity: 'error',
          },
        ],
      },
    });
    const diagnostic: Diagnostic = {
      severity: 'warning',
      code: 'module-boundaries',
      message: 'Count-based legacy debt',
    };
    const { result, report } = await run(config, {
      diagnostics: [diagnostic],
      rawDiagnostics: [diagnostic],
      allowed: [],
    });
    expect(result).toEqual({ success: true });
    expect(report.raw).toEqual([diagnostic]);
    expect(report.policy.ratchets).toEqual(config.adoption.ratchets);
    expect(report.new).toEqual([]);
    expect(report.baselined).toEqual([]);
  });
});

describe('Node policy', () => {
  const context = {
    root: '/fixture',
    projectGraph: { nodes: {}, dependencies: {} },
  } as unknown as ExecutorContext;
  const structure = () => {
    vi.mocked(readMegamonoConfig).mockResolvedValue(
      megamonoConfigSchema.parse(DEFAULT_MEGAMONO_CONFIG),
    );
    vi.mocked(analyzeWorkspaceStructure).mockResolvedValue({
      diagnostics: [],
      rawDiagnostics: [],
      allowed: [],
    });
  };

  it.each([
    [{}, '', false],
    [{ ci: true }, '', true],
    [{}, 'true', true],
    [{ profile: 'release' as const }, '', true],
    [{ profile: 'migration' as const }, 'true', false],
  ])('asks for errors with %j and CI=%s: %s', async (options, ci, expected) => {
    structure();
    vi.stubEnv('CI', ci);
    vi.mocked(workspaceRuntimeFindings).mockClear();
    await check({ skipDocs: true, ...options }, context);
    expect(workspaceRuntimeFindings).toHaveBeenCalledWith('/fixture', {
      ci: expected,
    });
  });

  it('fails on an error, passes with a warning and prints information', async () => {
    structure();
    vi.stubEnv('CI', '');
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
    const error = vi.spyOn(logger, 'error').mockImplementation(() => undefined);
    const info = vi.spyOn(logger, 'info').mockImplementation(() => undefined);
    const finding = {
      code: 'node-pin-insecure' as const,
      path: '.nvmrc',
      message: 'Change it.',
    };
    vi.mocked(workspaceRuntimeFindings).mockReturnValueOnce([
      { ...finding, severity: 'warning' },
      {
        code: 'node-newer-than-tested',
        severity: 'information',
        message: 'It should work.',
      },
    ]);
    expect(await check({ skipDocs: true }, context)).toEqual({ success: true });
    expect(warn).toHaveBeenCalledWith(
      'WARNING node-pin-insecure .nvmrc: Change it.',
    );
    expect(info).toHaveBeenCalledWith(
      'INFO node-newer-than-tested It should work.',
    );
    vi.mocked(workspaceRuntimeFindings).mockReturnValueOnce([
      { ...finding, severity: 'error' },
    ]);
    expect(await check({ skipDocs: true }, context)).toEqual({
      success: false,
    });
    expect(error).toHaveBeenCalledWith(
      'ERROR node-pin-insecure .nvmrc: Change it.',
    );
  });
});

describe('package-source exclusions', () => {
  it('passes excluded project roots to package-source validation and rejects unknown names', async () => {
    vi.stubEnv('CI', undefined);
    const { validatePackageSources } =
      await import('../../lib/package-sources.js');
    const spy = vi.mocked(validatePackageSources);
    spy.mockClear();
    vi.spyOn(logger, 'error').mockImplementation(() => undefined);
    vi.mocked(readMegamonoConfig).mockResolvedValue(
      megamonoConfigSchema.parse(DEFAULT_MEGAMONO_CONFIG),
    );
    vi.mocked(analyzeWorkspaceStructure).mockResolvedValue({
      diagnostics: [],
      rawDiagnostics: [],
      allowed: [],
    });
    const context = {
      root: '/fixture',
      projectGraph: {
        nodes: {
          api: { name: 'api', type: 'app', data: { root: 'apps/api' } },
          'api-e2e': {
            name: 'api-e2e',
            type: 'e2e',
            data: { root: 'apps/api-e2e' },
          },
        },
        dependencies: {},
      },
    } as unknown as ExecutorContext;
    expect(
      await check({ profile: 'ci', excludeProjects: 'api, api-e2e' }, context),
    ).toEqual({ success: true });
    expect(spy).toHaveBeenCalledWith('/fixture', expect.anything(), {
      profile: 'ci',
      excludedProjects: [
        { name: 'api', root: 'apps/api' },
        { name: 'api-e2e', root: 'apps/api-e2e' },
      ],
    });
    expect(
      await check({ profile: 'ci', excludeProjects: ['missing'] }, context),
    ).toEqual({ success: false });
    expect(logger.error).toHaveBeenCalledWith(
      expect.stringContaining('unknown projects: missing'),
    );
    expect(await check({ excludeProjects: ['api'] }, context)).toEqual({
      success: false,
    });
    expect(logger.error).toHaveBeenCalledWith(
      expect.stringContaining('select --profile (or --ci) as well'),
    );
  });

  it.each([undefined, 'false', 'true'])(
    'scopes project exclusions using the implicit profile only when CI=%s',
    async (ci) => {
      vi.stubEnv('CI', ci);
      const { validatePackageSources } =
        await import('../../lib/package-sources.js');
      const spy = vi.mocked(validatePackageSources);
      spy.mockClear();
      vi.spyOn(logger, 'error').mockImplementation(() => undefined);
      vi.mocked(readMegamonoConfig).mockResolvedValue(
        megamonoConfigSchema.parse(DEFAULT_MEGAMONO_CONFIG),
      );
      vi.mocked(analyzeWorkspaceStructure).mockResolvedValue({
        diagnostics: [],
        rawDiagnostics: [],
        allowed: [],
      });
      const context = {
        root: '/fixture',
        projectGraph: {
          nodes: {
            api: { name: 'api', type: 'app', data: { root: 'apps/api' } },
          },
          dependencies: {},
        },
      } as unknown as ExecutorContext;
      expect(await check({ excludeProjects: ['api'] }, context)).toEqual({
        success: ci === 'true',
      });
      if (ci === 'true') {
        expect(spy).toHaveBeenCalledExactlyOnceWith(
          '/fixture',
          expect.anything(),
          {
            profile: 'ci',
            excludedProjects: [{ name: 'api', root: 'apps/api' }],
          },
        );
      } else {
        expect(spy).not.toHaveBeenCalled();
        expect(logger.error).toHaveBeenCalledWith(
          expect.stringContaining('select --profile (or --ci) as well'),
        );
      }
    },
  );

  it('reports workspace dependency findings as non-failing warnings', async () => {
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
    vi.mocked(readMegamonoConfig).mockResolvedValue(
      megamonoConfigSchema.parse(DEFAULT_MEGAMONO_CONFIG),
    );
    vi.mocked(analyzeWorkspaceStructure).mockResolvedValue({
      diagnostics: [],
      rawDiagnostics: [],
      allowed: [],
    });
    vi.mocked(inspectWorkspaceDependencies).mockReturnValueOnce({
      findings: [
        {
          check: 'dependency-alignment',
          fingerprint: 'workspace-import:ui:@fixture/core',
          projects: [],
          state: 'undeclared-workspace-import',
          confidence: 'complete',
          summary:
            'ui imports workspace package @fixture/core without declaring it.',
          evidence: ['libs/ui/package.json', 'dependency kinds: static'],
          recommendation: 'Declare @fixture/core.',
        },
      ],
      inspection: undefined,
    });
    const context = {
      root: '/fixture',
      projectGraph: { nodes: {}, dependencies: {} },
    } as unknown as ExecutorContext;
    expect(await check({ skipDocs: true }, context)).toEqual({ success: true });
    expect(warn).toHaveBeenCalledWith(
      'WARNING workspace-dependencies libs/ui/package.json: ui imports workspace package @fixture/core without declaring it. Declare @fixture/core.',
    );
  });
});

describe('the tools that projects need', () => {
  const root = mkdtempSync(join(tmpdir(), 'megamono-check-tools-'));
  afterAll(() => rmSync(root, { recursive: true, force: true }));
  const missing = async (folder: string) => {
    vi.stubEnv('PATH', '');
    vi.mocked(readMegamonoConfig).mockResolvedValue(DEFAULT_MEGAMONO_CONFIG);
    vi.mocked(analyzeWorkspaceStructure).mockResolvedValue({
      diagnostics: [],
      rawDiagnostics: [],
      allowed: [],
    });
    const { diagnostics } = await collectCheckFindings(
      { skipDocs: true },
      {
        root: folder,
        projectGraph: {
          nodes: {
            edge: {
              name: 'edge',
              type: 'app',
              data: {
                root: 'apps/edge',
                metadata: {
                  'megamono:preflight': {
                    requiredTools: [
                      { executable: 'wrangler', reason: 'its tasks' },
                    ],
                  },
                } as object,
              },
            },
          },
          dependencies: {},
        },
      },
    );
    return diagnostics
      .filter(({ code }) => code === 'missing-toolchain')
      .map(({ message }) => message);
  };

  it('finds one the repository installed, without npm exec to put it on PATH', async () => {
    expect(await missing(root)).toEqual(['edge requires wrangler: its tasks']);
    const programs = join(root, 'node_modules/.bin');
    mkdirSync(programs, { recursive: true });
    writeFileSync(join(programs, 'wrangler'), '#!/bin/sh\n', { mode: 0o755 });
    expect(await missing(root)).toEqual([]);
    // Nx looks in the folders above the repository too.
    mkdirSync(join(root, 'nested'));
    expect(await missing(join(root, 'nested'))).toEqual([]);
  });
});
