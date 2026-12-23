import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FsTree } from 'nx/src/generators/tree';
import { blockedPath } from './blocked-path';

describe('blockedPath', () => {
  let root: string;
  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'megamono-blocked-path-')));
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it('allows a new file in a folder, a linked folder or nowhere yet', () => {
    mkdirSync(join(root, 'real'));
    symlinkSync(join(root, 'real'), join(root, 'linked'), 'junction');
    writeFileSync(join(root, 'real/there.md'), '');
    const tree = new FsTree(root, false);
    for (const path of ['real/a.md', 'linked/a.md', 'new/deep/a.md', 'a.md'])
      expect(blockedPath(tree, path)).toBeUndefined();
    expect(blockedPath(tree, `${'a'.repeat(255)}/a.md`)).toBeUndefined();
    // Whether to replace a file is up to the caller.
    expect(blockedPath(tree, 'real/there.md')).toBeUndefined();
  });

  it('finds a file or a broken link in the way, and names that are too long', () => {
    writeFileSync(join(root, 'file'), '');
    symlinkSync(join(root, 'gone'), join(root, 'broken'), 'junction');
    const tree = new FsTree(root, false);
    expect(blockedPath(tree, 'file/src/a.ts')).toBe(
      "file is in the way, and it isn't a folder",
    );
    expect(blockedPath(tree, 'broken/a.ts')).toBe(
      "broken is in the way, and it isn't a folder",
    );
    expect(blockedPath(tree, 'broken')).toBe(
      "broken is in the way, and it isn't a file",
    );
    expect(blockedPath(tree, `new/${'a'.repeat(256)}`)).toMatch(
      /would be 256 characters long, and the limit is 255$/,
    );
    if (process.platform !== 'win32')
      expect(blockedPath(tree, `${'a/'.repeat(2500)}b.md`)).toMatch(
        /^the path of b\.md would be \d+ characters long/,
      );
  });
});
