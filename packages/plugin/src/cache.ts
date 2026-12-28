/**
 * What `megamono cache` runs in a repository that has this plugin installed.
 * The CLI starts this file by its path, `dist/cache.js`, and not through Nx,
 * because Nx writes to the cache. It passes `--root`, and the options it checked.
 */
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import {
  cacheExitCode,
  cacheReport,
  renderCacheReport,
  type CacheReport,
  type PruneKind,
} from './lib/nx-cache/report';

const COMMANDS = ['status', 'verify', 'prune'] as const;

async function main(): Promise<void> {
  const env = { ...process.env };
  // Nx makes folders in ~/.nx as it loads, unless both of these name others.
  // Nothing is written to them.
  const unused = join(tmpdir(), 'megamono-cache-unused');
  process.env.NX_CACHE_DIRECTORY = unused;
  process.env.NX_WORKSPACE_DATA_DIRECTORY = unused;
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      root: { type: 'string' },
      json: { type: 'boolean', default: false },
      yes: { type: 'boolean', default: false },
      'stale-outputs': { type: 'boolean', default: false },
      fallbacks: { type: 'boolean', default: false },
      orphans: { type: 'boolean', default: false },
    },
  });
  const command = COMMANDS.find((name) => name === positionals[0]) ?? 'status';
  const { cachePrune, cacheStatus, cacheVerify, nxChecksFiles } =
    await import('./lib/nx-cache/commands.js');
  const text = (report: CacheReport, applying = false) =>
    renderCacheReport(report, {
      safe: report.location === null || nxChecksFiles(report.location.nx),
      applying,
    });
  const options = { root: values.root ?? process.cwd(), env };
  const kinds = (
    ['stale-outputs', 'fallbacks', 'orphans'] satisfies PruneKind[]
  ).filter((kind) => values[kind]);
  let report: CacheReport;
  try {
    report =
      command === 'status'
        ? cacheStatus(options)
        : command === 'verify'
          ? cacheVerify(options)
          : cachePrune({
              ...options,
              kinds,
              yes: values.yes,
              beforeDeleting: (plan) => {
                if (!values.json) console.log(`${text(plan, true)}\n`);
              },
            });
  } catch {
    // The cause can quote a file, so it isn't printed.
    report = cacheReport(command, 'failed', {
      error: {
        code: 'failed',
        message: `megamono cache ${command} stopped before it finished. Report it with: megamono feedback`,
      },
    });
  }
  if (values.json) console.log(JSON.stringify(report, null, 2));
  else if (report.error && !report.location)
    console.error(report.error.message);
  else console.log(text(report));
  process.exitCode = cacheExitCode(report);
}

if (require.main === module) void main();
