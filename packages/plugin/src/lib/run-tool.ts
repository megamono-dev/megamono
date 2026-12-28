/*
 * The CLI ships a copy of this file. Edit it only in
 * packages/plugin/src/lib/run-tool.ts, then run `node tools/sync-shared-files.mjs`.
 */
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { accessSync, constants, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, extname, isAbsolute, join, sep } from 'node:path';
import type { ToolOutput } from './doctor-types.js';

/**
 * Git settings that start another program: `core.fsmonitor` names one, or starts
 * one that writes to `.git`, and `log.showSignature` starts `gpg.program`.
 */
function withoutGitPrograms(
  env: Readonly<Record<string, string | undefined>>,
): Record<string, string> {
  const count = Number(env.GIT_CONFIG_COUNT) || 0;
  return {
    GIT_CONFIG_COUNT: String(count + 2),
    [`GIT_CONFIG_KEY_${count}`]: 'core.fsmonitor',
    [`GIT_CONFIG_VALUE_${count}`]: 'false',
    [`GIT_CONFIG_KEY_${count + 1}`]: 'log.showSignature',
    [`GIT_CONFIG_VALUE_${count + 1}`]: 'false',
  };
}

/**
 * Yarn and pnpm load files from the repository even for `--version`: the
 * release in `yarnPath`, Yarn's plugins and pnpm's hooks. Any of them can write.
 */
export const NO_PROJECT_CODE: Readonly<Record<string, string>> = {
  YARN_IGNORE_PATH: '1',
  // Plugins have no switch of their own, so Yarn looks for a file nobody has.
  YARN_RC_FILENAME: `.yarnrc-${randomUUID()}.yml`,
  // The setting that turns this off is in the file that Yarn now skips.
  YARN_ENABLE_TELEMETRY: '0',
  // pnpm 11 reads the first, and earlier versions the second.
  pnpm_config_ignore_pnpmfile: 'true',
  npm_config_ignore_pnpmfile: 'true',
};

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
  // pnpm and Yarn turn these on, and they leave files in the temporary folder.
  NODE_DISABLE_COMPILE_CACHE: '1',
  DISABLE_V8_COMPILE_CACHE: '1',
  ...NO_PROJECT_CODE,
  ...withoutGitPrograms(process.env),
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
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  // Windows adds the extension. A bare name there is a script for other shells.
  const names =
    platform === 'win32' && !extname(command)
      ? [
          ...(process.env.PATHEXT || '.COM;.EXE;.BAT;.CMD')
            .split(';')
            .map((extension) => `${command}${extension.toLowerCase()}`),
          command,
        ]
      : [command];
  const files = isAbsolute(command)
    ? names
    : path
        .split(delimiter)
        .filter((directory) => isAbsolute(directory))
        .flatMap((directory) => names.map((name) => join(directory, name)));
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

/** A path to print, without the name of the person whose home folder it's in. */
export function withoutHome(path: string): string {
  let home = homedir();
  try {
    home = realpathSync(home);
  } catch {
    // Compare it as it is.
  }
  return path.startsWith(`${home}${sep}`)
    ? `~${path.slice(home.length)}`
    : path;
}
