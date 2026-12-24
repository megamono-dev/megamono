/*
 * The CLI ships a copy of this file. Edit it only in
 * packages/plugin/src/lib/run-tool.ts, then run `node tools/sync-shared-files.mjs`.
 */
import { spawn } from 'node:child_process';
import { accessSync, constants, realpathSync, statSync } from 'node:fs';
import { delimiter, isAbsolute, join } from 'node:path';
import type { ToolOutput } from './doctor-types.js';

/**
 * Stops a version check from downloading what it's checking for. Corepack, Go
 * and rustup all fetch a missing version the first time they run in a project.
 * Each one gets its own switch, and an address where nothing answers.
 */
export const OFFLINE_ENVIRONMENT: Readonly<Record<string, string>> = {
  COREPACK_ENABLE_NETWORK: '0',
  COREPACK_ENABLE_DOWNLOAD_PROMPT: '0',
  npm_config_offline: 'true',
  npm_config_update_notifier: 'false',
  npm_config_registry: 'http://127.0.0.1:9/',
  npm_config_fetch_retries: '0',
  pnpm_config_registry: 'http://127.0.0.1:9/',
  pnpm_config_fetch_retries: '0',
  YARN_ENABLE_NETWORK: '0',
  RUSTUP_AUTO_INSTALL: '0',
  RUSTUP_DIST_SERVER: 'http://127.0.0.1:9',
  CARGO_NET_OFFLINE: 'true',
  GOPROXY: 'off',
  UV_OFFLINE: '1',
  UV_NO_CACHE: '1',
  UV_PYTHON_DOWNLOADS: 'never',
  COMPOSER_DISABLE_NETWORK: '1',
  GIT_TERMINAL_PROMPT: '0',
  GIT_OPTIONAL_LOCKS: '0',
};

export interface RunToolOptions {
  readonly cwd: string;
  readonly timeout?: number;
  readonly env?: Readonly<Record<string, string>>;
}

const MAX_OUTPUT = 1024 * 1024;

/**
 * Run a program without a shell and read what it prints. It always answers:
 * a program that hangs is stopped with everything it started.
 */
export function runTool(
  command: string,
  args: readonly string[],
  { cwd, timeout = 10_000, env }: RunToolOptions,
): Promise<ToolOutput> {
  return new Promise((done) => {
    let output = '';
    let settled = false;
    const finish = (outcome: ToolOutput) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      done(outcome);
    };
    const child = spawn(command, [...args], {
      cwd,
      env: { ...process.env, ...env },
      shell: false,
      // Its own process group, so what it starts can be stopped with it.
      detached: process.platform !== 'win32',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const stop = () => {
      try {
        if (child.pid && process.platform !== 'win32')
          process.kill(-child.pid, 'SIGKILL');
        else child.kill('SIGKILL');
      } catch {
        // It has already ended.
      }
      child.stdout.destroy();
      child.stderr.destroy();
    };
    const timer = setTimeout(() => {
      stop();
      finish({ status: 'timeout', seconds: Math.ceil(timeout / 1000) });
    }, timeout);
    const collect = (chunk: Buffer) => {
      if (output.length < MAX_OUTPUT) output += chunk.toString('utf8');
    };
    child.stdout.on('data', collect);
    // Some tools print their version here, and every one prints its errors here.
    child.stderr.on('data', collect);
    child.once('error', (error: NodeJS.ErrnoException) =>
      finish(
        // The same code means the folder or the script's interpreter is missing.
        error.code === 'ENOENT' && !findTool(command)
          ? { status: 'missing' }
          : { status: 'failed', output: '' },
      ),
    );
    child.once('close', (code) =>
      finish({
        status: code === 0 ? 'ok' : 'failed',
        output: output.trim(),
      }),
    );
  });
}

/** Where a program really is, with links resolved, or undefined. */
export function findTool(
  command: string,
  path = process.env.PATH ?? '',
): string | undefined {
  const files = isAbsolute(command)
    ? [command]
    : path
        .split(delimiter)
        .filter((directory) => isAbsolute(directory))
        .map((directory) => join(directory, command));
  for (const file of files) {
    try {
      accessSync(file, constants.X_OK);
      if (statSync(file).isFile()) return realpathSync(file);
    } catch {
      // Not here.
    }
  }
  return undefined;
}
