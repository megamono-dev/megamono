import { readdirSync } from 'node:fs';
import { join, posix } from 'node:path';
import {
  brokenTool,
  highestNeed,
  shellPath,
  versionIn,
  type DoctorCheck,
  type DoctorContext,
  type DoctorFix,
  type DoctorProject,
  type DoctorResult,
} from './doctor-types.js';

const GO_VERSION = /\bgo(\d+\.\d+(?:\.\d+)?)/;

function goDirective(
  context: DoctorContext,
  { root }: DoctorProject,
): string | undefined {
  return /^go\s+(\d+\.\d+(?:\.\d+)?)/m.exec(
    context.read(posix.join(root, 'go.mod')) ?? '',
  )?.[1];
}

/** Go documents an installer for each system, and no command that works on all. */
function installGo(context: DoctorContext): DoctorFix {
  // Homebrew updates its own copy: https://docs.brew.sh/Manpage.
  return /\/Cellar\//.test(context.which('go') ?? '')
    ? {
        commands: ['brew upgrade go'],
        alternative: 'https://go.dev/doc/install',
      }
    : { commands: [], note: 'Install it from https://go.dev/doc/install' };
}

/**
 * Go 1.21 and later fetch a newer toolchain themselves, unless that's off.
 * These are the ones it already has, or null when it won't fetch any. Asking Go
 * for its version inside the module would make it start on the download.
 */
async function ownToolchains(
  context: DoctorContext,
  version: string,
): Promise<readonly string[] | null> {
  if (context.compareVersions(version, '1.21') < 0) return null;
  // From a folder with no go.mod, so that it answers for itself.
  const settings = await context.run('go', [
    '-C',
    '/',
    'env',
    'GOTOOLCHAIN',
    'GOMODCACHE',
  ]);
  if (settings.status !== 'ok') return null;
  const [mode, cache] = settings.output.split(/\r?\n/).slice(-2);
  if (!/(?:^|\+)auto$/.test(mode ?? '')) return null;
  try {
    return readdirSync(join(cache, 'golang.org'));
  } catch {
    return [];
  }
}

export const goCheck: DoctorCheck = {
  id: 'go',
  platform: 'go',
  manifests: ['go.mod'],
  async run(context, projects) {
    const names = projects.map(({ name }) => name);
    const base = { category: 'toolchain' as const, neededBy: names };
    const local = await context.run('go', ['version'], {
      env: { GOTOOLCHAIN: 'local' },
    });
    if (local.status === 'missing')
      return [
        {
          ...base,
          id: 'go',
          status: 'missing',
          message: 'go',
          fix: installGo(context),
        },
      ];
    const found =
      local.status === 'ok' ? versionIn(local.output, GO_VERSION) : undefined;
    if (!found) return [brokenTool('go', local, names)];

    const newer = projects.flatMap((project) => {
      const version = goDirective(context, project);
      return version && context.compareVersions(found, version) < 0
        ? [{ version, project }]
        : [];
    });
    const own = newer.length > 0 ? await ownToolchains(context, found) : null;
    const absent = own
      ? newer.filter(
          ({ version }) => !own.some((name) => name.includes(`-go${version}.`)),
        )
      : [];
    // Without that, only a newer Go helps.
    const stuck = own ? [] : newer;
    const highest = highestNeed(stuck, context.compareVersions);
    const result: DoctorResult = highest
      ? {
          ...base,
          id: 'go',
          status: 'wrong-version',
          message: `Go ${found} < ${highest.version}`,
          found,
          needed: highest.version,
          neededBy: stuck.map(({ project }) => project.name),
          fix: installGo(context),
        }
      : { ...base, id: 'go', status: 'ok', message: `Go ${found}`, found };
    return [
      result,
      ...absent.map(({ version, project }): DoctorResult => {
        const folder = shellPath(project.root, context.platform);
        return {
          id: `go:${project.name}`,
          category: 'toolchain',
          status: 'warning',
          message: `Go ${version} isn't downloaded yet. The first go command in ${project.root} downloads it`,
          found,
          needed: version,
          neededBy: [project.name],
          fix: folder
            ? { commands: [`go -C ${folder} version`] }
            : { commands: [], note: 'Run go version in that folder.' },
        };
      }),
    ];
  },
};
