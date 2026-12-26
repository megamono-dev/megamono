import type { ProjectGraph } from '@nx/devkit';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_MEGAMONO_CONFIG } from '../config';
import {
  hashArtifactBytes,
  readArtifactRegistryFromDisk,
  writeArtifactRegistryToDisk,
} from '../managed-artifacts';
import { refreshAgentsSections } from './refresh';
import { AGENTS_SECTIONS } from './sections';

describe('refreshing AGENTS.md after setup', () => {
  let root: string;
  const agents = () => readFileSync(join(root, 'AGENTS.md'), 'utf8');
  const graph = (nodes: Record<string, string>) => async () =>
    ({
      nodes: Object.fromEntries(
        Object.entries(nodes).map(([name, path]) => [
          name,
          {
            name,
            type: 'app',
            data: {
              root: path,
              projectType: 'application',
              tags: ['type:app', 'scope:acme', 'platform:rust'],
              targets: { build: {} },
            },
          },
        ]),
      ),
      dependencies: {},
    }) as unknown as ProjectGraph;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'megamono-agents-'));
    writeFileSync(
      join(root, 'megamono.json'),
      JSON.stringify({
        ...DEFAULT_MEGAMONO_CONFIG,
        adoption: { ...DEFAULT_MEGAMONO_CONFIG.adoption, modules: ['agents'] },
      }),
    );
    mkdirSync(join(root, '.megamono'));
    writeFileSync(
      join(root, 'AGENTS.md'),
      `# Ours\n\n${AGENTS_SECTIONS.map(({ startDelimiter, endDelimiter }) => `${startDelimiter}\nold\n${endDelimiter}`).join('\n\n')}\n`,
    );
    writeArtifactRegistryToDisk(root, {
      schemaVersion: 1,
      artifacts: AGENTS_SECTIONS.map(
        ({ id, startDelimiter, endDelimiter }) => ({
          id,
          module: 'agents',
          mode: 'managed-section' as const,
          target: 'AGENTS.md',
          sourceVersion: '0.1.0',
          templateHash: hashArtifactBytes('\nold\n'),
          installedHash: hashArtifactBytes('\nold\n'),
          state: 'managed' as const,
          ejectable: true,
          startDelimiter,
          endDelimiter,
        }),
      ),
    });
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it('adds projects that only appear once a plugin is installed', async () => {
    const load = graph({
      'acme-syncd': 'apps/syncd',
      linked: '.yalc/linked',
      installed: 'node_modules/installed',
    });
    await expect(refreshAgentsSections(root, load)).resolves.toBe(true);
    expect(agents()).toMatch(/^# Ours\n\n<!-- megamono instructions start -->/);
    expect(agents()).toContain('| acme-syncd | apps/syncd | app | rust |');
    expect(agents()).toContain('nx affected -t build`');
    expect(agents()).not.toMatch(/linked|installed/);

    for (const artifact of readArtifactRegistryFromDisk(root).artifacts) {
      const [, body] = agents().split(artifact.startDelimiter ?? '');
      expect(artifact.installedHash).toBe(
        hashArtifactBytes(body.split(artifact.endDelimiter ?? '')[0]),
      );
    }

    const source = agents();
    await expect(refreshAgentsSections(root, load)).resolves.toBe(false);
    expect(agents()).toBe(source);
  });

  it('leaves everything alone when the graph does not resolve', async () => {
    const source = agents();
    await expect(
      refreshAgentsSections(root, () => Promise.reject(new Error('broken'))),
    ).resolves.toBe(false);
    expect(agents()).toBe(source);
  });
});
