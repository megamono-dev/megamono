import { readlinkSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, posix } from 'node:path';
import type { MegamonoConfig } from './config';
import {
  brokenTool,
  shellText,
  type DoctorContext,
  type DoctorFinding,
  type DoctorFix,
} from './doctor-types.js';

type Services = MegamonoConfig['services'];

const DOCKER_FORMAT = '{{.Endpoints.docker.Host}}';

/** Where Docker says how to install it. It documents no single command. */
const INSTALL_DOCKER: Partial<Record<NodeJS.Platform, string>> = {
  darwin: 'https://docs.docker.com/desktop/setup/install/mac-install/',
  win32: 'https://docs.docker.com/desktop/setup/install/windows-install/',
};

/**
 * The command for the app behind Docker's address, from that app's own pages:
 * - https://docs.docker.com/desktop/features/desktop-cli/
 * - https://docs.docker.com/desktop/setup/install/linux/ubuntu/
 * - https://docs.docker.com/engine/daemon/start/ and /engine/security/rootless/
 * - https://docs.orbstack.dev/headless
 * - https://colima.run/docs/commands/
 * - https://docs.rancherdesktop.io/references/rdctl-command-reference/
 */
export function startDocker(
  platform: NodeJS.Platform,
  host: string,
  readLink: (path: string) => string = (path) => readlinkSync(path, 'utf8'),
): DoctorFix {
  let socket = host.replace(/^unix:\/\//, '');
  try {
    // These apps can put a link to their own socket at the usual address.
    if (socket.startsWith('/'))
      socket = posix.resolve(posix.dirname(socket), readLink(socket));
  } catch {
    // It isn't a link, or it's gone while the app is closed.
  }
  if (socket.includes('/.orbstack/')) return { commands: ['orb start'] };
  if (socket.includes('/.rd/')) return { commands: ['rdctl start'] };
  // Before 0.4, Colima's only socket was in its own folder.
  const colima = /\/\.?colima\/(?:([^/]+)\/)?docker\.sock$/.exec(socket);
  if (colima) {
    const [, profile = 'default'] = colima;
    return {
      commands: [
        profile === 'default'
          ? 'colima start'
          : `colima start ${shellText(profile, platform)}`,
      ],
    };
  }
  const usual = ['', '/var/run/docker.sock', '/run/docker.sock'].includes(
    socket,
  );
  if (platform === 'linux') {
    if (socket.includes('/.docker/desktop/'))
      return { commands: ['systemctl --user start docker-desktop'] };
    if (/^\/run\/user\/\d+\/docker\.sock$/.test(socket))
      return { commands: ['systemctl --user start docker'] };
    if (usual) return { commands: ['sudo systemctl start docker'] };
  } else if (
    (platform === 'darwin' && (usual || socket.includes('/.docker/'))) ||
    (platform === 'win32' &&
      (usual || /\/docker(?:_engine|Desktop)/.test(host)))
  )
    return {
      commands: ['docker desktop start'],
      note: 'If Docker has no such command, open Docker Desktop yourself. If another app runs Docker here, start that one.',
    };
  return {
    commands: [],
    note: 'Start the app that runs Docker here. For Docker itself, see https://docs.docker.com/engine/daemon/start/',
  };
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
      fix: {
        commands: [],
        note: `Install it from ${INSTALL_DOCKER[context.platform] ?? 'https://docs.docker.com/engine/install/'}`,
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
  if (
    context.platform === 'linux' &&
    server.status === 'failed' &&
    /permission denied/i.test(server.output)
  )
    return {
      ...base,
      message: `Permission to use Docker, for ${needs}`,
      // From https://docs.docker.com/engine/install/linux-postinstall/.
      fix: {
        commands: ['sudo usermod -aG docker $USER'],
        note: 'Then log out and in again.',
      },
    };
  return {
    ...base,
    message: `Docker is installed but isn't running, for ${needs}`,
    fix: startDocker(context.platform, host),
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
