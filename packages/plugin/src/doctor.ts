/**
 * What `megamono doctor` runs in a repository that has this plugin installed.
 * The CLI starts this file by its path, `dist/doctor.js`, and not through Nx,
 * because Nx writes to `.nx`. It passes `--root`, and the options it checked.
 */
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import {
  doctorExitCode,
  doctorReport,
  renderDoctorReport,
} from './lib/doctor-report.js';

async function main(): Promise<void> {
  const env = { ...process.env };
  // Nx makes folders in ~/.nx as it loads, unless both of these name others.
  // Nothing is written to them: the graph has a process and a folder of its own.
  const unused = join(tmpdir(), 'megamono-doctor-unused');
  process.env.NX_CACHE_DIRECTORY = unused;
  process.env.NX_WORKSPACE_DATA_DIRECTORY = unused;
  const { runDoctor } = await import('./lib/doctor.js');
  const { values } = parseArgs({
    options: {
      root: { type: 'string' },
      project: { type: 'string' },
      json: { type: 'boolean', default: false },
    },
  });
  const report = await runDoctor({
    root: values.root ?? process.cwd(),
    env,
    ...(values.project === undefined ? {} : { project: values.project }),
  }).catch(() =>
    // The cause can quote a file, so it isn't printed.
    doctorReport([], {
      complete: false,
      error: {
        code: 'failed',
        message:
          'Doctor stopped before it finished. Report it with: megamono feedback',
      },
    }),
  );
  if (values.json) console.log(JSON.stringify(report, null, 2));
  else if (report.error) console.error(report.error.message);
  else console.log(renderDoctorReport(report));
  process.exitCode = doctorExitCode(report);
  // A check that never finished can keep this process open.
  process.stdout.write('', () =>
    process.stderr.write('', () => process.exit()),
  );
}

if (require.main === module) void main();
