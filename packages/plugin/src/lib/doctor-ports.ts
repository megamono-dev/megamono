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
              commands: [
                platform === 'linux'
                  ? `ss -ltnp 'sport = :${port}'`
                  : `lsof -nP -iTCP:${port} -sTCP:LISTEN`,
              ],
              note: "This shows what has it. If it's the app itself, there's nothing to do.",
            },
          };
    }),
  );
}
