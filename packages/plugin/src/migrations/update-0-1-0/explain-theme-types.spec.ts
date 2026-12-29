import {
  addProjectConfiguration,
  logger,
  updateJson,
  writeJson,
  type Tree,
} from '@nx/devkit';
import { createTreeWithEmptyWorkspace } from '@nx/devkit/testing';
import explain from './explain-theme-types';

const LIB = 'packages/theme/tsconfig.lib.json';
const SYSTEM = 'packages/theme/src/lib/system.ts';

/** The theme as 0.1.0-next.0 made it. */
function repository(own: object = {}, base: object = {}): Tree {
  const tree = createTreeWithEmptyWorkspace();
  updateJson(tree, 'nx.json', (nx) => ({
    ...nx,
    plugins: [{ plugin: '@nx/js/typescript', options: {} }],
  }));
  writeJson(tree, 'tsconfig.base.json', {
    compilerOptions: {
      module: 'nodenext',
      moduleResolution: 'nodenext',
      skipLibCheck: true,
      ...base,
    },
  });
  addProjectConfiguration(tree, 'acme-theme', { root: 'packages/theme' });
  writeJson(tree, LIB, {
    extends: '../../tsconfig.base.json',
    compilerOptions: { rootDir: 'src', outDir: 'dist', ...own },
    include: ['src/**/*.ts'],
  });
  tree.write(
    SYSTEM,
    "import { createSystem, defaultConfig, defineConfig } from '@chakra-ui/react';\n",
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
  return lines;
}

describe('the note about the shared theme', () => {
  it('names the file and the lines to paste, and changes nothing', async () => {
    const [note, ...more] = await said(repository());
    expect(more).toEqual([]);
    expect(note).toContain(`\`${LIB}\``);
    expect(note).toContain(
      '\n    "module": "ESNext",\n    "moduleResolution": "Bundler",\n',
    );
    expect(note).not.toContain('skipLibCheck');
  });

  it('says nothing once its lines are there', async () => {
    const own = { module: 'ESNext', moduleResolution: 'Bundler' };
    expect(await said(repository(own))).toEqual([]);
  });

  it('is about the settings, whoever edited the files', async () => {
    const edited = repository({ removeComments: true });
    edited.write(SYSTEM, `// Ours\n${edited.read(SYSTEM, 'utf8')}`);
    expect(await said(edited)).toHaveLength(1);
    // Without `moduleResolution`, `module` decides.
    const base = { moduleResolution: undefined };
    expect(await said(repository({}, base))).toHaveLength(1);
    expect(await said(repository({ module: 'commonjs' }, base))).toEqual([]);
    // These find Chakra UI's types.
    const older = { module: 'commonjs', moduleResolution: 'node10' };
    expect(await said(repository(older))).toEqual([]);
  });

  it('adds the setting that the base lacks', async () => {
    const [note] = await said(repository({}, { skipLibCheck: undefined }));
    expect(note).toContain('    "skipLibCheck": true,\n');
  });

  it("says nothing about a theme without Chakra UI, settings it can't read, or no typecheck", async () => {
    const other = repository();
    other.write(SYSTEM, 'export const tokens = {};\n');
    expect(await said(other)).toEqual([]);

    const extended = repository();
    writeJson(extended, 'tsconfig.base.json', { extends: '@acme/tsconfig' });
    expect(await said(extended)).toEqual([]);

    const unchecked = repository();
    updateJson(unchecked, 'nx.json', (nx) => ({ ...nx, plugins: [] }));
    expect(await said(unchecked)).toEqual([]);
  });
});
