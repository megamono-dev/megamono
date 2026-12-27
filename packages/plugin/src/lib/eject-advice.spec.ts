// @vitest-environment node
import { addProjectConfiguration, logger, updateJson } from '@nx/devkit';
import { createTreeWithEmptyWorkspace } from '@nx/devkit/testing';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { flushChanges } from 'nx/src/generators/tree';
import { workspaceInitGenerator } from '../generators/workspace-init/workspace-init';
import { DEFAULT_MEGAMONO_CONFIG } from './config';
import { runRepositoryHealth } from './health';
import {
  planManagedArtifactEjection,
  readArtifactRegistry,
  validateManagedArtifactRegistry,
  type ManagedArtifactEntry,
} from './managed-artifacts';
import { refreshManagedFiles } from './managed-upgrade';
import { guideFor } from './tidy-engine/decisions';
import type { TidyContext } from './tidy-engine/types';

// Nx reads the graph of the folder it runs in, which is this repository.
vi.mock('@nx/devkit', async (load) => ({
  ...(await load<typeof import('@nx/devkit')>()),
  createProjectGraphAsync: async () => ({ nodes: {}, dependencies: {} }),
}));

// What a repository needs around it before workspace-init runs has its own tests.
vi.mock('./workspace-init-preflight', async (load) => ({
  ...(await load<typeof import('./workspace-init-preflight')>()),
  assertWorkspaceInitPreflight: () => [],
  assessWorkspaceInitHostReadiness: () => undefined,
  collectWorkspaceInitHostState: async () => ({}),
}));

const INIT = {
  only: 'docs,agents,ci,release,lint,skills,health,inference',
  yes: true,
  interactive: false,
};

afterEach(() => vi.restoreAllMocks());

it('only suggests workspace-eject for files that it accepts', async () => {
  const warnings: string[] = [];
  vi.spyOn(logger, 'info').mockImplementation(() => undefined);
  vi.spyOn(logger, 'warn').mockImplementation((message) => {
    warnings.push(String(message));
  });
  const tree = createTreeWithEmptyWorkspace();
  addProjectConfiguration(tree, 'web', {
    root: 'apps/web',
    projectType: 'application',
    tags: ['visibility:internal', 'type:app', 'scope:acme', 'platform:web'],
    targets: {},
  });
  updateJson(tree, 'package.json', (manifest) => ({
    ...manifest,
    devDependencies: {
      ...manifest.devDependencies,
      '@megamono/plugin': '0.1.0',
    },
  }));
  await workspaceInitGenerator(tree, INIT);

  // Edit everything that Megamono keeps up to date.
  const { artifacts } = readArtifactRegistry(tree);
  const managed = artifacts.filter(({ mode }) => mode !== 'seeded');
  for (const { files, startDelimiter, target } of managed) {
    const path = files ? `${target}/${files[0]}` : target;
    const source = tree.read(path, 'utf8') ?? '';
    tree.write(
      path,
      startDelimiter
        ? source.replace(startDelimiter, `${startDelimiter}\n`)
        : `${source}\n`,
    );
  }
  const accepted = ({ id }: ManagedArtifactEntry) => {
    try {
      planManagedArtifactEjection(tree, id);
      return true;
    } catch {
      return false;
    }
  };
  expect(new Set(managed.map(accepted))).toEqual(new Set([true, false]));

  /** What each command says about each file. */
  const advice = new Map<string, Map<string, string>>();
  const say = (command: string, id: string, message: string) =>
    advice.set(command, (advice.get(command) ?? new Map()).set(id, message));

  const root = mkdtempSync(join(tmpdir(), 'megamono-eject-'));
  try {
    flushChanges(root, tree.listChanges());
    const context = { nx: 'npx nx', root, tree } as TidyContext;
    for (const finding of validateManagedArtifactRegistry(root)) {
      const id = /artifact (\S+) /.exec(finding.message)?.[1] ?? '';
      say('check', id, finding.message);
      const { next, command = '' } = guideFor({
        ...finding,
        source: 'check',
      }).decide({ ...finding, source: 'check' }, context);
      say('tidy', id, `${next} ${command}`);
    }
    const health = await runRepositoryHealth({
      workspaceRoot: root,
      graph: { nodes: {}, dependencies: {} },
      config: DEFAULT_MEGAMONO_CONFIG,
      documents: [],
      checks: ['spec-drift'],
    });
    for (const { fingerprint, recommendation } of health.findings) {
      const id = /^managed-artifact:modified:(.+)$/.exec(fingerprint)?.[1];
      if (id) say('health', id, recommendation ?? '');
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }

  const warned = (command: string) => {
    for (const message of warnings) {
      const named = /--artifact=([\w.-]+)\./.exec(message)?.[1];
      for (const { id, target } of managed)
        if (named ? named === id : message.includes(`${target} `))
          say(command, id, message);
    }
    warnings.length = 0;
  };
  warnings.length = 0;
  await refreshManagedFiles(tree);
  warned('migration');
  await workspaceInitGenerator(tree, INIT);
  warned('workspace-init');

  expect([...advice.keys()]).toEqual([
    'check',
    'tidy',
    'health',
    'migration',
    'workspace-init',
  ]);
  for (const artifact of managed)
    for (const [command, messages] of advice) {
      const message = messages.get(artifact.id);
      if (message === undefined) continue;
      expect([command, artifact.id, /eject/i.test(message), message]).toEqual([
        command,
        artifact.id,
        accepted(artifact),
        message,
      ]);
      if (!accepted(artifact)) expect(message).toMatch(/restore it from Git/i);
    }
  // Every file gets an answer from the check and tidy.
  for (const command of ['check', 'tidy'])
    expect([...(advice.get(command)?.keys() ?? [])].sort()).toEqual(
      managed.map(({ id }) => id).sort(),
    );
});
