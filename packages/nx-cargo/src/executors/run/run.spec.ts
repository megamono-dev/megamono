import { EventEmitter } from 'node:events';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { logger, type ExecutorContext } from '@nx/devkit';
import { afterEach, expect, it, vi } from 'vitest';
import run from './run';

vi.mock('node:child_process', () => ({
  spawn: vi.fn(),
  spawnSync: () => ({ status: 0 }),
}));
afterEach(() => vi.restoreAllMocks());

it.each([0, 1, null])(
  'passes argument vectors unchanged and reports exit %s',
  async (code) => {
    const child = new EventEmitter();
    vi.mocked(spawn).mockReturnValue(child as ReturnType<typeof spawn>);
    const args = [
      'test',
      '--manifest-path',
      "crates/my crate's & demo/Cargo.toml",
      '--locked',
    ];
    const pending = run({ tool: 'cargo', args }, {
      root: process.cwd(),
    } as ExecutorContext);
    expect(spawn).toHaveBeenCalledWith('cargo', args, {
      cwd: process.cwd(),
      stdio: 'inherit',
      shell: false,
    });
    child.emit('close', code);
    expect(await pending).toEqual({ success: code === 0 });
  },
);

it('runs Cargo through sccache when megamono.json asks for it', async () => {
  const root = mkdtempSync(join(tmpdir(), 'nx-cargo-run-'));
  writeFileSync(
    join(root, 'megamono.json'),
    '{"worktrees":{"rust":"sccache"}}',
  );
  vi.stubEnv('RUSTC_WRAPPER', undefined);
  const child = new EventEmitter();
  vi.mocked(spawn).mockReturnValue(child as ReturnType<typeof spawn>);
  const pending = run({ tool: 'cargo', args: ['build'] }, {
    root,
  } as ExecutorContext);
  child.emit('close', 0);
  await pending;
  const [, , options] = vi.mocked(spawn).mock.lastCall ?? [];
  expect(options?.env).toMatchObject({
    PATH: process.env.PATH,
    RUSTC_WRAPPER: 'sccache',
  });
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

it('reports missing tools and removes signal handlers', async () => {
  vi.spyOn(logger, 'error').mockImplementation(() => undefined);
  const before = process.listenerCount('SIGTERM');
  const child = new EventEmitter();
  vi.mocked(spawn).mockReturnValue(child as ReturnType<typeof spawn>);
  const pending = run({ tool: 'cargo', args: [] }, {
    root: process.cwd(),
  } as ExecutorContext);
  child.emit('error', new Error('ENOENT'));
  expect(await pending).toEqual({ success: false });
  expect(process.listenerCount('SIGTERM')).toBe(before);
});
