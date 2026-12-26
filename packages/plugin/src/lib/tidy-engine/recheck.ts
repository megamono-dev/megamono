import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { TidyProfile, TidyReport } from './types';

/** Names a file for the report, for a caller that can't rely on stdout. */
export const TIDY_OUTPUT_FILE = 'MEGAMONO_TIDY_OUTPUT_FILE';

export interface RecheckOptions {
  readonly root: string;
  readonly profile?: TidyProfile;
  readonly only?: readonly string[] | null;
  readonly now?: string;
}

function nxExecutable(root: string): string {
  const manifest = createRequire(join(root, 'package.json')).resolve(
    'nx/package.json',
  );
  const { bin } = JSON.parse(readFileSync(manifest, 'utf8')) as {
    readonly bin: { readonly nx: string };
  };
  return join(dirname(manifest), bin.nx);
}

/**
 * Plan again after writing, which runs check and health on the new files. This
 * needs a new process: the one that wrote them keeps the file list and graph
 * that Nx read at the start.
 */
export function recheckInNewProcess(options: RecheckOptions): TidyReport {
  const directory = mkdtempSync(join(tmpdir(), 'megamono-tidy-'));
  const output = join(directory, 'report.json');
  try {
    const { status, stdout, stderr } = spawnSync(
      process.execPath,
      [
        nxExecutable(options.root),
        'generate',
        '@megamono/plugin:tidy',
        '--json',
        ...(options.only ? [`--only=${options.only.join(',')}`] : []),
        ...(options.profile ? [`--profile=${options.profile}`] : []),
        ...(options.now ? [`--now=${options.now}`] : []),
      ],
      {
        cwd: options.root,
        encoding: 'utf8',
        env: {
          ...process.env,
          NX_DAEMON: 'false',
          [TIDY_OUTPUT_FILE]: output,
        },
        maxBuffer: 64 * 1024 * 1024,
      },
    );
    const report = existsSync(output)
      ? (JSON.parse(readFileSync(output, 'utf8')) as TidyReport)
      : undefined;
    if (report?.status === 'planned') return report;
    throw new Error(
      report?.error?.message ??
        (`${stderr}\n${stdout}`.trim() || `Nx stopped (${status}).`),
    );
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}
