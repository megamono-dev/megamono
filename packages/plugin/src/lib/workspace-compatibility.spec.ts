import { createTreeWithEmptyWorkspace } from '@nx/devkit/testing';
import { satisfies } from 'semver';
import {
  ADOPTION_NODE_RANGE,
  nxWorkspaceCapabilities,
  parseVersionNumber,
} from './workspace-compatibility';

describe('workspace compatibility', () => {
  it.each([
    ['18.17.0', false],
    ['18.18.0', true],
    ['20.19.0', true],
    ['22.23.1', true],
    ['24.22.1', true],
    ['25.0.0', false],
    ['26.0.0', true],
    ['26.13.1', true],
    ['26.0.0-rc.1', false],
    ['27.0.0', false],
  ])('uses the published engine contract for Node %s', (node, supported) => {
    expect(satisfies(node, ADOPTION_NODE_RANGE)).toBe(supported);
  });

  it('parses exact and ranged dependency versions', () => {
    expect(parseVersionNumber('19.5.0')).toEqual({
      major: 19,
      minor: 5,
      patch: 0,
    });
    expect(parseVersionNumber('>=18.3 <20')).toEqual({
      major: 18,
      minor: 3,
      patch: 0,
    });
  });

  it.each([
    ['19.4.4', false],
    ['19.5.0', true],
    ['20.0.0', true],
  ])('gates target parallelism for Nx %s', (version, targetParallelism) => {
    const tree = createTreeWithEmptyWorkspace();
    tree.write(
      'package.json',
      JSON.stringify({ devDependencies: { nx: version } }),
    );

    expect(nxWorkspaceCapabilities(tree).targetParallelism).toBe(
      targetParallelism,
    );
  });
});
