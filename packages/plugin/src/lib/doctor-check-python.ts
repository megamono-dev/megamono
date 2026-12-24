import { posix } from 'node:path';
import {
  brokenTool,
  shellText,
  tomlString,
  versionIn,
  type DoctorCheck,
  type DoctorContext,
  type DoctorFix,
  type DoctorProject,
  type DoctorResult,
} from './doctor-types.js';

/** Everything here is from https://docs.astral.sh/uv/getting-started/installation/. */
function installUv({ platform, which }: DoctorContext): DoctorFix {
  if (platform === 'win32')
    return {
      commands: [
        'powershell -ExecutionPolicy ByPass -c "irm https://astral.sh/uv/install.ps1 | iex"',
      ],
      alternative: 'winget install --id=astral-sh.uv -e',
      note: 'Then open a new terminal.',
    };
  if (platform !== 'darwin' && platform !== 'linux')
    return {
      commands: [],
      note: 'Install it from https://docs.astral.sh/uv/getting-started/installation/',
    };
  const script = 'curl -LsSf https://astral.sh/uv/install.sh | sh';
  return which('brew')
    ? { commands: ['brew install uv'], alternative: script }
    : { commands: [script], note: 'Then open a new terminal.' };
}

export const pythonCheck: DoctorCheck = {
  id: 'python',
  platform: 'python',
  manifests: ['pyproject.toml'],
  async run(context, projects) {
    const names = projects.map(({ name }) => name);
    const base = { category: 'toolchain' as const, neededBy: names };
    const uv = await context.run('uv', ['--version']);
    if (uv.status === 'missing')
      return [
        {
          ...base,
          id: 'uv',
          status: 'missing',
          message: 'uv',
          fix: installUv(context),
        },
      ];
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
          // Without this, uv runs the Python in a .venv it finds here.
          '--system',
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
            fix: {
              commands: [
                `uv python install ${shellText(range, context.platform)}`,
              ],
            },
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
