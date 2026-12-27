import { execFileSync } from 'node:child_process';
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  readlink,
  rm,
  symlink,
  utimes,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { exact } from './products';
import { matchingFiles, publishProducts } from './publish';

let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'nx-apple-publish-'));
});
afterEach(() => rm(root, { recursive: true, force: true }));

const put = async (path: string, source = path) => {
  await mkdir(dirname(join(root, path)), { recursive: true });
  await writeFile(join(root, path), source);
};
const read = (path: string) =>
  readFile(join(root, path), 'utf8').catch(() => undefined);
const files = async (folder = root): Promise<string[]> =>
  (await readdir(folder, { recursive: true, withFileTypes: true }))
    .filter((entry) => !entry.isDirectory())
    .map((entry) =>
      join(entry.parentPath, entry.name)
        .slice(folder.length + 1)
        .replaceAll('\\', '/'),
    )
    .sort();
const publish = (...names: string[]) =>
  publishProducts(root, { from: 'dd/.build', to: 'dd', files: names });

describe('publishing what a tool built', () => {
  it('replaces the old products, and leaves the tool its own', async () => {
    await put('dd/.build/P/Debug/One.app/exe', 'new');
    await put('dd/.build/P/Debug/One.o');
    await put('dd/P/Debug/One.app/exe', 'old');
    await put('dd/P/Debug/One.app/gone', 'old');
    await put('dd/P/Debug/Gone.app/exe', 'old');
    await put('dd/P/Debug/note.txt', 'yours');
    await publish('P/Debug/*.app');
    expect(await files()).toEqual([
      'dd/.build/P/Debug/One.app/exe',
      'dd/.build/P/Debug/One.o',
      'dd/P/Debug/One.app/exe',
      'dd/P/Debug/note.txt',
    ]);
    expect(await read('dd/P/Debug/One.app/exe')).toBe('new');
  });

  it('never changes what the tool built when Nx restores over the copy', async () => {
    await put('dd/.build/P/tool', 'v2');
    await publish('P/tool');
    await put('dd/P/tool', 'v1 from the cache');
    expect(await read('dd/.build/P/tool')).toBe('v2');
    await publish('P/tool');
    expect(await read('dd/P/tool')).toBe('v2');
  });

  it('keeps the links of a framework', async () => {
    await put('dd/.build/Kit.framework/Versions/A/Kit', 'kit');
    await symlink('A', join(root, 'dd/.build/Kit.framework/Versions/Current'));
    await publish('*.framework');
    expect(
      await readlink(join(root, 'dd/Kit.framework/Versions/Current')),
    ).toBe('A');
    expect(await read('dd/Kit.framework/Versions/Current/Kit')).toBe('kit');
  });

  it('copies a folder once when something in it matches too', async () => {
    await put('dd/.build/P/One.app/exe');
    await publish('P', 'P/*.app');
    expect(await files(join(root, 'dd/P'))).toEqual(['One.app/exe']);
  });

  it('removes a link and not what it points at', async () => {
    await put('other/exe', 'yours');
    await put('dd/.build/P/One.app/exe', 'new');
    await mkdir(join(root, 'dd/P'));
    await symlink(join(root, 'other'), join(root, 'dd/P/One.app'));
    await publish('P/*.app');
    expect(await read('other/exe')).toBe('yours');
    expect((await lstat(join(root, 'dd/P/One.app'))).isDirectory()).toBe(true);
  });

  it('never deletes or writes through a linked folder', async () => {
    await put('other/One.app/exe', 'yours');
    await put('dd/.build/P/One.app/exe', 'new');
    await symlink(join(root, 'other'), join(root, 'dd/P'));
    await expect(publish('P/*.app')).rejects.toThrow('is a symbolic link');
    expect(await read('other/One.app/exe')).toBe('yours');
    expect(await files(join(root, 'dd/.build'))).toEqual(['P/One.app/exe']);
  });

  it.each(['../dd', '/tmp/dd', 'dd/../../dd'])(
    'refuses %s, which is outside the workspace',
    async (to) => {
      await expect(
        publishProducts(root, { from: 'dd/.build', to, files: ['P'] }),
      ).rejects.toThrow("isn't in the workspace");
    },
  );

  it('takes one configuration, and leaves none of the other behind', async () => {
    const products = {
      from: 'dd/.build',
      to: 'dd',
      files: ['out/{Configuration}/tool', '*-*/{configuration}/tool'],
    };
    await put('dd/.build/out/Debug/tool');
    await put('dd/.build/out/Release/tool');
    await put('dd/.build/arm64-apple/release/tool');
    expect(await publishProducts(root, products)).toBe(1);
    expect(await files(join(root, 'dd/out'))).toEqual(['Debug/tool']);
    expect(await publishProducts(root, products, 'release')).toBe(2);
    expect(await files(join(root, 'dd/out'))).toEqual(['Release/tool']);
    expect(await publishProducts(root, products, null)).toBe(0);
    expect(await files(join(root, 'dd/out'))).toEqual([]);
    expect(await read('dd/.build/out/Release/tool')).toBeDefined();
  });

  it('clears what a stopped copy left', async () => {
    await put('dd/.build/.products/new/P/One.app/half');
    await put('dd/.build/P/One.app/exe', 'new');
    await publish('P/*.app');
    expect(await files(join(root, 'dd'))).toEqual([
      '.build/P/One.app/exe',
      'P/One.app/exe',
    ]);
  });

  it.runIf(process.platform === 'darwin')(
    'keeps permissions, times and attributes, of folders too',
    async () => {
      await put('dd/.build/P/One.app/exe');
      const app = join(root, 'dd/.build/P/One.app');
      const attribute = (...args: string[]) =>
        execFileSync('/usr/bin/xattr', args, { encoding: 'utf8' }).trim();
      for (const path of [app, join(app, 'exe')])
        attribute('-w', 'com.example.note', 'kept', path);
      await chmod(join(app, 'exe'), 0o751);
      await utimes(join(app, 'exe'), 1e9, 1e9);
      await publish('P/*.app');
      const copied = join(root, 'dd/P/One.app');
      for (const path of [copied, join(copied, 'exe')])
        expect(attribute('-p', 'com.example.note', path)).toBe('kept');
      const { mode, mtimeMs } = await lstat(join(copied, 'exe'));
      expect([mode & 0o777, mtimeMs]).toEqual([0o751, 1e12]);
    },
  );
});

describe('names in a pattern', () => {
  const odd = ['a b', "it's", 'a[1]', 'a(b)', 'a+b', '{a}', '$HOME', 'a.b'];
  it.each([...odd, ...(process.platform === 'win32' ? [] : ['a*b', 'a?b'])])(
    'finds only %s',
    async (name) => {
      for (const other of ['a1', 'axb', 'aab', 'a', 'x']) await put(other);
      await put(name);
      expect(await matchingFiles(root, exact(name))).toEqual([name]);
    },
  );

  it.each(['', ' ', '.', '..', '../x', 'x/..', '/x', 'x/', 'x//y', '*/..'])(
    'finds nothing for %j',
    async (pattern) => {
      await put('x/y');
      expect(await matchingFiles(root, pattern)).toEqual([]);
    },
  );

  it('takes a * for any part of one name, and never goes through a link', async () => {
    for (const path of ['Debug-ios/A.app/x', 'Debug-tv/A.app/x', 'Debug/A.app'])
      await put(path);
    await symlink(join(root, 'Debug-ios'), join(root, 'Debug-link'));
    expect(
      (await matchingFiles(root, 'Debug-*/*.app')).map((path) =>
        path.replaceAll('\\', '/'),
      ),
    ).toEqual(['Debug-ios/A.app', 'Debug-tv/A.app']);
  });
});
