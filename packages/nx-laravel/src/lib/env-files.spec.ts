import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { couldMake, likelyValue, readEnvFile } from './env-files';

const nx = createRequire(require.resolve('nx/package.json'));

describe('env files', () => {
  let folder: string;
  beforeEach(async () => {
    folder = await mkdtemp(join(tmpdir(), 'megamono-env-files-'));
  });
  afterEach(() => rm(folder, { recursive: true, force: true }));

  it.each([
    'A=1\nB = 2 \nexport C=3\nD: 4',
    'EMPTY=\nNEXT=1\nSPACES=   \nLAST=',
    '# A=1\nB=2 # note\nC="3 # kept" # note\nD=a#b',
    'KEY="-----BEGIN\nline two\n-----END"\nNEXT=1',
    'A="one\\ntwo"\nB=\'one\\ntwo\'\nC=`it\'s "quoted"`\nD="\\"x\\""',
    'A="open\nB=\'x\' y\nC="x" "y"\nD=\'\'',
    'A=1\r\nB="2"\r\nC=3\rD=4',
    '\uFEFFA=1\nA=2\nnot a line\n=x\nB-C.D=5',
  ])('reads %j the way Nx does', async (text) => {
    const file = join(folder, '.env');
    await writeFile(file, text);
    expect(Object.fromEntries(readEnvFile(file))).toEqual(
      nx('dotenv').parse(text),
    );
  });

  it('finds nothing in a file that is missing or is a folder', () => {
    expect(readEnvFile(join(folder, '.env')).size).toBe(0);
    expect(readEnvFile(folder).size).toBe(0);
  });

  const values: Record<string, string[]> = { USER: ['me'], PASS: ['a$b'] };
  const valuesOf = (name: string) => values[name] ?? [];
  it.each([
    // What Nx 22.7 and newer make of each line, then what 22.0 to 22.6 make.
    ['x/${USER}', ['x/me']],
    ['x/$USER/y', ['x/me/y']],
    ['${NONE:-${USER}}!', ['me!']],
    ['${NONE-other}', ['other']],
    ['${USER:+yes}', ['yes']],
    ['${PASS}.', ['a$b.', 'a.']],
    ['\\${USER}', ['${USER}']],
    ['p$5x-1', ['p$5x-1', 'p1']],
    ['${USER', ['${USER', 'me']],
  ])('knows what Nx can make of %s', (line, made) => {
    for (const value of made)
      expect(couldMake(value, 'NAME', line, valuesOf), value).toBe(true);
    expect(couldMake('from-the-shell', 'NAME', line, valuesOf)).toBe(false);
    expect(likelyValue('NAME', line, valuesOf)).toBe(made[0]);
  });

  it('stops when names refer to each other in a circle', () => {
    const circle: Record<string, string[]> = {
      A: ['${B}${B}x', '${C}${B}y'],
      B: ['${C}${C}', '${A}${C}z'],
      C: ['${A}${A}', '${B}${A}'],
    };
    const from = (name: string) => circle[name] ?? [];
    // Counting it as the file's is what can't harm a development database.
    expect(couldMake('value', 'D', '${A}', from)).toBe(true);
    expect(typeof likelyValue('D', '${A}', from)).toBe('string');
  });
});
