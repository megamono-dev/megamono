import type { Tree } from '@nx/devkit';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { planAgentsMap, updatesAgentsMap } from './agents-map';

describe('the repository map, from a platform package', () => {
  let root: string;
  const tree = () => ({ root }) as Tree;
  const project = { name: 'edge', root: 'apps/edge' };

  const install = (exports: string, source = '') => {
    const plugin = join(root, 'node_modules/@megamono/plugin');
    mkdirSync(plugin, { recursive: true });
    writeFileSync(
      join(plugin, 'package.json'),
      `{"name":"@megamono/plugin","exports":${exports}}`,
    );
    writeFileSync(join(plugin, 'map.js'), source);
  };

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'megamono-agents-map-'));
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it('runs the generator alone when @megamono/plugin has no map', async () => {
    // An older version. pnpm's NODE_PATH would find this repository's own.
    install('{}');
    const callback = () => undefined;
    const options = { name: 'edge' };
    const generator = vi
      .fn<(tree: Tree, input: typeof options) => Promise<typeof callback>>()
      .mockResolvedValue(callback);
    await expect(updatesAgentsMap(generator)(tree(), options)).resolves.toBe(
      callback,
    );
    expect(generator).toHaveBeenCalledWith({ root }, options);
    await expect(planAgentsMap(tree(), project)).resolves.toBeUndefined();
  });

  it("uses the workspace's own @megamono/plugin", async () => {
    install(
      '{"./agents-map":"./map.js"}',
      `exports.updatesAgentsMap = (generator) => async (...input) => [
        'updated',
        await generator(...input),
      ];
      exports.planAgentsMap = async (tree, plan) => {
        tree.plan = plan;
      };`,
    );
    const workspace = tree();
    await expect(
      updatesAgentsMap(async () => 'generated')(workspace),
    ).resolves.toEqual(['updated', 'generated']);
    await planAgentsMap(workspace, project);
    expect(workspace).toHaveProperty('plan', { projects: [project] });
  });
});
