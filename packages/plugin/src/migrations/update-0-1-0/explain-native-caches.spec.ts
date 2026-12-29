import { logger, updateJson } from '@nx/devkit';
import { createTreeWithEmptyWorkspace } from '@nx/devkit/testing';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import semver = require('semver');
import explain from './explain-native-caches';

const PACKAGE = join(__dirname, '../../..');

async function said(plugins?: unknown[]): Promise<string[]> {
  const tree = createTreeWithEmptyWorkspace();
  if (plugins) updateJson(tree, 'nx.json', (nx) => ({ ...nx, plugins }));
  const before = tree.listChanges().length;
  const info = vi.spyOn(logger, 'info').mockImplementation(() => undefined);
  await explain(tree);
  expect(tree.listChanges()).toHaveLength(before);
  const lines = info.mock.calls.map(([line]) => String(line));
  info.mockRestore();
  return lines;
}

describe('the note about Apple and Rust caches', () => {
  it('explains each cache that the repository has, and changes nothing', async () => {
    const apple = await said([
      { plugin: '@megamono/nx-apple', options: { scope: 'acme' } },
    ]);
    expect(apple).toHaveLength(1);
    expect(apple[0]).toMatch(/first build of each Apple project .* once/);
    expect(apple[0]).toContain('delete `.nx/apple`');
    expect(apple[0]).not.toContain('more than one');
    expect(apple[0]).toContain('prints the setting to add to `project.json`');

    const rust = await said(['@megamono/nx-cargo']);
    expect(rust).toHaveLength(1);
    expect(rust[0]).toContain('cacheTest');

    expect(
      await said(['@megamono/nx-apple', '@megamono/nx-cargo']),
    ).toHaveLength(2);
  });

  it("names the folder of a repository that chose its own, and what's new in it", async () => {
    const [line] = await said([
      { plugin: '@megamono/nx-apple', options: { derivedDataPath: 'out' } },
    ]);
    expect(line).toContain('delete `out/Build`');
    expect(line).toMatch(/more than one Xcode project, .* own in `out`/);
  });

  it('names the folder of every entry for the plugin', async () => {
    const [line, ...more] = await said([
      { plugin: '@megamono/nx-apple', options: { derivedDataPath: 'out' } },
      { plugin: '@megamono/nx-apple', options: { derivedDataPath: 'qa/dd' } },
      '@megamono/nx-apple',
    ]);
    expect(more).toEqual([]);
    expect(line).toContain(
      'delete `out/Build`, `qa/dd/Build`, and `.nx/apple`',
    );
    expect(line).toContain('own in `out` or `qa/dd`');
  });

  it('says nothing to a repository without them', async () => {
    expect(await said()).toEqual([]);
    expect(await said(['@nx/js', { plugin: '@nx/vite/plugin' }])).toEqual([]);
  });

  it('names one command, which lists the old Apple entries', async () => {
    const [apple, rust] = await said([
      '@megamono/nx-apple',
      '@megamono/nx-cargo',
    ]);
    expect(apple).toContain('run `megamono cache prune --stale-outputs`.');
    expect(apple.match(/megamono [a-z]+/g)).toHaveLength(1);
    // It keeps every result that an Nx before 23.3 lists.
    expect(apple).not.toContain('--yes');
    expect(rust).not.toMatch(/megamono [a-z]/);
  });

  it('runs when a repository comes from an earlier prerelease', () => {
    const read = (path: string) =>
      JSON.parse(readFileSync(join(PACKAGE, path), 'utf8'));
    const { version } =
      read('migrations.json').generators['0-1-0-explain-native-caches'];
    for (const from of ['0.1.0-next.0', '0.1.0-next.1'])
      expect(semver.gt(version, from)).toBe(true);
    expect(semver.lte(version, read('package.json').version)).toBe(true);
  });
});
