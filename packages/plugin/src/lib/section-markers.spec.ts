import { updateJson, writeJson, type Tree } from '@nx/devkit';
import { createTreeWithEmptyWorkspace } from '@nx/devkit/testing';
import { appGenerator } from '../generators/app/app';
import { workspaceInitGenerator } from '../generators/workspace-init/workspace-init';
import {
  extractManagedSection,
  readArtifactRegistry,
} from './managed-artifacts';
import { keepSectionMarkers } from './section-markers';

const CONFIG = 'eslint.config.mjs';
const ANSWERS = { yes: true, interactive: false, skipInstall: true };

/** A workspace whose root ESLint config only has Megamono's sections. */
async function workspace(): Promise<Tree> {
  const tree = createTreeWithEmptyWorkspace();
  tree.write('package-lock.json', '{}');
  updateJson(tree, 'package.json', (manifest) => ({
    ...manifest,
    name: 'acme',
    workspaces: ['apps/*', 'packages/*', 'libs/*'],
  }));
  // With this setup, Nx adds Playwright's output to the config's ignores.
  writeJson(tree, 'tsconfig.base.json', {
    compilerOptions: { composite: true, declaration: true },
  });
  writeJson(tree, 'tsconfig.json', {
    extends: './tsconfig.base.json',
    files: [],
    references: [],
  });
  tree.write(CONFIG, 'export default [\n];\n');
  await workspaceInitGenerator(tree, {
    only: 'lint',
    yes: true,
    interactive: false,
  });
  return tree;
}

/** What `megamono:check` compares with the hash that it recorded. */
const sections = (tree: Tree) =>
  readArtifactRegistry(tree)
    .artifacts.filter(({ id }) => id.startsWith('lint.eslint-'))
    .map(({ id, state, startDelimiter = '', endDelimiter = '' }) => [
      id,
      state,
      extractManagedSection(
        tree.read(CONFIG, 'utf8') ?? '',
        startDelimiter,
        endDelimiter,
      ),
    ]);

describe("the markers of Megamono's sections", () => {
  // Nx asks the package manager that started the tests, not the workspace's.
  beforeEach(() => {
    vi.stubEnv('npm_config_user_agent', 'npm/11.21.1');
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('are still there after Nx adds to the root ESLint config', async () => {
    const tree = await workspace();
    const before = sections(tree);
    expect(before).toEqual([
      ['lint.eslint-imports', 'managed', expect.stringContaining('import ')],
      ['lint.eslint-rules', 'managed', expect.stringContaining('createConfig')],
    ]);
    await appGenerator(tree, { type: 'web', ...ANSWERS });
    expect(tree.read(CONFIG, 'utf8')).toContain('test-output');
    expect(sections(tree)).toEqual(before);
  });

  it('only come back around text that is still the same', async () => {
    const tree = await workspace();
    const original = tree.read(CONFIG, 'utf8') ?? '';
    const restore = keepSectionMarkers(tree);
    const bare = original.replace(/^ *\/\/ megamono .*\n/gm, '');
    tree.write(CONFIG, bare);
    restore();
    expect(tree.read(CONFIG, 'utf8')).toBe(original);
    const changed = bare.replace('createConfig(', 'createConfig(other, ');
    tree.write(CONFIG, changed);
    restore();
    expect(tree.read(CONFIG, 'utf8')).toContain('createConfig(other, ');
    expect(tree.read(CONFIG, 'utf8')).not.toContain('eslint rules start');
    tree.delete(CONFIG);
    restore();
    expect(tree.exists(CONFIG)).toBe(false);
  });

  it("don't stop a generator when the registry can't be read", () => {
    const tree = createTreeWithEmptyWorkspace();
    tree.write('.megamono/artifacts.json', '{');
    expect(() => keepSectionMarkers(tree)()).not.toThrow();
  });
});
