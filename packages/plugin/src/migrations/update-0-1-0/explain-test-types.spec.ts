import { addProjectConfiguration, logger, writeJson } from '@nx/devkit';
import { createTreeWithEmptyWorkspace } from '@nx/devkit/testing';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import semver = require('semver');
import explain from './explain-test-types';

const PACKAGE = join(__dirname, '../../..');

async function said(
  base: object,
  { typescript = '6.0.3', own = {} } = {},
): Promise<string[]> {
  const tree = createTreeWithEmptyWorkspace();
  writeJson(tree, 'package.json', { devDependencies: { typescript } });
  writeJson(tree, 'tsconfig.base.json', { compilerOptions: base });
  for (const [name, file, source] of [
    ['web-e2e', 'playwright.config.mts', ''],
    ['api-e2e', 'src/support/global-setup.ts', ''],
    ['mobile', 'src/test-setup.ts', 'const defineGlobal = (name, value) => {}'],
  ] as const) {
    const root = `apps/${name}`;
    addProjectConfiguration(tree, `acme-${name}`, { root });
    writeJson(tree, `${root}/tsconfig.json`, { compilerOptions: own });
    tree.write(`${root}/${file}`, source);
  }
  const before = tree.listChanges();
  const info = vi.spyOn(logger, 'info').mockImplementation(() => undefined);
  await explain(tree);
  const lines = info.mock.calls.map(([line]) => String(line));
  info.mockRestore();
  expect(tree.listChanges()).toEqual(before);
  return lines;
}

describe('the note about types in tests', () => {
  it('names each file and what to change, and changes nothing', async () => {
    const lines = await said({ strict: true });
    expect(lines).toHaveLength(3);
    for (const [path, change] of [
      ['apps/web-e2e/tsconfig.json', '`"types": ["node"]`'],
      ['apps/api-e2e/tsconfig.json', '`"types": ["jest", "node"]`'],
      ['apps/mobile/src/test-setup.ts', '`(name: string, value: unknown)`'],
    ])
      expect(
        lines.filter((line) => line.includes(path) && line.includes(change)),
      ).toHaveLength(1);
  });

  it('says nothing when typecheck passes already', async () => {
    expect(await said({ types: ['*'] })).toEqual([]);
    expect(await said({}, { typescript: '~5.9.3' })).toEqual([]);
    expect(await said({}, { own: { types: ['node'] } })).toEqual([]);
  });

  it('runs when a repository comes from an earlier prerelease', () => {
    const { version } = JSON.parse(
      readFileSync(join(PACKAGE, 'migrations.json'), 'utf8'),
    ).generators['0-1-0-explain-test-types'];
    for (const from of ['0.1.0-next.0', '0.1.0-next.1'])
      expect(semver.gt(version, from)).toBe(true);
  });
});
