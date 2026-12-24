import { connect } from 'node:net';
import type { DoctorFinding } from './doctor-types.js';

export type PortState = 'free' | 'in-use' | 'unknown';

/** Knock on this machine's own address, the only connection doctor makes. */
function knock(port: number, host: string): Promise<PortState> {
  return new Promise((done) => {
    const socket = connect({ port, host });
    const finish = (state: PortState) => {
      socket.destroy();
      done(state);
    };
    socket.setTimeout(1_000, () => finish('unknown'));
    socket.once('connect', () => finish('in-use'));
    socket.once('error', ({ code }: NodeJS.ErrnoException) =>
      finish(
        // The last two mean this machine doesn't have that kind of address.
        ['ECONNREFUSED', 'EADDRNOTAVAIL', 'EAFNOSUPPORT'].includes(code ?? '')
          ? 'free'
          : 'unknown',
      ),
    );
  });
}

/** An app can listen on either loopback address, so try both. */
export async function portState(port: number): Promise<PortState> {
  const states = await Promise.all([
    knock(port, '127.0.0.1'),
    knock(port, '::1'),
  ]);
  if (states.includes('in-use')) return 'in-use';
  return states[0] === 'free' ? 'free' : 'unknown';
}

/**
 * From https://man7.org/linux/man-pages/man8/ss.8.html, macOS's own `man lsof`
 * and https://learn.microsoft.com/powershell/module/nettcpip/get-nettcpconnection.
 */
function whatHasPort(port: number, platform: NodeJS.Platform): string {
  if (platform === 'linux') return `ss -ltnp 'sport = :${port}'`;
  if (platform === 'win32')
    return `powershell -c "Get-NetTCPConnection -State Listen -LocalPort ${port}"`;
  return `lsof -nP -iTCP:${port} -sTCP:LISTEN`;
}

export async function portFindings(
  ports: ReadonlyMap<number, readonly string[]>,
  platform: NodeJS.Platform,
): Promise<readonly DoctorFinding[]> {
  return Promise.all(
    [...ports].map(async ([port, neededBy]): Promise<DoctorFinding> => {
      const state = await portState(port);
      const id = `port:${port}`;
      const apps = neededBy.join(' and ');
      if (state === 'unknown')
        return {
          id,
          message: `Port ${port} for ${apps} couldn't be checked here`,
          neededBy: [],
        };
      const base = { id, category: 'port' as const, neededBy };
      return state === 'free'
        ? { ...base, status: 'ok', message: `Port ${port} is free for ${apps}` }
        : {
            ...base,
            status: 'warning',
            message: `Port ${port} for ${apps} is in use`,
            fix: {
              commands: [whatHasPort(port, platform)],
              note: "This shows what has it. If it's the app itself, there's nothing to do.",
            },
          };
    }),
  );
}
