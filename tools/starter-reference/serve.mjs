import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';

const router = process.argv[2];
if (!['pages', 'app'].includes(router))
  throw new Error('Expected pages or app.');
const workspace = resolve(import.meta.dirname, '../..');
const launcher = join(
  workspace,
  `tmp/starter-reference/apps/${router}/scripts/next-server.cjs`,
);
if (!existsSync(launcher)) throw new Error('Run pnpm build:starters first.');
const env = Object.fromEntries(
  Object.entries(process.env).filter(([key]) => !key.startsWith('NX_')),
);
const child = spawn(
  process.execPath,
  [launcher, 'dev', '--hostname', '127.0.0.1'],
  {
    cwd: workspace,
    env: { ...env, NX_DAEMON: 'false', NEXT_TELEMETRY_DISABLED: '1' },
    stdio: 'inherit',
  },
);
for (const signal of ['SIGINT', 'SIGTERM'])
  process.on(signal, () => child.kill(signal));
child.once('error', (error) => {
  console.error(error.message);
  process.exitCode = 1;
});
child.once('exit', (code, signal) => {
  process.exitCode = code ?? (signal ? 1 : 0);
});
