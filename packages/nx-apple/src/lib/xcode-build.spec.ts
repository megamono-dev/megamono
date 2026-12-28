import { mkdir, mkdtemp, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import {
  builtByXcode,
  lastXcodeBuild,
  loadsFromBuildFolder,
} from './xcode-build';

let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'nx-apple-built-'));
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

const put = async (path: string, source: string | Buffer, time?: number) => {
  await mkdir(dirname(join(root, path)), { recursive: true });
  await writeFile(join(root, path), source);
  if (time) await utimes(join(root, path), time, time);
};
const DATA = 'dd/.build/Build/Intermediates.noindex/XCBuildData';
const NOW = 2e9;
const plan = (name: string, time: number, ...paths: string[]) =>
  put(
    `${DATA}/${name}.xcbuilddata/manifest.json`,
    JSON.stringify({ outputs: paths }),
    time,
  );
const app = 'Build/Products/Debug/A.app';
const find = (files: string[], before = 1) =>
  builtByXcode(
    root,
    'dd/.build',
    ['Build/Products/Debug/*.app'],
    files,
    before,
  );
const built = async (files: string[], before?: number) =>
  (await find(files, before)).built;

describe('what Xcode built last', () => {
  it('is what its newest list names, by the full name', async () => {
    const folder = '/x/dd/.build/Build/Products/Debug';
    await plan('old', NOW, `${folder}/B.app`);
    await plan('new', NOW + 1, `${folder}/A.app/exe`, `${folder}/tool`);
    const files = [app, 'Build/Products/Debug/B.app'];
    expect(await built([...files, 'Build/Products/Debug/too'])).toEqual([app]);
    expect(await built(['Build/Products/Debug/tool'])).toHaveLength(1);
  });

  // Xcode's paths start with a slash.
  it.skipIf(process.platform === 'win32')(
    'is somewhere else when a setting moved it',
    async () => {
      await put('out/Debug/A.app/Contents/Helper.app/exe', '');
      await put('Mac.sdk/B.app/exe', '');
      const [real, inside, sdk] = [
        'out/Debug/A.app',
        'out/Debug/A.app/Contents/Helper.app',
        'Mac.sdk/B.app',
      ].map((path) => join(root, path));
      await plan('a', NOW, inside, sdk, '/x/gone/C.app', real, real);
      expect(await find([app])).toEqual({ built: [], elsewhere: [real] });
      await plan('b', NOW + 1, real, `/x/dd/.build/${app}`);
      expect(await find([app])).toEqual({ built: [app], elsewhere: [] });
    },
  );

  it('is nothing when Xcode ran and built nothing', async () => {
    expect(await built([app])).toEqual([]);
    await plan('a', NOW, `/x/dd/.build/${app}`);
    const before = await lastXcodeBuild(join(root, 'dd/.build'));
    expect(await built([app], before)).toEqual([]);
    // With nothing to compile, it still writes its database.
    await put(`${DATA}/build.db`, '', NOW + 5);
    expect(await built([app], before)).toEqual([app]);
  });

  it('reads slashes with a backslash, and odd names', async () => {
    const odd = 'Build/Products/Q "A"/Caf\u00e9.app';
    await put(
      `${DATA}/a.xcbuilddata/manifest.json`,
      JSON.stringify([`/x/dd/.build/${odd}`]).replaceAll('/', '\\/'),
      NOW,
    );
    expect(await built([odd])).toEqual([odd]);
  });
});

// With a script in place of otool, so it needs no Xcode.
describe.skipIf(process.platform === 'win32')('a copied product', () => {
  const uses = async (
    folder: string,
    name: string,
    paths = ['@loader_path', '/x/PackageFrameworks'],
  ) => {
    const lines = [
      ...paths.map((path) => `         path ${path} (offset 12)`),
      `         name @rpath/${name}/Versions/A/x (offset 24)`,
    ];
    await writeFile(
      join(root, 'otool'),
      `#!/bin/sh\ncat <<'END'\n${lines.join('\n')}\nEND\n`,
      { mode: 0o755 },
    );
    vi.stubEnv('PATH', `${root}${delimiter}${process.env.PATH}`);
    const products = `dd/${folder}/Products/Debug`;
    await put(`${products}/PackageFrameworks/Dyn.framework/Dyn`, '');
    await put(`${products}/A.app/exe`, Buffer.from('cffaedfe00', 'hex'));
    await put(`${products}/B.app/note`, 'text');
    return (file: string) =>
      loadsFromBuildFolder(join(root, 'dd'), [
        `${folder}/Products/Debug/${file}`,
      ]);
  };

  it.each(['Build', 'out'])(
    'uses the build folder when it needs a library from there, in %s',
    async (folder) => {
      const loads = await uses(folder, 'Dyn.framework');
      expect(await loads('A.app')).toBe('Dyn.framework');
      expect(await loads('B.app')).toBeUndefined();
    },
  );

  it("doesn't when the library is its own, or it never looks there", async () => {
    expect(await (await uses('Build', 'Kit.framework'))('A.app')).toBe(
      undefined,
    );
    const archived = await uses('Build', 'Dyn.framework', ['@loader_path']);
    expect(await archived('A.app')).toBeUndefined();
  });
});
