import { describe, expect, it } from 'vitest';
import { commandHelp } from './command-help.js';
import { cliOptions, nxOptions } from './command-options.js';
import { COMMANDS, type CommandPath } from './commands.js';

const camel = (flag: string) =>
  '--' +
  flag
    .slice(2)
    .split('-')
    .map((word, index) =>
      index ? word[0].toUpperCase() + word.slice(1) : word,
    )
    .join('');

describe('option spellings from the command list', () => {
  for (const path of Object.keys(COMMANDS) as CommandPath[]) {
    const words = path.replace('<module>', 'docs').split(' ').filter(Boolean);
    for (const { name, type } of commandHelp(path, COMMANDS).options) {
      if (camel(name) === name) continue;
      it(`reads ${path} ${name} in both forms`, () => {
        const read = (...flags: string[]) =>
          cliOptions([...words, ...flags]).slice(words.length);
        const active = [name];
        const text = 'One = Two';
        const expected = type === 'boolean' ? active : [`${name}=${text}`];
        for (const flag of [name, camel(name)]) {
          const value = type === 'boolean' ? 'true' : text;
          expect(read(`${flag}=${value}`)).toEqual(expected);
          expect(read(flag, value)).toEqual(expected);
          const last = type === 'boolean' ? 'false' : 'other';
          expect(read(name, value, `${flag}=${last}`)).toEqual(
            read(name, value, `${name}=${last}`),
          );
          if (type === 'boolean') {
            expect(read(flag)).toEqual(active);
            const off = read(`${name}=false`);
            expect(off).not.toEqual(active);
            expect(read(flag, 'false')).toEqual(off);
            if (!name.startsWith('--no-')) {
              const negative = `--no-${flag.slice(2)}`;
              expect(read(negative)).toEqual(off);
              expect(read(`${negative}=false`)).toEqual(active);
              expect(read(camel(negative), 'true')).toEqual(off);
            }
          }
          expect(read('--', flag, value)).toEqual(['--', flag, value]);
        }
      });
    }
  }

  it('accepts a negative spelling for the interactive switch', () => {
    for (const key of ['--noInteractive', '--no-interactive']) {
      expect(cliOptions(['add', 'app', 'web', key])).toEqual([
        'add',
        'app',
        'web',
        '--interactive=false',
      ]);
    }
  });

  it('preserves typos, options of other commands and literal values', () => {
    const args = [
      'add',
      'app',
      '--outputPath=other',
      '--disPlayName=typo',
      '--name=--displayName',
      '--',
      '--applePlatforms',
      'ios',
    ];
    expect(cliOptions(args)).toEqual(args);
    expect(nxOptions('add app', args)).toEqual(args);
    const forwarded = [
      'generate',
      'app',
      '--skipInstall',
      '--apple-platforms=ios',
    ];
    expect(cliOptions(forwarded)).toEqual(forwarded);
  });

  it('passes grouped integration options to Nx without changing their values', () => {
    const normalized = cliOptions([
      'add',
      'integration',
      '--verification-project',
      'app',
      '--ciWorkflow=ci.yml',
      '--ci-job',
      'build',
      '--migrationStages=one,two',
    ]);
    expect(nxOptions('add integration', normalized.slice(2))).toEqual([
      '--verificationProject=app',
      '--ciWorkflow=ci.yml',
      '--ciJob=build',
      '--migrationStages=one,two',
    ]);
  });

  it('preserves the meaning of the negative feature option', () => {
    const pass = (...options: string[]) =>
      nxOptions(
        'add feature',
        cliOptions(['add', 'feature', ...options]).slice(2),
      );
    expect(pass('--noDocs')).toEqual(['--no-docs']);
    expect(pass('--no-docs', 'false')).toEqual(['--docs=true']);
    expect(pass('--noDocs=false')).toEqual(['--docs=true']);
  });

  it('shows the documented spelling for an invalid boolean', () => {
    expect(() => cliOptions(['add', 'app', '--skipInstall=maybe'])).toThrow(
      '--skip-install must be true or false.',
    );
  });
});
