import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { ExecutorContext } from '@nx/devkit';
import docsRelayoutExecutor from '../executors/docs-relayout/docs-relayout';
import { refreshAgentsRules } from './agents/refresh';
import { AGENTS_SECTIONS } from './agents/sections';
import { DEFAULT_MEGAMONO_CONFIG, readMegamonoConfig } from './config';
import { generateDocsIndexes, validateRepositoryDocs } from './docs';
import type { DocsLayout } from './docs-layout';
import {
  applyDocsRelayout,
  docsLayoutDecisions,
  planDocsRelayout,
  setConfiguredLayout,
} from './docs-relayout';
import {
  hashArtifactBytes,
  writeArtifactRegistryToDisk,
} from './managed-artifacts';

interface DocumentOptions {
  readonly type?: 'spec' | 'plan' | 'decision';
  readonly project?: string;
  readonly extra?: string;
  readonly status?: string;
  readonly references?: readonly string[];
}

function record(id: string, body: string, options: DocumentOptions = {}) {
  const type = options.type ?? 'spec';
  const status =
    options.status ??
    { spec: 'accepted', plan: 'backlog', decision: 'accepted' }[type];
  return `---
id: ${id}
type: ${type}
status: ${status}
visibility: internal
projects: [${options.project ?? 'web'}]
topics: [docs]
summary: ${id}
date: 2026-08-23
supersedes: null
references: [${(options.references ?? []).join(', ')}]
external_references: []
${options.extra ?? ''}---

# ${id}

${body}
`;
}

describe('docs relayout', { timeout: 60_000 }, () => {
  let root: string;

  const git = (...args: string[]) =>
    execFileSync('git', args, { cwd: root, encoding: 'utf8' });
  const write = (path: string, content: string) => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  };
  const read = (path: string) => readFileSync(join(root, path), 'utf8');
  const commit = () => {
    git('add', '-A');
    git('commit', '-qm', 'step', '--allow-empty');
  };
  /** Every file and folder, so an empty folder left behind shows up too. */
  const snapshot = (directory = ''): Record<string, string> =>
    Object.fromEntries(
      readdirSync(join(root, directory), { withFileTypes: true })
        .filter(({ name }) => name !== '.git')
        .flatMap((entry) => {
          const path = directory ? `${directory}/${entry.name}` : entry.name;
          return entry.isDirectory()
            ? [[`${path}/`, ''], ...Object.entries(snapshot(path))]
            : [[path, read(path)]];
        }),
    );
  const config = () => readMegamonoConfig(root);
  const plan = async (to: DocsLayout) =>
    planDocsRelayout(root, await config(), { to });
  const relayout = (to: DocsLayout, yes = true) =>
    docsRelayoutExecutor({ to, yes }, { root } as ExecutorContext);
  const reindex = async () => {
    const { documents, diagnostics } = await validateRepositoryDocs(
      root,
      await config(),
    );
    expect(diagnostics).toEqual([]);
    await generateDocsIndexes(root, await config(), documents);
  };

  beforeEach(async () => {
    root = mkdtempSync(join(tmpdir(), 'megamono-relayout-'));
    git('init', '-q');
    git('config', 'user.email', 'test@example.com');
    git('config', 'user.name', 'Test');
    git('config', 'commit.gpgsign', 'false');
    // One line, so a rewrite of the whole file would show up as a change.
    write(
      'megamono.json',
      `${JSON.stringify({
        ...DEFAULT_MEGAMONO_CONFIG,
        docs: { ...DEFAULT_MEGAMONO_CONFIG.docs, layout: 'nested' },
      })}\n`,
    );
    write(
      'docs/specs/web/00-contract.md',
      record(
        'spec-web-0000',
        `[API](../api/00-contract.md#auth), [plan](<../../plans/web/20260823-ship it.md>) and [notes](01-my%20notes.md).

![Flow](images/flow.png)

\`\`\`md
[API](../api/00-contract.md)
\`\`\``,
        { references: ['spec-api-0000'] },
      ),
    );
    write(
      'docs/specs/web/01-my notes.md',
      record(
        'spec-web-0001',
        '[Back](./00-contract.md) [code](../../../src/a.ts)',
      ),
    );
    write('docs/specs/web/images/flow.png', 'not really a picture');
    write(
      'docs/specs/api/00-contract.md',
      record('spec-api-0000', '[Web](../web/00-contract.md)', {
        project: 'api',
      }),
    );
    write(
      'docs/plans/web/20260823-ship it.md',
      record(
        'plan-web-20260823-ship-it',
        '[Spec][s]\n\n[s]: ../../specs/web/00-contract.md',
        {
          type: 'plan',
        },
      ),
    );
    write(
      'docs/archives/plans/api/20260101-old.md',
      record(
        'plan-api-20260101-old',
        '[Spec](../../../specs/api/00-contract.md)',
        {
          type: 'plan',
          project: 'api',
          status: 'completed',
          extra: 'completed_at: 2026-01-02T00:00:00Z\n',
        },
      ),
    );
    write(
      'docs/decisions/20260823-http.md',
      record('decision-20260823-http', '[Spec](../specs/api/00-contract.md)', {
        type: 'decision',
      }),
    );
    write(
      'README.md',
      '# Repo\n\n[Web](docs/specs/web/00-contract.md#auth)\n\nRead `docs/specs/web/00-contract.md`.\n',
    );
    write('src/a.ts', '// See docs/specs/api/00-contract.md\n');
    await reindex();
    commit();
  });

  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it('previews every move and link, and writes nothing', async () => {
    const before = snapshot();
    expect(await relayout('flat', false)).toEqual({ success: true });
    expect(snapshot()).toEqual(before);
    expect(git('status', '--porcelain')).toBe('');
    const result = await plan('flat');
    expect(result.problems).toEqual([]);
    expect(result.moves.map(({ from, to }) => [from, to])).toEqual([
      [
        'docs/archives/plans/api/20260101-old.md',
        'docs/archives/plans/api-20260101-old.md',
      ],
      [
        'docs/plans/web/20260823-ship it.md',
        'docs/plans/web-20260823-ship it.md',
      ],
      ['docs/specs/api/00-contract.md', 'docs/specs/api-00-contract.md'],
      ['docs/specs/web/00-contract.md', 'docs/specs/web-00-contract.md'],
      ['docs/specs/web/01-my notes.md', 'docs/specs/web-01-my notes.md'],
    ]);
    expect(result.mentions).toEqual(['README.md:5', 'src/a.ts:1']);
    expect(result.notes.join()).toContain('images/flow.png');
  });

  it('goes flat and back with nothing left different', async () => {
    const before = snapshot();
    expect(await relayout('flat')).toEqual({ success: true });

    // Every move is staged as a rename, and nothing is left unstaged.
    const status = git('status', '--porcelain').trim().split('\n');
    expect(status.filter((line) => line.startsWith('R  '))).toHaveLength(5);
    expect(status.filter((line) => /^.[^ ]/.test(line))).toEqual([]);
    expect(read('docs/specs/web-00-contract.md')).toContain(
      '[API](api-00-contract.md#auth), [plan](<../plans/web-20260823-ship it.md>) and [notes](web-01-my%20notes.md).',
    );
    expect(read('docs/specs/web-00-contract.md')).toContain(
      '```md\n[API](../api/00-contract.md)\n```',
    );
    expect(read('docs/specs/web-00-contract.md')).toContain(
      '![Flow](web/images/flow.png)',
    );
    expect(read('docs/plans/web-20260823-ship it.md')).toContain(
      '[s]: ../specs/web-00-contract.md',
    );
    expect(read('docs/decisions/20260823-http.md')).toContain(
      '(../specs/api-00-contract.md)',
    );
    expect(read('docs/INDEX.md')).toContain('(specs/web-00-contract.md)');
    expect(read('README.md')).toContain('(docs/specs/web-00-contract.md#auth)');
    expect(existsSync(join(root, 'docs/specs/api'))).toBe(false);
    expect((await config()).docs.layout).toBe('flat');
    await reindex();
    commit();

    const flat = await plan('flat');
    expect([flat.moves, flat.edits, flat.config]).toEqual([[], [], undefined]);
    expect(await relayout('flat')).toEqual({ success: true });
    expect(git('status', '--porcelain')).toBe('');

    expect(await relayout('nested')).toEqual({ success: true });
    expect(snapshot()).toEqual(before);
    commit();
    expect(git('diff', 'HEAD~2', 'HEAD', '--stat')).toBe('');
    expect(
      git('log', '--follow', '--format=%s', 'docs/specs/api/00-contract.md')
        .trim()
        .split('\n'),
    ).toHaveLength(3);
  });

  it('updates the rules in AGENTS.md, and nothing else there', async () => {
    const [rules, map] = AGENTS_SECTIONS;
    write(
      'megamono.json',
      `${JSON.stringify({
        ...(await config()),
        adoption: {
          ...DEFAULT_MEGAMONO_CONFIG.adoption,
          modules: ['agents', 'docs'],
        },
      })}\n`,
    );
    write(
      'AGENTS.md',
      `# Ours\n\n${[rules, map].map(({ startDelimiter, endDelimiter }) => `${startDelimiter}\nold\n${endDelimiter}`).join('\n\n')}\n`,
    );
    mkdirSync(join(root, '.megamono'), { recursive: true });
    writeArtifactRegistryToDisk(root, {
      schemaVersion: 1,
      artifacts: [rules, map].map(({ id, startDelimiter, endDelimiter }) => ({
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
      })),
    });
    refreshAgentsRules(root);
    await reindex();
    commit();
    const before = snapshot();
    expect(read('AGENTS.md')).toContain('`docs/specs/<project>/NN-<slug>.md`');

    const good = await plan('flat');
    await expect(
      applyDocsRelayout(root, await config(), {
        ...good,
        edits: [{ path: 'missing/x.md', content: 'x', changes: [] }],
      }),
    ).rejects.toThrow('everything is back as it was');
    expect(snapshot()).toEqual(before);

    expect(await relayout('flat')).toEqual({ success: true });
    expect(read('AGENTS.md')).toContain('`docs/specs/<project>-NN-<slug>.md`');
    expect(read('AGENTS.md')).toContain(
      `${map.startDelimiter}\nold\n${map.endDelimiter}`,
    );
    expect(git('diff', '--name-only')).toBe('');
    commit();
    expect(await relayout('nested')).toEqual({ success: true });
    expect(snapshot()).toEqual(before);
  });

  it('refuses a tree with changes, tracked or not', async () => {
    write('scratch.txt', 'x');
    const before = snapshot();
    expect(await relayout('flat')).toEqual({ success: false });
    expect(await relayout('flat', false)).toEqual({ success: true });
    rmSync(join(root, 'scratch.txt'));
    write('src/a.ts', 'changed');
    expect(await relayout('flat')).toEqual({ success: false });
    write('scratch.txt', 'x');
    write('src/a.ts', before['src/a.ts']);
    expect(snapshot()).toEqual(before);
  });

  it('never replaces a file, or lets two files take one name', async () => {
    write('docs/specs/README.md', '# Specs\n');
    write('docs/specs/web/b/00-x.md', record('spec-web-0002', 'a'));
    write('docs/specs/web/b-00-x.md', record('spec-web-0003', 'b'));
    write(
      'docs/specs/web-00-contract.md',
      record('spec-shop-0000', 'c', { project: 'shop' }),
    );
    commit();
    const before = snapshot();
    const { problems } = await plan('flat');
    expect(problems.join('\n')).toContain(
      'docs/specs/web-00-contract.md already exists',
    );
    expect(problems.join('\n')).toContain(
      'would both become docs/specs/web-b-00-x.md',
    );
    expect(await relayout('flat')).toEqual({ success: false });
    expect(snapshot()).toEqual(before);
  });

  it('refuses a name that would stop being read as a document', async () => {
    const layout = setConfiguredLayout(read('megamono.json'), 'flat');
    rmSync(join(root, 'docs/specs'), { recursive: true });
    rmSync(join(root, 'docs/plans'), { recursive: true });
    rmSync(join(root, 'docs/archives/plans'), { recursive: true });
    write('megamono.json', layout);
    write('docs/specs/web-README.md', record('spec-web-0000', 'a'));
    commit();
    expect((await plan('nested')).problems.join()).toContain(
      "aren't read as documents",
    );
  });

  it('puts everything back when a step fails', async () => {
    const before = snapshot();
    const good = await plan('flat');
    await expect(
      applyDocsRelayout(root, await config(), {
        ...good,
        edits: [
          ...good.edits,
          { path: 'missing/folder/x.md', content: 'x', changes: [] },
        ],
      }),
    ).rejects.toThrow('everything is back as it was');
    expect(snapshot()).toEqual(before);
    expect(git('status', '--porcelain')).toBe('');

    await expect(
      applyDocsRelayout(root, await config(), {
        ...good,
        edits: [
          { path: 'docs/specs/web-00-contract.md', content: 'x', changes: [] },
        ],
      }),
    ).rejects.toThrow('everything is back as it was');
    expect(snapshot()).toEqual(before);
    expect(git('status', '--porcelain')).toBe('');
  });

  it('moves specs that were adopted in place or filed under the wrong project', async () => {
    write('docs/specs/0012-routing.md', record('spec-web-0012', 'a'));
    write('docs/specs/api/07-web.md', record('spec-web-0007', 'b'));
    commit();
    const nested = await plan('nested');
    expect(nested.config).toBeUndefined();
    expect(nested.moves.map(({ from, to }) => [from, to])).toEqual([
      ['docs/specs/0012-routing.md', 'docs/specs/web/0012-routing.md'],
      ['docs/specs/api/07-web.md', 'docs/specs/web/07-web.md'],
    ]);
    expect(await relayout('nested')).toEqual({ success: true });
    await reindex();
  });

  it('works from a workspace inside a larger repository', async () => {
    const outer = root;
    const nestedRoot = join(outer, 'sub');
    const content = snapshot();
    for (const name of readdirSync(outer))
      if (name !== '.git') rmSync(join(outer, name), { recursive: true });
    for (const [path, text] of Object.entries(content))
      if (!path.endsWith('/')) write(`sub/${path}`, text);
    write('README.md', '[Web](sub/docs/specs/web/00-contract.md)\n');
    commit();
    const before = snapshot();
    root = nestedRoot;
    expect(await relayout('flat')).toEqual({ success: true });
    root = outer;
    expect(read('README.md')).toBe(
      '[Web](sub/docs/specs/web-00-contract.md)\n',
    );
    expect(read('sub/docs/plans/web-20260823-ship it.md')).toContain(
      '[s]: ../specs/web-00-contract.md',
    );
    commit();
    root = nestedRoot;
    expect(await relayout('nested')).toEqual({ success: true });
    root = outer;
    expect(snapshot()).toEqual(before);
  });

  it('warns about links to folders that go away', async () => {
    write('NOTES.md', '[API specs](docs/specs/api/)\n');
    commit();
    expect((await plan('flat')).notes.join()).toContain(
      'NOTES.md (to docs/specs/api/)',
    );
  });

  it('only changes the layout in megamono.json', () => {
    const inline = '{ "docs": { "root": "docs" }, "platforms": ["node"] }\n';
    expect(setConfiguredLayout(inline, 'flat')).toBe(
      '{ "docs": { "root": "docs", "layout": "flat" }, "platforms": ["node"] }\n',
    );
    const long =
      '{\n\t"docs": {\n\t\t"root": "docs",\n\t\t"layout": "flat"\n\t},\n\t"platforms": ["node"]\n}\n';
    expect(setConfiguredLayout(long, 'nested')).toBe(
      long.replace('flat', 'nested'),
    );
    expect(setConfiguredLayout('{"version":1}', 'flat')).toBe(
      '{\n  "version": 1,\n  "docs": {\n    "layout": "flat"\n  }\n}\n',
    );
  });

  it('gives tidy a decision when the setting and the files disagree', async () => {
    const { documents } = await validateRepositoryDocs(root, await config());
    const current = await config();
    expect(docsLayoutDecisions(documents, current)).toEqual([]);
    const [decision] = docsLayoutDecisions(documents, {
      ...current,
      docs: { ...current.docs, layout: 'flat' },
    });
    expect(decision).toMatchObject({
      code: 'docs-layout-mismatch',
      target: 'megamono-docs:relayout --to=nested',
    });
    expect(decision.files).toHaveLength(5);
  });
});
