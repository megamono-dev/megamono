import {
  addProjectConfiguration,
  logger,
  updateJson,
  writeJson,
  type Tree,
} from '@nx/devkit';
import { createTreeWithEmptyWorkspace } from '@nx/devkit/testing';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import semver = require('semver');
import explain from './explain-test-types';

const PACKAGE = join(__dirname, '../../..');
const PLAYWRIGHT = "const port = process.env['PORT'] || '4200';\n";
const JEST = 'const swcJestConfig = JSON.parse(\n';
const BASE = '../../tsconfig.base.json';

/** A site, an API and a mobile app, as an earlier prerelease made them. */
function repository(base: object = {}, typescript = '6.0.3'): Tree {
  const tree = createTreeWithEmptyWorkspace();
  writeJson(tree, 'package.json', { devDependencies: { typescript } });
  writeJson(tree, 'tsconfig.base.json', { compilerOptions: base });
  updateJson(tree, 'nx.json', (nx) => ({
    ...nx,
    plugins: [
      { plugin: '@nx/js/typescript', options: { typecheck: {} } },
      '@nx/eslint/plugin',
    ],
  }));
  for (const name of ['site-e2e', 'api-e2e', 'mobile']) {
    addProjectConfiguration(tree, `acme-${name}`, { root: `apps/${name}` });
    writeJson(tree, `apps/${name}/tsconfig.json`, {
      extends: BASE,
      include: ['src/**/*.ts'],
    });
  }
  tree.write('apps/site-e2e/playwright.config.mts', PLAYWRIGHT);
  tree.write('apps/api-e2e/jest.config.cjs', JEST);
  tree.write(
    'apps/mobile/src/test-setup.ts',
    'const defineGlobal = (name, value) => {};\n',
  );
  return tree;
}

async function said(tree: Tree): Promise<string[]> {
  const contents = () =>
    tree.listChanges().map(({ path, content }) => [path, String(content)]);
  const before = contents();
  const info = vi.spyOn(logger, 'info').mockImplementation(() => undefined);
  await explain(tree);
  const lines = info.mock.calls.map(([line]) => String(line));
  info.mockRestore();
  expect(contents()).toEqual(before);
  return lines.sort();
}

describe('the note about types in tests', () => {
  it('names each file and what to change, and changes nothing', async () => {
    const [api, site, mobile, ...more] = await said(repository());
    expect(more).toEqual([]);
    expect(api).toContain('`apps/api-e2e/tsconfig.json`');
    expect(api).toContain('`"types": ["jest", "node"]`');
    expect(site).toContain('`apps/site-e2e/tsconfig.json`');
    expect(site).toContain('`"types": ["node"]`');
    expect(mobile).toContain('`apps/mobile/src/test-setup.ts`');
    expect(mobile).toContain('`(name: string, value: unknown)`');
  });

  it('says nothing when the settings already have the types', async () => {
    const strict = false;
    expect(await said(repository({ strict, types: ['*'] }))).toEqual([]);
    expect(await said(repository({ strict, types: ['jest', 'node'] }))).toEqual(
      [],
    );
    expect(await said(repository({}, '~5.9.3'))).toEqual([]);
  });

  it('keeps the types that are set, with any version of TypeScript', async () => {
    const lines = await said(repository({ types: ['vite/client'] }, '~5.9.3'));
    expect(lines).toHaveLength(2);
    expect(lines[0]).toContain('`"types": ["vite/client", "jest", "node"]`');
    expect(lines[1]).toContain('`"types": ["vite/client", "node"]`');
  });

  it('is only about parameters where TypeScript refuses them', async () => {
    const mobile = async (base: object, typescript?: string) =>
      (await said(repository({ types: ['*'], ...base }, typescript))).length;
    expect(await mobile({})).toBe(1);
    expect(await mobile({ strict: true }, '~5.9.3')).toBe(1);
    expect(await mobile({}, '~5.9.3')).toBe(0);
    expect(await mobile({ strict: true, noImplicitAny: false })).toBe(0);
  });

  it('reads the config that includes the tests', async () => {
    const tree = repository({ strict: false });
    tree.delete('apps/site-e2e');
    // Nx writes these two in a repository without project references.
    writeJson(tree, 'apps/api-e2e/tsconfig.json', {
      extends: BASE,
      files: [],
      include: [],
      references: [{ path: './tsconfig.spec.json' }],
    });
    const spec = (types?: string[]) =>
      writeJson(tree, 'apps/api-e2e/tsconfig.spec.json', {
        extends: './tsconfig.json',
        compilerOptions: { types },
        include: ['src/**/*.ts'],
      });
    spec(['jest', 'node']);
    expect(await said(tree)).toEqual([]);
    spec();
    const [line, ...more] = await said(tree);
    expect(more).toEqual([]);
    expect(line).toContain('`apps/api-e2e/tsconfig.spec.json`');
  });

  it("leaves out other people's tests and settings it can't read", async () => {
    const tree = repository({ strict: false });
    tree.write('apps/site-e2e/playwright.config.mts', 'export default {};\n');
    tree.write('apps/api-e2e/jest.config.cjs', 'module.exports = {};\n');
    expect(await said(tree)).toEqual([]);

    const extended = repository();
    writeJson(extended, 'tsconfig.base.json', { extends: '@acme/tsconfig' });
    expect(await said(extended)).toEqual([]);
  });

  it('says nothing without a typecheck task', async () => {
    const tree = repository();
    for (const plugins of [
      [],
      [{ plugin: '@nx/js/typescript', options: { typecheck: false } }],
    ]) {
      updateJson(tree, 'nx.json', (nx) => ({ ...nx, plugins }));
      expect(await said(tree)).toEqual([]);
    }
  });

  it('runs when a repository comes from an earlier prerelease', () => {
    const { version } = JSON.parse(
      readFileSync(join(PACKAGE, 'migrations.json'), 'utf8'),
    ).generators['0-1-0-explain-test-types'];
    for (const from of ['0.1.0-next.0', '0.1.0-next.1'])
      expect(semver.gt(version, from)).toBe(true);
  });
});
