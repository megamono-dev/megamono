import { posix } from 'node:path';
import {
  brokenTool,
  tomlString,
  versionIn,
  type DoctorCheck,
  type DoctorFix,
  type DoctorProject,
  type DoctorResult,
} from './doctor-types.js';

/** From https://docs.astral.sh/uv/getting-started/installation. */
const INSTALL_SCRIPT = 'curl -LsSf https://astral.sh/uv/install.sh | sh';
const INSTALL_BREW = 'brew install uv';

export const pythonCheck: DoctorCheck = {
  id: 'python',
  platform: 'python',
  manifests: ['pyproject.toml'],
  async run(context, projects) {
    const names = projects.map(({ name }) => name);
    const base = { category: 'toolchain' as const, neededBy: names };
    const uv = await context.run('uv', ['--version']);
    if (uv.status === 'missing') {
      const fix: DoctorFix = context.which('brew')
        ? { commands: [INSTALL_BREW], alternative: INSTALL_SCRIPT }
        : {
            commands: [INSTALL_SCRIPT],
            note: 'Then open a new terminal.',
          };
      return [{ ...base, id: 'uv', status: 'missing', message: 'uv', fix }];
    }
    const found =
      uv.status === 'ok'
        ? versionIn(uv.output, /^uv (\d+\.\d+\.\d+)/m)
        : undefined;
    if (!found) return [brokenTool('uv', uv, names)];

    const byRange = new Map<string, DoctorProject[]>();
    for (const project of projects) {
      const range = tomlString(
        context.read(posix.join(project.root, 'pyproject.toml')) ?? '',
        'project',
        'requires-python',
      )?.replace(/\s+/g, '');
      // Only what a Python version range can contain, because it's printed.
      if (range && /^[\d.,<>=!~*]{1,60}$/.test(range))
        byRange.set(range, [...(byRange.get(range) ?? []), project]);
    }
    const pythons = await Promise.all(
      [...byRange].map(async ([range, group]): Promise<DoctorResult> => {
        const result = {
          id: `python:${range}`,
          category: 'toolchain' as const,
          neededBy: group.map(({ name }) => name),
          needed: range,
        };
        const python = await context.run('uv', [
          'python',
          'find',
          '--no-python-downloads',
          '--no-project',
          range,
        ]);
        if (python.status === 'timeout')
          return {
            ...brokenTool('uv', python, result.neededBy),
            id: result.id,
          };
        if (python.status !== 'ok')
          return {
            ...result,
            status: 'missing',
            message: `Python ${range}`,
            fix: { commands: [`uv python install '${range}'`] },
          };
        return { ...result, status: 'ok', message: `Python ${range}` };
      }),
    );
    return [
      { ...base, id: 'uv', status: 'ok', message: `uv ${found}`, found },
      ...pythons,
    ];
  },
};
