import { createTreeWithEmptyWorkspace } from '@nx/devkit/testing';
import { execFileSync } from 'node:child_process';
import {
  appendFile,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { format } from 'prettier';
import {
  ARTIFACT_REGISTRY_PATH,
  ArtifactRegistryError,
  computeDiskArtifactHash,
  extractManagedSection,
  hashManagedText,
  installedArtifactHash,
  usesCrlf,
  hashArtifactBytes,
  hashArtifactFileSet,
  hashArtifactSymlinkTarget,
  inspectManagedArtifacts,
  parseArtifactRegistry,
  readArtifactRegistry,
  readArtifactRegistryFromDisk,
  refreshDerivedArtifactHashes,
  renderArtifactRegistry,
  renderPrettierJson,
  upsertArtifactEntry,
  workspaceJsonLayout,
  validateManagedArtifactRegistry,
  writeArtifactRegistry,
  writeArtifactRegistryToDisk,
  type ManagedArtifactEntry,
} from './managed-artifacts';

const HASH = hashArtifactBytes('template');

function artifact(
  overrides: Partial<ManagedArtifactEntry> = {},
): ManagedArtifactEntry {
  return {
    id: 'ci.affected',
    module: 'ci',
    mode: 'managed',
    target: '.github/workflows/megamono-ci.yml',
    sourceVersion: '1.0.0',
    templateHash: HASH,
    installedHash: HASH,
    state: 'managed',
    ejectable: true,
    ...overrides,
  };
}

describe('managed artifacts', () => {
  it('writes registry JSON that the workspace Prettier configuration leaves unchanged', async () => {
    const registry = upsertArtifactEntry(
      upsertArtifactEntry(
        { schemaVersion: 1, artifacts: [] },
        artifact({
          id: 'skill.docs-placement',
          module: 'skills',
          target: '.agents/skills/docs-placement',
          files: ['SKILL.md', 'references/triggers.md'],
        }),
      ),
      artifact({
        id: 'skill.structure-review',
        module: 'skills',
        target: '.agents/skills/structure-review',
        files: [
          'SKILL.md',
          'references/a-considerably-longer-reference-name.md',
          'references/triggers.md',
        ],
      }),
    );
    for (const config of [
      {},
      { singleQuote: true },
      { printWidth: 120 },
      { tabWidth: 4 },
      { useTabs: true },
      { overrides: [{ files: '*.json', options: { printWidth: 40 } }] },
    ]) {
      const tree = createTreeWithEmptyWorkspace();
      tree.write('.prettierrc', JSON.stringify(config));
      writeArtifactRegistry(tree, registry);
      const rendered = tree.read(ARTIFACT_REGISTRY_PATH, 'utf8') ?? '';
      expect(
        await format(rendered, {
          ...config,
          overrides: undefined,
          ...((config as { overrides?: { options: object }[] }).overrides?.[0]
            ?.options ?? {}),
          parser: 'json',
        }),
      ).toBe(rendered);
      expect(parseArtifactRegistry(rendered)).toEqual(registry);
    }
    expect(
      workspaceJsonLayout((path) =>
        path === 'package.json'
          ? JSON.stringify({ prettier: { tabWidth: 3 } })
          : undefined,
      ),
    ).toEqual({ printWidth: 80, indent: '   ', tabWidth: 3 });
    const files: Record<string, string> = {
      'package.json': JSON.stringify({ prettier: { printWidth: 60 } }),
      '.prettierrc': 'printWidth: 100\n',
      '.prettierrc.yml': 'printWidth: 120\n',
    };
    // package.json#prettier wins, as in Prettier's own search order.
    expect(workspaceJsonLayout((path) => files[path]).printWidth).toBe(60);
    delete files['package.json'];
    // `.prettierrc` may be YAML.
    expect(workspaceJsonLayout((path) => files[path]).printWidth).toBe(100);
    delete files['.prettierrc'];
    expect(workspaceJsonLayout((path) => files[path])).toEqual({
      printWidth: 120,
      indent: '  ',
      tabWidth: 2,
    });
    expect(renderPrettierJson({ empty: [], nested: {} })).toBe(
      '{\n  "empty": [],\n  "nested": {}\n}\n',
    );
  });

  it('renders a strict, stable, ID-sorted registry', () => {
    const registry = upsertArtifactEntry(
      upsertArtifactEntry(
        { schemaVersion: 1, artifacts: [] },
        artifact({ id: 'health.workflow', module: 'health' }),
      ),
      artifact(),
    );
    const rendered = renderArtifactRegistry(registry);

    expect(rendered.endsWith('\n')).toBe(true);
    expect(
      parseArtifactRegistry(rendered).artifacts.map(({ id }) => id),
    ).toEqual(['ci.affected', 'health.workflow']);
    expect(() =>
      parseArtifactRegistry(
        JSON.stringify({
          schemaVersion: 1,
          artifacts: [artifact({ target: '../outside' })],
        }),
      ),
    ).toThrow(ArtifactRegistryError);
    expect(() =>
      parseArtifactRegistry(
        JSON.stringify({
          schemaVersion: 1,
          artifacts: [artifact({ target: ARTIFACT_REGISTRY_PATH })],
        }),
      ),
    ).toThrow(/cannot own itself/);
    expect(() =>
      parseArtifactRegistry(
        JSON.stringify({
          schemaVersion: 1,
          artifacts: [
            artifact({
              id: 'playstack.content',
              target: 'playstack.artifacts.json',
            }),
          ],
        }),
      ),
    ).toThrow(/Playstack-owned/);
  });

  it('requires exact section delimiters and sorted explicit file sets', () => {
    expect(() =>
      parseArtifactRegistry(
        JSON.stringify({
          schemaVersion: 1,
          artifacts: [artifact({ mode: 'managed-section' })],
        }),
      ),
    ).toThrow(/distinct startDelimiter/);
    expect(() =>
      parseArtifactRegistry(
        JSON.stringify({
          schemaVersion: 1,
          artifacts: [
            artifact({
              id: 'skill.test',
              module: 'skills',
              target: '.agents/skills/test',
              files: ['SKILL.md', 'references/a.md'],
            }),
          ],
        }),
      ),
    ).not.toThrow();
    expect(() =>
      parseArtifactRegistry(
        JSON.stringify({
          schemaVersion: 1,
          artifacts: [artifact({ files: ['z.md', 'a.md'] })],
        }),
      ),
    ).toThrow(/lexical order/);
  });

  it('hashes exact bytes, normalized symlinks, sections, and sorted file sets', () => {
    expect(hashArtifactBytes('a')).not.toBe(hashArtifactBytes('a\n'));
    expect(hashArtifactSymlinkTarget('docs/../AGENTS.md')).toBe(
      hashArtifactSymlinkTarget('AGENTS.md'),
    );
    expect(hashArtifactFileSet({ 'b.md': 'two', 'a.md': 'one' })).toBe(
      hashArtifactFileSet({ 'a.md': 'one', 'b.md': 'two' }),
    );
    expect(
      extractManagedSection('before<start>body<end>after', '<start>', '<end>'),
    ).toBe('body');
    expect(
      extractManagedSection(
        '<start>one<end><start>two<end>',
        '<start>',
        '<end>',
      ),
    ).toBeUndefined();
  });

  it('reads and writes registries through an Nx tree', () => {
    const tree = createTreeWithEmptyWorkspace();
    expect(readArtifactRegistry(tree)).toEqual({
      schemaVersion: 1,
      artifacts: [],
    });
    writeArtifactRegistry(tree, {
      schemaVersion: 1,
      artifacts: [artifact()],
    });
    expect(readArtifactRegistry(tree).artifacts[0].id).toBe('ci.affected');
  });

  it('inspects files, symlinks, sections, and explicit file sets on disk', async () => {
    const root = await mkdtemp(join(tmpdir(), 'megamono-artifacts-'));
    try {
      await mkdir(join(root, 'skills', 'review'), { recursive: true });
      await writeFile(join(root, 'managed.txt'), 'managed');
      await writeFile(
        join(root, 'section.md'),
        'before\n<!-- start -->owned\n<!-- end -->\nafter\n',
      );
      await writeFile(join(root, 'skills', 'review', 'SKILL.md'), 'skill');
      await writeFile(join(root, 'target.md'), 'target');
      await symlink('target.md', join(root, 'pointer.md'));
      const entries: ManagedArtifactEntry[] = [
        artifact({
          id: 'agents.claude-pointer',
          module: 'agents',
          target: 'pointer.md',
          installedHash: hashArtifactSymlinkTarget('target.md'),
        }),
        artifact({
          id: 'agents.instructions',
          module: 'agents',
          mode: 'managed-section',
          target: 'section.md',
          startDelimiter: '<!-- start -->',
          endDelimiter: '<!-- end -->',
          installedHash: hashArtifactBytes('owned\n'),
        }),
        artifact({
          id: 'ci.affected',
          target: 'managed.txt',
          installedHash: hashArtifactBytes('managed'),
        }),
        artifact({
          id: 'skill.review',
          module: 'skills',
          target: 'skills/review',
          files: ['SKILL.md'],
          installedHash: hashArtifactFileSet({ 'SKILL.md': 'skill' }),
        }),
      ];

      expect(
        entries.map((entry) => computeDiskArtifactHash(root, entry)),
      ).toEqual(entries.map(({ installedHash }) => installedHash));
      expect(
        inspectManagedArtifacts(root, {
          schemaVersion: 1,
          artifacts: entries,
        }).map(({ state }) => state),
      ).toEqual(['current', 'current', 'current', 'current']);
      // Git can check a shared file out with CRLF; that isn't an edit.
      for (const [body, state] of [
        ['owned', 'current'],
        ['edited', 'modified'],
      ]) {
        await writeFile(
          join(root, 'section.md'),
          `before\r\n<!-- start -->${body}\r\n<!-- end -->\r\nafter\r\n`,
        );
        expect(
          inspectManagedArtifacts(root, {
            schemaVersion: 1,
            artifacts: [entries[1]],
          })[0].state,
        ).toBe(state);
      }
      await writeFile(join(root, 'managed.txt'), 'repository edit');
      expect(
        inspectManagedArtifacts(root, {
          schemaVersion: 1,
          artifacts: [entries[2]],
        })[0].state,
      ).toBe('modified');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('refreshes hashes after regenerating active derived artifacts', async () => {
    const root = await mkdtemp(join(tmpdir(), 'megamono-derived-artifacts-'));
    try {
      await mkdir(join(root, '.megamono'), { recursive: true });
      await mkdir(join(root, 'docs', 'archives'), { recursive: true });
      await writeFile(join(root, 'docs', 'INDEX.md'), 'old index\n');
      await writeFile(
        join(root, 'docs', 'archives', 'INDEX.md'),
        'old archive index\n',
      );
      const oldHash = hashArtifactBytes('old index\n');
      writeArtifactRegistryToDisk(root, {
        schemaVersion: 1,
        artifacts: [
          artifact({
            id: 'docs.archive-index',
            module: 'docs',
            mode: 'derived',
            state: 'derived',
            target: 'docs/archives/INDEX.md',
            templateHash: hashArtifactBytes('old archive index\n'),
            installedHash: hashArtifactBytes('old archive index\n'),
            ejectable: false,
          }),
          artifact({
            id: 'docs.index',
            module: 'docs',
            mode: 'derived',
            state: 'derived',
            target: 'docs/INDEX.md',
            templateHash: oldHash,
            installedHash: oldHash,
            ejectable: false,
          }),
        ],
      });
      await writeFile(join(root, 'docs', 'INDEX.md'), 'new index\n');
      await writeFile(
        join(root, 'docs', 'archives', 'INDEX.md'),
        'new archive index\n',
      );

      refreshDerivedArtifactHashes(root, ['docs.index', 'docs.archive-index']);

      const registry = readArtifactRegistryFromDisk(root);
      expect(
        registry.artifacts.map(({ templateHash, installedHash }) => ({
          templateHash,
          installedHash,
        })),
      ).toEqual([
        {
          templateHash: hashArtifactBytes('new archive index\n'),
          installedHash: hashArtifactBytes('new archive index\n'),
        },
        {
          templateHash: hashArtifactBytes('new index\n'),
          installedHash: hashArtifactBytes('new index\n'),
        },
      ]);
      expect(
        inspectManagedArtifacts(root, registry).map(({ state }) => state),
      ).toEqual(['current', 'current']);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  describe('on a checkout with CRLF line endings', () => {
    const WORKFLOW = '.github/workflows/megamono-ci.yml';
    const SKILL = '.agents/skills/docs-placement';
    const git = (root: string, ...args: string[]) =>
      execFileSync('git', args, { cwd: root, encoding: 'utf8' });

    /** Commits LF files, then checks them out again the way Windows does. */
    async function checkout(attributes: string | undefined, use: Use) {
      const root = await mkdtemp(join(tmpdir(), 'megamono-crlf-'));
      try {
        const files: Record<string, string> = {
          [WORKFLOW]: 'name: CI\non: push\n',
          [`${SKILL}/SKILL.md`]: '# Skill\n\nUse it.\n',
          [`${SKILL}/references/triggers.md`]: '- One\n- Two\n',
          'docs/INDEX.md': '# Index\n\n- A\n',
          'AGENTS.md': 'Ours.\n<start>\nTheirs.\n<end>\n',
          ...(attributes ? { '.gitattributes': attributes } : {}),
        };
        const entry = (content: string, overrides: object) => {
          const hash = hashArtifactBytes(content);
          return artifact({
            templateHash: hash,
            installedHash: hash,
            ...overrides,
          });
        };
        const skill = hashArtifactFileSet({
          'SKILL.md': files[`${SKILL}/SKILL.md`],
          'references/triggers.md': files[`${SKILL}/references/triggers.md`],
        });
        files[ARTIFACT_REGISTRY_PATH] = renderArtifactRegistry({
          schemaVersion: 1,
          artifacts: [
            entry('\nTheirs.\n', {
              id: 'agents.map',
              module: 'agents',
              mode: 'managed-section',
              target: 'AGENTS.md',
              startDelimiter: '<start>',
              endDelimiter: '<end>',
            }),
            entry(files[WORKFLOW], {}),
            entry(files['docs/INDEX.md'], {
              id: 'docs.index',
              module: 'docs',
              mode: 'derived',
              state: 'derived',
              target: 'docs/INDEX.md',
              ejectable: false,
            }),
            artifact({
              id: 'skill.docs-placement',
              module: 'skills',
              target: SKILL,
              files: ['SKILL.md', 'references/triggers.md'],
              templateHash: skill,
              installedHash: skill,
            }),
          ],
        });
        for (const [path, content] of Object.entries(files)) {
          await mkdir(dirname(join(root, path)), { recursive: true });
          await writeFile(join(root, path), content);
        }
        git(root, 'init', '--quiet');
        git(root, 'config', 'core.autocrlf', 'false');
        git(root, 'add', '-A');
        git(
          root,
          '-c',
          'user.name=Megamono',
          '-c',
          'user.email=megamono@example.com',
          'commit',
          '--quiet',
          '--no-verify',
          '--no-gpg-sign',
          '-m',
          'Start',
        );
        if (!attributes) git(root, 'config', 'core.autocrlf', 'true');
        for (const path of Object.keys(files)) await rm(join(root, path));
        git(root, 'checkout', '--quiet', '--', '.');
        for (const path of [WORKFLOW, `${SKILL}/SKILL.md`, 'AGENTS.md'])
          expect(usesCrlf(await readFile(join(root, path), 'utf8'))).toBe(true);
        await use(root);
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    }
    type Use = (root: string) => Promise<void>;

    it.each([
      ['core.autocrlf=true', undefined],
      ['eol=crlf', '* text eol=crlf\n'],
    ])('accepts unedited files with %s', async (_, attributes) => {
      await checkout(attributes, async (root) => {
        expect(validateManagedArtifactRegistry(root)).toEqual([]);
        const registry = readArtifactRegistryFromDisk(root);
        refreshDerivedArtifactHashes(root, ['docs.index']);
        expect(readArtifactRegistryFromDisk(root)).toEqual(registry);
      });
    });

    it.each([
      ['a file', WORKFLOW],
      ['a skill', `${SKILL}/references/triggers.md`],
      ['a generated index', 'docs/INDEX.md'],
    ])('still finds an edit to %s', async (_, path) => {
      await checkout(undefined, async (root) => {
        await appendFile(join(root, path), 'Mine.\r\n');
        expect(validateManagedArtifactRegistry(root)).toEqual([
          expect.objectContaining({ code: 'managed-artifact-modified' }),
        ]);
      });
    });

    it('still finds an edit inside a section, and ignores one outside it', async () => {
      await checkout(undefined, async (root) => {
        const path = join(root, 'AGENTS.md');
        await appendFile(path, 'Mine.\r\n');
        expect(validateManagedArtifactRegistry(root)).toEqual([]);
        const source = await readFile(path, 'utf8');
        await writeFile(path, source.replace('Theirs.', 'Theirs, edited.'));
        expect(validateManagedArtifactRegistry(root)).toEqual([
          expect.objectContaining({ code: 'managed-artifact-modified' }),
        ]);
      });
    });

    it('accepts a hash that was recorded from CRLF bytes', () => {
      const bytes = Buffer.from('name: CI\r\n');
      const hash = hashArtifactBytes(bytes);
      const entry = artifact({ installedHash: hash });
      expect(installedArtifactHash(entry, () => bytes)).toBe(hash);
      expect(installedArtifactHash(entry, () => Buffer.from('no\r\n'))).toBe(
        hashArtifactBytes('no\n'),
      );
    });

    it('hashes a file that is not text byte for byte', () => {
      const bytes = Buffer.from('a\0b\r\n');
      expect(hashManagedText(bytes)).toBe(hashArtifactBytes(bytes));
    });
  });

  it('validates active managed artifacts while ignoring seeded and ejected drift', async () => {
    const root = await mkdtemp(join(tmpdir(), 'megamono-artifact-check-'));
    try {
      await mkdir(join(root, '.megamono'), { recursive: true });
      await writeFile(join(root, 'managed.txt'), 'repository edit');
      await writeFile(join(root, 'seeded.txt'), 'repository edit');
      await writeFile(join(root, 'ejected.txt'), 'repository edit');
      await writeFile(
        join(root, '.megamono', 'artifacts.json'),
        renderArtifactRegistry({
          schemaVersion: 1,
          artifacts: [
            artifact({ target: 'managed.txt' }),
            artifact({
              id: 'docs.design',
              module: 'docs',
              mode: 'seeded',
              target: 'seeded.txt',
              state: 'seeded',
              ejectable: false,
            }),
            artifact({
              id: 'health.workflow',
              module: 'health',
              target: 'ejected.txt',
              state: 'ejected',
            }),
          ],
        }),
      );

      expect(validateManagedArtifactRegistry(root)).toEqual([
        expect.objectContaining({
          code: 'managed-artifact-modified',
          path: 'managed.txt',
        }),
      ]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
