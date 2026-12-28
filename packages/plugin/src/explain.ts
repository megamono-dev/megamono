/**
 * What `megamono explain` runs in a repository that has this plugin installed.
 * The CLI starts this file by its path, `dist/explain.js`, and not through Nx,
 * because Nx writes to `.nx`. It passes `--root`, and the options it checked.
 */
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import {
  explainExitCode,
  explainReport,
  renderExplainReport,
  type ExplainFormat,
} from './lib/explain-report';

async function main(): Promise<void> {
  const env = { ...process.env };
  // Nx makes folders in ~/.nx as it loads, unless both of these name others.
  // Nothing is written to them: the graph has a process and a folder of its own.
  const unused = join(tmpdir(), 'megamono-explain-unused');
  process.env.NX_CACHE_DIRECTORY = unused;
  process.env.NX_WORKSPACE_DATA_DIRECTORY = unused;
  const { runExplain } = await import('./lib/explain.js');
  const { values } = parseArgs({
    options: {
      root: { type: 'string' },
      project: { type: 'string' },
      format: { type: 'string', default: 'text' },
    },
  });
  const report = await runExplain({
    root: values.root ?? process.cwd(),
    env,
    ...(values.project === undefined ? {} : { project: values.project }),
  }).catch(() =>
    // The cause can quote a file, so it isn't printed.
    explainReport({
      status: 'failed',
      error: {
        code: 'failed',
        message:
          'Explain stopped before it finished. Report it with: megamono feedback',
      },
    }),
  );
  const output = renderExplainReport(report, values.format as ExplainFormat);
  if (report.status === 'failed' && values.format !== 'json')
    console.error(output);
  else console.log(output);
  process.exitCode = explainExitCode(report);
}

if (require.main === module) void main();
