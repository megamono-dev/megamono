import { logger, type ExecutorContext } from '@nx/devkit';
import { afterEach, describe, expect, it, vi } from 'vitest';
import runExecutor from './verify-runtime';
import { verifyRuntimeDependencies } from '../../lib/runtime-verification';

vi.mock('../../lib/runtime-verification', () => ({
  verifyRuntimeDependencies: vi.fn(),
  serializeRuntimeDependencyReport: (report: unknown) => JSON.stringify(report),
}));
afterEach(() => {
  vi.restoreAllMocks();
  vi.mocked(verifyRuntimeDependencies).mockReset();
});
const context = {
  root: '/virtual',
  projectName: 'api',
  projectGraph: {
    nodes: {
      api: {
        data: {
          root: 'apps/api',
          targets: { build: { options: { outputPath: 'dist/apps/api' } } },
        },
      },
      web: {
        data: {
          root: 'apps/web',
          targets: { build: { options: { outputPath: 'dist/apps/web' } } },
        },
      },
    },
  },
} as unknown as ExecutorContext;
describe('runtime evidence executor', () => {
  it.each([
    { findings: [] },
    { findings: [{ code: 'runtime-evidence-invalid' }] },
  ])(
    'passes evidence through and fails when verification reports findings: %j',
    async ({ findings }) => {
      vi.spyOn(logger, 'info').mockImplementation(() => undefined);
      vi.mocked(verifyRuntimeDependencies).mockResolvedValue({
        schemaVersion: 1,
        project: 'api',
        outputPath: 'dist/apps/api',
        manifests: [],
        externalPackages: [],
        findings: findings.map(() => ({
          code: 'runtime-evidence-invalid',
          package: null,
          severity: 'error',
          evidence: [],
          message: 'Invalid fixture evidence',
        })),
      });
      expect(
        await runExecutor(
          { webpackEvidence: '.megamono/evidence.json' },
          context,
        ),
      ).toEqual({ success: findings.length === 0 });
      expect(verifyRuntimeDependencies).toHaveBeenCalledWith({
        workspaceRoot: '/virtual',
        project: 'api',
        projectRoot: 'apps/api',
        outputPath: 'dist/apps/api',
        webpackEvidence: '.megamono/evidence.json',
      });
    },
  );
  it.each([
    [{ targetProject: 'web' }, 'web'],
    [{ project: 'web' }, 'web'],
    [{ targetProject: 'web', project: 'api' }, 'web'],
    [{}, 'api'],
  ])('checks the project that %j names', async (options, project) => {
    vi.spyOn(logger, 'info').mockImplementation(() => undefined);
    vi.mocked(verifyRuntimeDependencies).mockResolvedValue({
      schemaVersion: 1,
      project,
      outputPath: `dist/apps/${project}`,
      manifests: [],
      externalPackages: [],
      findings: [],
    });
    expect(await runExecutor(options, context)).toEqual({ success: true });
    expect(verifyRuntimeDependencies).toHaveBeenCalledWith(
      expect.objectContaining({
        project,
        projectRoot: `apps/${project}`,
        outputPath: `dist/apps/${project}`,
      }),
    );
  });
  it('gives the output option for both command families', async () => {
    const error = vi.spyOn(logger, 'error').mockImplementation(() => undefined);
    expect(await runExecutor({ buildTarget: 'missing' }, context)).toEqual({
      success: false,
    });
    expect(error).toHaveBeenCalledWith(
      expect.stringMatching(
        /--output-path .*megamono verify runtime.*--outputPath .*nx run/,
      ),
    );
    expect(verifyRuntimeDependencies).not.toHaveBeenCalled();
  });

  it('rejects an out-of-workspace evidence path before reading', async () => {
    vi.spyOn(logger, 'error').mockImplementation(() => undefined);
    expect(
      await runExecutor({ webpackEvidence: '../outside.json' }, context),
    ).toEqual({ success: false });
    expect(verifyRuntimeDependencies).not.toHaveBeenCalled();
  });
});
