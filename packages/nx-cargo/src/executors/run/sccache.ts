import { logger } from '@nx/devkit';
import { spawnSync } from 'node:child_process';
import { readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { cargoConfig } from '../../lib/rust-state';

const HOUR = 3_600_000;

/**
 * With `worktrees.rust` set to `sccache`, compiled crates are shared between
 * worktrees through sccache's own cache. A wrapper that someone set in the
 * environment, even an empty one, or in Cargo's config stays as it is.
 */
export function sccacheEnvironment(
  workspaceRoot: string,
  cwd = workspaceRoot,
): NodeJS.ProcessEnv | undefined {
  if (
    process.env.RUSTC_WRAPPER !== undefined ||
    process.env.CARGO_BUILD_RUSTC_WRAPPER !== undefined ||
    rustSetting(workspaceRoot) !== 'sccache' ||
    cargoConfig(cwd).files.some(({ source }) =>
      /^[^#\n]*\brustc-wrapper["']?\s*=/m.test(source),
    )
  )
    return undefined;
  if (spawnSync('sccache', ['--version'], { stdio: 'ignore' }).status === 0)
    return { ...process.env, RUSTC_WRAPPER: 'sccache' };
  if (isFirstInRun())
    logger.warn(
      "`worktrees.rust` in megamono.json is `sccache`, but sccache didn't run. Building without it. To share compiled crates between worktrees, install it: https://github.com/mozilla/sccache#installation",
    );
  return undefined;
}

/** The megamono:check target reports a megamono.json that can't be read. */
function rustSetting(workspaceRoot: string): string | undefined {
  try {
    const source = readFileSync(join(workspaceRoot, 'megamono.json'), 'utf8');
    return JSON.parse(source).worktrees?.rust;
  } catch {
    return undefined;
  }
}

/** Nx runs each task in its own process, and one warning is enough for all. */
function isFirstInRun(): boolean {
  const run = process.env.NX_INVOCATION_ROOT_PID;
  if (!run) return true;
  const marker = join(tmpdir(), `megamono-no-sccache-${run}`);
  try {
    writeFileSync(marker, '', { flag: 'wx' });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') return true;
    const written = statSync(marker, { throwIfNoEntry: false })?.mtimeMs ?? 0;
    if (Date.now() - written < HOUR) return false;
    // A process id is used again after a while.
    rmSync(marker, { force: true });
    return isFirstInRun();
  }
  return true;
}
