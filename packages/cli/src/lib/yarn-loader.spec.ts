import { describe, expect, it, vi } from 'vitest';
import { dropYarnLoader, withoutYarnLoader } from './yarn-loader.js';

const DLX = '/tmp/xfs-1a2b/dlx-4321';
const REPO = '/work/acme';

describe('withoutYarnLoader', () => {
  it.each([
    [`--require ${DLX}/.pnp.cjs`, ''],
    [
      `--require ${DLX}/.pnp.cjs --experimental-loader file://${DLX}/.pnp.loader.mjs`,
      '',
    ],
    [`--require ${DLX}/.pnp.cjs --import file://${DLX}/.pnp.loader.mjs`, ''],
    [`--require=${DLX}/.pnp.js`, ''],
    [`-r ${DLX}/.pnp.cjs`, ''],
    [`--experimental-package-map=${DLX}/.package-map.json`, ''],
    // Yarn puts quotes around a path that has a space.
    ['--require "/tmp/my files/dlx-1/.pnp.cjs"', ''],
    ['--require "C:\\\\Temp\\\\dlx-1\\\\.pnp.cjs"', ''],
    // The reader's own options stay, on both sides.
    [
      `--max-old-space-size=8192 --require ${DLX}/.pnp.cjs --trace-warnings`,
      '--max-old-space-size=8192 --trace-warnings',
    ],
    [
      `--require ${DLX}/.pnp.cjs --require "/work/my hooks/a.cjs" --import ./b.mjs`,
      '--require "/work/my hooks/a.cjs" --import ./b.mjs',
    ],
    ['--require ./setup.pnp.cjs', '--require ./setup.pnp.cjs'],
    ['--conditions .pnp.cjs', '--conditions .pnp.cjs'],
    ['--require', '--require'],
    ['', ''],
  ])('turns %j into %j', (options, expected) => {
    expect(withoutYarnLoader(options, REPO)).toBe(expected);
  });

  it("keeps the repo's own loader", () => {
    const own = `--require ${REPO}/.pnp.cjs --experimental-loader file://${REPO}/.pnp.loader.mjs`;
    for (const cwd of [REPO, `${REPO}/apps/web`])
      expect(withoutYarnLoader(`${own} --require ${DLX}/.pnp.cjs`, cwd)).toBe(
        own,
      );
    expect(withoutYarnLoader(own, '/work/acme-2')).toBe('');
    expect(withoutYarnLoader(own)).toBe('');
  });
});

describe('dropYarnLoader', () => {
  it('leaves the variable out when only the loader was in it', () => {
    const env = { PATH: '/bin', NODE_OPTIONS: `--require ${DLX}/.pnp.cjs` };
    dropYarnLoader(env, REPO);
    expect(env).toEqual({ PATH: '/bin' });
  });

  it('runs before the command does', async () => {
    const { argv, exitCode } = process;
    vi.stubEnv('NODE_OPTIONS', `--no-warnings --require ${DLX}/.pnp.cjs`);
    vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    process.argv = [...argv.slice(0, 2), '--version'];
    try {
      await import('../bin.js');
      expect(process.env.NODE_OPTIONS).toBe('--no-warnings');
    } finally {
      process.argv = argv;
      process.exitCode = exitCode;
      vi.restoreAllMocks();
      vi.unstubAllEnvs();
    }
  });
});
