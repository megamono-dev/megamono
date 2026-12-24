import { homedir } from 'node:os';
import { join } from 'node:path';
import type { MegamonoConfig } from './config';
import {
  brokenTool,
  type DoctorContext,
  type DoctorFinding,
  type DoctorFix,
} from './doctor-types.js';

type Services = MegamonoConfig['services'];

const DOCKER_FORMAT = '{{.Endpoints.docker.Host}}';

function startDocker(context: DoctorContext, host: string): DoctorFix {
  if (host.includes('/.orbstack/')) return { commands: ['open -a OrbStack'] };
  if (host.includes('/.colima/')) return { commands: ['colima start'] };
  return context.platform === 'darwin'
    ? { commands: ['open -a Docker'] }
    : { commands: ['sudo systemctl start docker'] };
}

async function docker(
  context: DoctorContext,
  needs: string,
): Promise<DoctorFinding> {
  const base = {
    id: 'docker',
    category: 'service' as const,
    status: 'missing' as const,
    neededBy: [],
  };
  // The endpoint is in Docker's own settings, so reading it contacts nothing.
  const endpoint = await context.run('docker', [
    'context',
    'inspect',
    '--format',
    DOCKER_FORMAT,
  ]);
  if (endpoint.status === 'missing')
    return {
      ...base,
      message: `Docker, for ${needs}`,
      fix:
        context.platform === 'darwin' && context.which('brew')
          ? {
              commands: ['brew install --cask docker-desktop'],
              alternative: 'https://docs.docker.com/get-started/get-docker/',
              note: 'Then open Docker once to start it.',
            }
          : {
              commands: [],
              note: 'Install it from https://docs.docker.com/engine/install/',
            },
    };
  const host =
    process.env.DOCKER_HOST ||
    (endpoint.status === 'ok' ? endpoint.output : '');
  if (/^(?:tcp|ssh|https?):/.test(host))
    return {
      id: 'docker',
      message: `Docker runs on another machine, and doctor doesn't use the network, so it was not checked. It's for ${needs}`,
      neededBy: [],
    };
  const server = await context.run('docker', [
    'version',
    '--format',
    '{{.Server.Version}}',
  ]);
  if (server.status === 'ok') {
    const found = /^(\d+\.\d+[\w.+-]*)\s*$/m.exec(server.output)?.[1];
    return {
      ...base,
      status: 'ok',
      message: `Docker${found ? ` ${found}` : ''} is running, for ${needs}`,
      ...(found ? { found } : {}),
    };
  }
  if (server.status === 'timeout') return brokenTool('docker', server, []);
  if (server.status === 'failed' && /permission denied/i.test(server.output))
    return {
      ...base,
      message: `Permission to use Docker, for ${needs}`,
      fix: {
        commands: ['sudo usermod -aG docker $USER'],
        note: 'Then log out and in again.',
      },
    };
  return {
    ...base,
    message: `Docker is installed but isn't running, for ${needs}`,
    fix: startDocker(context, host),
  };
}

const SPRINGBAR = 'Applications/Springbar.app/Contents/Resources/bin/springbar';

async function springbar(
  context: DoctorContext,
  needs: string,
): Promise<DoctorFinding> {
  const base = {
    id: 'springbar',
    category: 'service' as const,
    status: 'missing' as const,
    neededBy: [],
  };
  if (context.platform !== 'darwin')
    return {
      id: 'springbar',
      message:
        'megamono.json runs services with Springbar, which only runs on macOS, so it was not checked here',
      neededBy: [],
    };
  const suffix = needs ? `, for ${needs}` : '';
  // The command is inside the app, and isn't always on PATH.
  const command = [
    'springbar',
    join(homedir(), SPRINGBAR),
    `/${SPRINGBAR}`,
  ].find((candidate) => context.which(candidate));
  if (!command)
    return {
      ...base,
      message: `Springbar${suffix}`,
      fix: {
        commands: [],
        note: 'Install it, then open it once. To run services with Docker instead, set services.runner to none in megamono.json.',
      },
    };
  const status = await context.run(command, ['status', '--json']);
  if (status.status === 'timeout') return brokenTool('springbar', status, []);
  if (status.status === 'ok' && /"status"\s*:\s*"ready"/.test(status.output))
    return { ...base, status: 'ok', message: `Springbar is running${suffix}` };
  return {
    ...base,
    message: `Springbar is installed but isn't running${suffix}`,
    fix: { commands: ['open -a Springbar'] },
  };
}

/** Whether what runs the repository's services is running. Nothing is started. */
export async function serviceFindings(
  context: DoctorContext,
  { runner, requirements }: Services,
): Promise<readonly DoctorFinding[]> {
  const needs = Object.keys(requirements).sort().join(', ');
  if (runner === 'springbar') return [await springbar(context, needs)];
  return needs ? [await docker(context, needs)] : [];
}
