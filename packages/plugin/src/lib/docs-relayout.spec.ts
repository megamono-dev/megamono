import { execFileSync, spawn } from 'node:child_process';
import {
  appendFileSync,
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { logger, type ExecutorContext } from '@nx/devkit';
import docsRelayoutExecutor, {
  renderRelayoutPlan,
} from '../executors/docs-relayout/docs-relayout';
import type { DocsRelayoutExecutorSchema } from '../executors/docs-relayout/schema';
import { renderAgentsRules } from './agents/refresh';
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
  readArtifactRegistryFromDisk,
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
  /**
   * Every file, folder and symlink with its permissions, so an empty folder left
   * behind shows up too.
   */
  const snapshot = (directory = ''): Record<string, string> =>
    Object.fromEntries(
      readdirSync(join(root, directory), { withFileTypes: true })
        .filter(({ name }) => name !== '.git')
        .flatMap((entry) => {
          const path = directory ? `${directory}/${entry.name}` : entry.name;
          if (entry.isSymbolicLink())
            return [[path, `-> ${readlinkSync(join(root, path))}`]];
          const mode = (lstatSync(join(root, path)).mode & 0o7777).toString(8);
          return entry.isDirectory()
            ? [[`${path}/`, mode], ...Object.entries(snapshot(path))]
            : [
                [
                  path,
                  `${mode} ${readFileSync(join(root, path)).toString('latin1')}`,
                ],
              ];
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

  /** Adopts `agents`, with registered sections in AGENTS.md. */
  const addAgents = async () => {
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
    const current = renderAgentsRules(root);
    if (!current) throw new Error('The rules should have changed.');
    write('AGENTS.md', current.source);
    writeArtifactRegistryToDisk(root, current.registry);
    await reindex();
    commit();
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
    const [, map] = AGENTS_SECTIONS;
    await addAgents();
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
    const source = read('src/a.ts');
    const before = snapshot();
    expect(await relayout('flat')).toEqual({ success: false });
    expect(await relayout('flat', false)).toEqual({ success: true });
    rmSync(join(root, 'scratch.txt'));
    write('src/a.ts', 'changed');
    expect(await relayout('flat')).toEqual({ success: false });
    write('scratch.txt', 'x');
    write('src/a.ts', source);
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

  describe('when a step fails', { timeout: 180_000 }, () => {
    /** The files, what Git has staged, its flags, and leftovers in .git. */
    const everything = () => ({
      files: snapshot(),
      index: git('ls-files', '-s', '-v'),
      status: git('status', '--porcelain', '--ignored'),
      copies: readdirSync(join(root, '.git')).filter((name) =>
        name.startsWith('megamono-relayout-'),
      ),
    });
    const ignore = (...paths: string[]) => {
      write('.gitignore', `${paths.join('\n')}\n`);
      git('rm', '-q', '--cached', '--', ...paths);
      commit();
    };

    it.each<[string, () => void, string]>([
      ['tracked', () => undefined, 'AGENTS.md'],
      [
        'ignored',
        () => {
          ignore(
            'AGENTS.md',
            '.megamono/artifacts.json',
            'docs/archives/INDEX.md',
          );
          chmodSync(join(root, 'AGENTS.md'), 0o600);
        },
        'AGENTS.md',
      ],
      [
        'a symlink',
        () => {
          git('mv', 'AGENTS.md', 'CLAUDE.md');
          symlinkSync('CLAUDE.md', join(root, 'AGENTS.md'));
          commit();
        },
        'CLAUDE.md',
      ],
      [
        'missing',
        () => {
          git('rm', '-q', 'AGENTS.md');
          commit();
        },
        '',
      ],
      [
        'tracked, next to hidden edits',
        () => {
          write('notes.txt', 'one\n');
          commit();
          git('update-index', '--assume-unchanged', 'src/a.ts');
          git('update-index', '--skip-worktree', 'notes.txt');
          appendFileSync(join(root, 'src/a.ts'), '// mine\n');
          appendFileSync(join(root, 'notes.txt'), 'mine\n');
        },
        'AGENTS.md',
      ],
    ])(
      'puts everything back after any step with AGENTS.md %s',
      async (variant, arrange, rulesFile) => {
        await addAgents();
        arrange();
        const before = everything();
        const flat = await plan('flat');
        expect(flat.problems).toEqual([]);

        let last = 0;
        const steps: string[] = [];
        for (let failing = 0; failing <= last; failing += 1) {
          let step = 0;
          const run = applyDocsRelayout(root, await config(), flat, {
            afterStep: (name) => {
              if (failing === 0) steps[step] = name;
              // The first run finds how many steps there are.
              if (failing > 0 ? step === failing - 1 : name === 'count renames')
                throw new Error(`stopped after ${name}`);
              step += 1;
            },
          });
          await expect(run).rejects.toThrow(
            /^The move failed, so everything is back as it was: stopped after /,
          );
          expect(everything()).toEqual(before);
          last = steps.length;
        }
        expect(steps.includes('write AGENTS.md')).toBe(rulesFile !== '');
        expect(steps.filter((name) => name.startsWith('move '))).toHaveLength(
          5,
        );

        // Then it works, and nothing it wrote is left out of the commit.
        await applyDocsRelayout(root, await config(), flat);
        expect(everything().copies).toEqual([]);
        expect(git('diff', '--name-only')).toBe('');
        if (rulesFile)
          expect(read(rulesFile)).toContain(
            '`docs/specs/<project>-NN-<slug>.md`',
          );
        if (variant === 'a symlink')
          expect(git('diff', '--cached', '--name-only')).toContain('CLAUDE.md');
      },
    );

    it('puts everything back when Git refuses to stage', async () => {
      await addAgents();
      write('.git/info/attributes', 'docs/INDEX.md filter=picky\n');
      git(
        'config',
        'filter.picky.clean',
        `f() { text=$(cat); case "$text" in *specs/web-00*) exit 1;; esac; printf '%s\\n' "$text"; }; f`,
      );
      git('config', 'filter.picky.required', 'true');
      const before = everything();
      await expect(
        applyDocsRelayout(root, await config(), await plan('flat')),
      ).rejects.toThrow(/everything is back as it was[^]*picky/);
      expect(everything()).toEqual(before);
    });

    it('names what it could not put back, and keeps the copy', async () => {
      const original = read('docs/specs/web/00-contract.md');
      const failure = await applyDocsRelayout(
        root,
        await config(),
        await plan('flat'),
        {
          afterStep: (name) => {
            if (name !== 'stage') return;
            // Another program puts a folder where the file was.
            write('docs/specs/web/00-contract.md/theirs.txt', 'keep me');
            throw new Error('stopped');
          },
        },
      ).catch((error: Error) => error.message);
      expect(failure).not.toContain('everything is back');
      expect(failure).toContain('- docs/specs/web/00-contract.md: ');
      expect(read('docs/specs/web/00-contract.md/theirs.txt')).toBe('keep me');
      const [copy] = everything().copies;
      expect(failure).toContain(copy);
      expect(read(`.git/${copy}/files/docs/specs/web/00-contract.md`)).toBe(
        original,
      );
      expect(read('docs/specs/api/00-contract.md')).toContain('spec-api-0000');
    });
  });

  describe('when a run is interrupted', { timeout: 180_000 }, () => {
    /** Applies a move in its own process, and does `action` after one step. */
    const script = join(tmpdir(), `megamono-relayout-run-${process.pid}.cjs`);
    beforeAll(() =>
      writeFileSync(
        script,
        `
require(${JSON.stringify(require.resolve('@swc-node/register'))});
const { applyDocsRelayout, planDocsRelayout } = require(${JSON.stringify(join(__dirname, 'docs-relayout.ts'))});
const { readMegamonoConfig } = require(${JSON.stringify(join(__dirname, 'config.ts'))});
const [root, to, at, action] = process.argv.slice(2);
const pause = (time) => new Promise((resolve) => setTimeout(resolve, time));
const actions = {
  kill: async () => process.kill(process.pid, 'SIGKILL'),
  interrupt: async () => {
    // Nx passes on a Ctrl-C that the terminal has already sent.
    process.kill(process.pid, 'SIGINT');
    process.kill(process.pid, 'SIGTERM');
    await pause(50);
  },
  'interrupt twice': async () => {
    process.kill(process.pid, 'SIGINT');
    await pause(1100);
    process.kill(process.pid, 'SIGINT');
    await pause(5000);
  },
  wait: async () => {
    console.log('waiting');
    await new Promise((resolve) => process.stdin.once('data', resolve));
    process.stdin.destroy();
  },
};
(async () => {
  const config = await readMegamonoConfig(root);
  const plan = await planDocsRelayout(root, config, { to });
  await applyDocsRelayout(root, config, plan, {
    afterStep: (name) => (name.startsWith(at) ? actions[action]() : undefined),
  });
})().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
`,
      ),
    );
    afterAll(() => rmSync(script, { force: true }));

    const start = (at: string, action: string, to: DocsLayout = 'flat') => {
      const child = spawn(process.execPath, [script, root, to, at, action], {
        env: { ...process.env, TS_NODE_PROJECT: tsconfig },
      });
      let output = '';
      const waiting = new Promise<void>((resolve) =>
        child.stdout.on('data', (chunk) => {
          output += chunk;
          if (output.includes('waiting')) resolve();
        }),
      );
      child.stderr.on('data', (chunk) => (output += chunk));
      const ended = new Promise<{
        code: number | null;
        signal: string | null;
        output: string;
      }>((resolve) =>
        child.on('close', (code, signal) => resolve({ code, signal, output })),
      );
      return { child, waiting, ended };
    };
    const tsconfig = join(__dirname, '../../tsconfig.lib.json');
    const gitDirectory = () => git('rev-parse', '--absolute-git-dir').trim();
    const copies = () =>
      readdirSync(gitDirectory()).filter((name) =>
        name.startsWith('megamono-relayout-'),
      );
    /** What a run printed, and whether it succeeded. */
    const run = async (options: DocsRelayoutExecutorSchema) => {
      const lines: string[] = [];
      const spies = (['info', 'warn', 'error'] as const).map((level) =>
        vi
          .spyOn(logger, level)
          .mockImplementation((line?: unknown) => void lines.push(`${line}`)),
      );
      try {
        const { success } = await docsRelayoutExecutor(options, {
          root,
        } as ExecutorContext);
        return { success, output: lines.join('\n') };
      } finally {
        for (const spy of spies) spy.mockRestore();
      }
    };
    const everything = () => ({
      files: Object.fromEntries(
        Object.entries(snapshot()).filter(([path]) => path !== '.git'),
      ),
      index: git('ls-files', '-s', '-v'),
      status: git('status', '--porcelain', '--ignored'),
      copies: copies(),
    });
    /** Every relative link and image in every document points to a file. */
    const brokenLinks = () =>
      git('ls-files', '-z', '*.md')
        .split('\0')
        .filter(Boolean)
        .flatMap((file) =>
          [
            ...read(file)
              .replace(/```[^]*?```/g, '')
              .matchAll(/\]\((?:<([^>]+)>|([^)\s]+))\)|^\[[^\]]+\]: (\S+)$/gm),
          ]
            .map(([, angled, plain, definition]) =>
              decodeURI(angled ?? plain ?? definition).replace(/#.*/, ''),
            )
            .filter((link) => link && !/^[a-z]+:/.test(link))
            .filter((link) => !existsSync(join(root, dirname(file), link)))
            .map((link) => `${file}: ${link}`),
        );

    let main: string;
    beforeEach(async () => {
      await addAgents();
      // Ignored files can't come back from Git.
      write('.gitignore', '.megamono/artifacts.json\n');
      git('rm', '-q', '--cached', '.megamono/artifacts.json');
      // The umask must not change what comes back.
      chmodSync(join(root, 'docs/specs/api/00-contract.md'), 0o775);
      chmodSync(join(root, 'docs/specs/web'), 0o775);
      commit();
      main = root;
    });
    afterEach(() => {
      root = main;
      rmSync(`${main}-linked`, { recursive: true, force: true });
    });
    const useLinkedWorktree = () => {
      const registry = read('.megamono/artifacts.json');
      git('worktree', 'add', '-q', `${main}-linked`, '-b', 'linked');
      root = `${main}-linked`;
      write('.megamono/artifacts.json', registry);
    };

    it.each(
      ['a checkout', 'a linked worktree'].flatMap((place) =>
        [
          ['early', 'move docs/specs/api'],
          ['halfway', 'write docs/specs/web-00'],
          ['late', 'count renames'],
        ].map(([when, at]) => [when, place, at] as const),
      ),
    )('recovers from a run killed %s in %s', async (when, place, at) => {
      if (place !== 'a checkout') useLinkedWorktree();
      const before = everything();
      const killed = await start(at, 'kill').ended;
      expect(killed.signal).toBe('SIGKILL');
      const [copy] = copies();
      const left = everything();
      expect(left.files).not.toEqual(before.files);
      if (when === 'halfway') expect(brokenLinks()).not.toEqual([]);

      // Every way in stops first, says why, and changes nothing.
      for (const options of [
        { to: 'flat' },
        { to: 'flat', yes: true },
        { to: 'nested', yes: true },
      ] as const) {
        const { success, output } = await run(options);
        expect(success).toBe(false);
        expect(output).toContain('an earlier relayout to flat was interrupted');
        expect(output).toContain(join(gitDirectory(), copy));
        expect(output).toContain('megamono-docs:relayout --recover');
        expect(output).not.toContain('There is nothing to move');
      }
      expect(everything()).toEqual(left);

      const recovered = await run({ recover: true });
      expect(recovered.output).toContain('Everything is back as it was');
      expect(recovered.success).toBe(true);
      expect(everything()).toEqual(before);
      expect(before.copies).toEqual([]);

      expect((await run({ to: 'flat', yes: true })).success).toBe(true);
      expect(brokenLinks()).toEqual([]);
      await reindex();
      commit();
      expect((await run({ to: 'flat' })).output).toContain('already flat');
    });

    it('keeps edits made since, and names them', async () => {
      const before = everything();
      await start('write docs/specs/web-00', 'kill').ended;
      const both = read('docs/specs/web-00-contract.md');
      const old = read('README.md');
      appendFileSync(join(root, 'docs/specs/web-00-contract.md'), 'Mine\n');
      // Shorter than either version, but not cut short by the run.
      write('README.md', '# Repo\n');
      const left = everything();
      const refused = await run({ recover: true });
      expect(refused.success).toBe(false);
      expect(refused.output).toContain('Nothing has been put back');
      expect(refused.output).toContain('- docs/specs/web-00-contract.md: ');
      expect(refused.output).toContain('- README.md: ');
      expect(refused.output).not.toContain('- docs/INDEX.md');
      expect(everything()).toEqual(left);

      write('docs/specs/web-00-contract.md', both);
      write('README.md', old);
      expect((await run({ recover: true })).success).toBe(true);
      expect(everything()).toEqual(before);
    });

    it('keeps work staged and committed since', async () => {
      const before = snapshot();
      await start('write docs/specs/web-00', 'kill').ended;
      write('src/new.ts', 'committed\n');
      commit();
      write('src/staged.ts', 'staged\n');
      git('add', 'src/staged.ts');
      const recovered = await run({ recover: true });
      expect(recovered.output).toContain('Git still shows changes');
      expect(recovered.success).toBe(true);
      const after = snapshot();
      expect(after['src/new.ts']).toContain('committed');
      expect(after['src/staged.ts']).toContain('staged');
      delete after['src/new.ts'];
      delete after['src/staged.ts'];
      expect(after).toEqual(before);
      expect(git('diff', '--name-only')).toBe('');
      expect(git('ls-files', 'src').trim().split('\n')).toEqual([
        'src/a.ts',
        'src/new.ts',
        'src/staged.ts',
      ]);
      commit();
      expect((await run({ to: 'flat', yes: true })).success).toBe(true);
      expect(brokenLinks()).toEqual([]);
    });

    it('recovers when a write, or an earlier recovery, was cut short', async () => {
      const before = everything();
      await start('write docs/specs/web-00', 'kill').ended;
      const path = 'docs/specs/web-00-contract.md';
      const [copy] = copies();
      expect(read(`.git/${copy}/writing`)).toBe(path);
      write(path, read(path).slice(0, 40));
      expect((await run({ recover: true })).success).toBe(true);
      expect(everything()).toEqual(before);

      // A recovery that stopped after one move, while writing README.md.
      await start('stage', 'kill').ended;
      const [again] = copies();
      const old = read(`.git/${again}/files/README.md`);
      mkdirSync(join(root, 'docs/specs/api'));
      renameSync(
        join(root, 'docs/specs/api-00-contract.md'),
        join(root, 'docs/specs/api/00-contract.md'),
      );
      write(`.git/${again}/writing`, 'README.md');
      write('README.md', old.slice(0, 10));
      expect((await run({ recover: true })).success).toBe(true);
      expect(everything()).toEqual(before);
      expect((await run({ recover: true })).output).toContain(
        'nothing to put back',
      );
    });

    describe('with a damaged copy', () => {
      const ignoreAgents = () => {
        write('.gitignore', '.megamono/artifacts.json\nAGENTS.md\n');
        git('rm', '-q', '--cached', 'AGENTS.md');
        commit();
      };
      const empty = () => '';
      const truncate = (bytes: string) => bytes.slice(0, -5);
      const change = (bytes: string) => bytes.replace(/[a-z]/, 'X');

      it.each<
        [string, string, ((bytes: string) => string) | undefined, string]
      >([
        ['an emptied file', 'files/AGENTS.md', empty, 'is damaged'],
        ['a truncated file', 'files/AGENTS.md', truncate, 'is damaged'],
        ['a changed file', 'files/AGENTS.md', change, 'is damaged'],
        ['a missing file', 'files/AGENTS.md', undefined, 'is missing'],
        ['a damaged index', 'git-index', truncate, 'is damaged'],
        ['a missing index', 'git-index', undefined, 'is missing'],
        ['a cut record', 'record.json', truncate, 'record.json is missing'],
        [
          'a changed record',
          'record.json',
          (bytes) => bytes.replace('docs/specs/api', 'docs/specs/apx'),
          'record.json is missing, damaged',
        ],
      ])('changes nothing with %s', async (_what, name, damage, message) => {
        ignoreAgents();
        const before = everything();
        await start('count renames', 'kill').ended;
        const [copy] = copies();
        const path = join(root, '.git', copy, name);
        const good = readFileSync(path);
        const bad = damage?.(good.toString('latin1'));
        if (bad === undefined) rmSync(path);
        else writeFileSync(path, bad, 'latin1');

        const left = everything();
        const refused = await run({ recover: true });
        expect(refused.success).toBe(false);
        expect(refused.output).toContain(
          message.startsWith(name) ? message : `- ${name} ${message}`,
        );
        expect(refused.output).toContain('othing was changed');
        expect(refused.output).toContain(join('.git', copy));
        expect(refused.output).not.toMatch(/ENOENT|staged/);
        expect(everything()).toEqual(left);
        expect(existsSync(path)).toBe(bad !== undefined);

        // With the right file in its place, it works.
        writeFileSync(path, good);
        expect((await run({ recover: true })).success).toBe(true);
        expect(everything()).toEqual(before);
      });

      it('still rolls back a failed step', async () => {
        ignoreAgents();
        const before = everything();
        await expect(
          applyDocsRelayout(root, await config(), await plan('flat'), {
            afterStep: (name) => {
              if (name !== 'stage') return;
              const [copy] = copies();
              write(`.git/${copy}/files/AGENTS.md`, '');
              rmSync(join(root, '.git', copy, 'git-index'));
              throw new Error('stopped');
            },
          }),
        ).rejects.toThrow('everything is back as it was: stopped');
        expect(everything()).toEqual(before);
      });

      it('says so when a rollback needs it', async () => {
        await expect(
          applyDocsRelayout(root, await config(), await plan('flat'), {
            afterStep: (name) => {
              if (name !== 'stage') return;
              write('docs/specs/web/00-contract.md/theirs.txt', 'keep me');
              write(`.git/${copies()[0]}/files/README.md`, '');
              throw new Error('stopped');
            },
          }),
        ).rejects.toThrow(
          /isn't complete either:\n- files\/README.md is damaged/,
        );
      });
    });

    it('leaves a run in another terminal alone', async () => {
      const other = start('move docs/specs/api', 'wait');
      await other.waiting;
      const during = everything();
      for (const options of [
        { to: 'flat' },
        { to: 'flat', yes: true },
        { recover: true },
      ] as const) {
        const { success, output } = await run(options);
        expect(success).toBe(false);
        expect(output).toContain(
          `still running, as process ${other.child.pid}`,
        );
        expect(output).not.toContain('--recover');
      }
      expect(everything()).toEqual(during);
      other.child.stdin.end('go\n');
      expect((await other.ended).code).toBe(0);
      expect(copies()).toEqual([]);
      expect(brokenLinks()).toEqual([]);
    });

    it('can tell a reused process number from the run', async () => {
      await start('move docs/specs/api', 'kill').ended;
      const [copy] = copies();
      const file = `.git/${copy}/running`;
      const owner = JSON.parse(read(file));
      write(file, JSON.stringify({ ...owner, pid: process.pid }));
      expect((await run({ to: 'flat' })).output).toContain('was interrupted');
      write(file, JSON.stringify({ ...owner, host: 'elsewhere' }));
      expect((await run({ to: 'flat' })).output).toContain(
        'may still be running',
      );
      rmSync(join(root, file));
      expect((await run({ recover: true })).success).toBe(true);
    });

    it('goes back on Ctrl-C, and leaves the copy on a second one', async () => {
      const before = everything();
      const stopped = await start('write docs/specs/web-00', 'interrupt').ended;
      expect(stopped.output).toContain('Every file goes back');
      expect(stopped.output).toContain('everything is back as it was');
      expect(stopped.output).toContain('stopped by SIGINT');
      expect(stopped.code).toBe(1);
      expect(everything()).toEqual(before);

      const twice = await start('write docs/specs/web-00', 'interrupt twice')
        .ended;
      expect(twice.code).toBe(130);
      expect(copies()).toHaveLength(1);
      expect((await run({ recover: true })).success).toBe(true);
      expect(everything()).toEqual(before);
    });
  });

  it.each(['assume-unchanged', 'skip-worktree'])(
    'refuses files with %s set, before anything moves',
    async (flag) => {
      await addAgents();
      for (const path of ['docs/specs/api/00-contract.md', 'AGENTS.md']) {
        git('update-index', `--${flag}`, path);
        appendFileSync(join(root, path), '\nMine\n');
        const before = snapshot();
        expect((await plan('flat')).problems.join()).toContain(
          `overlook changes to ${path} (${flag})`,
        );
        expect(await relayout('flat')).toEqual({ success: false });
        expect(snapshot()).toEqual(before);
        git('update-index', `--no-${flag}`, path);
        git('checkout', '--', path);
      }
    },
  );

  it('refuses when a file it writes is outside the repository, or Git is busy', async () => {
    await addAgents();
    const outside = mkdtempSync(join(tmpdir(), 'megamono-outside-'));
    try {
      const target = join(outside, 'AGENTS.md');
      writeFileSync(target, read('AGENTS.md'));
      rmSync(join(root, 'AGENTS.md'));
      symlinkSync(target, join(root, 'AGENTS.md'));
      commit();
      expect((await plan('flat')).problems.join()).toContain(
        'AGENTS.md is a symlink to a file outside this Git repository',
      );
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
    const flat = { ...(await plan('flat')), problems: [] };
    write('.git/index.lock', '');
    const before = snapshot();
    await expect(applyDocsRelayout(root, await config(), flat)).rejects.toThrow(
      /^Nothing has moved[^]*Another Git command/,
    );
    expect(snapshot()).toEqual(before);
  });

  it('lists the symlinks a move breaks', async () => {
    symlinkSync('docs/specs/web/00-contract.md', join(root, 'contract.md'));
    symlinkSync('specs/api', join(root, 'docs/api'));
    symlinkSync('src/a.ts', join(root, 'code.ts'));
    commit();
    const notes = (await plan('flat')).notes.join('\n');
    expect(notes).toContain(
      'contract.md (docs/specs/web/00-contract.md becomes docs/specs/web-00-contract.md)',
    );
    expect(notes).toContain('docs/api (docs/specs/api/ goes away)');
    expect(notes).not.toContain('code.ts');
  });

  it('only promises the AGENTS.md update when it will happen', async () => {
    const promise = 'the Megamono rules in AGENTS.md are updated';
    const outlook = async () => {
      const flat = await plan('flat');
      return [flat.agentsRules, renderRelayoutPlan(flat)] as const;
    };
    expect((await outlook())[0]).toBe('absent');
    expect((await outlook())[1]).not.toContain('AGENTS.md');

    await addAgents();
    const source = read('AGENTS.md');
    expect((await outlook())[0]).toBe('updated');
    expect((await outlook())[1]).toContain(promise);

    write('.gitignore', 'AGENTS.md\n');
    git('rm', '-q', '--cached', 'AGENTS.md');
    expect((await outlook())[1]).toContain(
      "Git ignores AGENTS.md, so it's updated but not staged.",
    );

    write('AGENTS.md', source.replace('### Documents', '### Our documents'));
    expect((await outlook())[0]).toBe('edited');
    expect((await outlook())[1]).not.toContain(promise);
    expect((await outlook())[1]).toContain('were edited by hand');

    write('AGENTS.md', source);
    const registry = readArtifactRegistryFromDisk(root);
    writeArtifactRegistryToDisk(root, {
      ...registry,
      artifacts: registry.artifacts.map((artifact) => ({
        ...artifact,
        state: 'ejected' as const,
      })),
    });
    expect((await outlook())[0]).toBe('ejected');
    expect((await outlook())[1]).not.toContain(promise);

    rmSync(join(root, 'AGENTS.md'));
    expect((await outlook())[0]).toBe('absent');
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
    mkdirSync(nestedRoot);
    for (const name of readdirSync(outer))
      if (name !== '.git' && name !== 'sub')
        renameSync(join(outer, name), join(nestedRoot, name));
    write('README.md', '[Web](sub/docs/specs/web/00-contract.md)\n');
    commit();
    const before = snapshot();
    root = nestedRoot;
    await expect(
      applyDocsRelayout(root, await config(), await plan('flat'), {
        afterStep: (name) => {
          if (name === 'stage') throw new Error('stopped');
        },
      }),
    ).rejects.toThrow('everything is back as it was');
    root = outer;
    expect(snapshot()).toEqual(before);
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

  it("moves the docs, but leaves an AGENTS.md that isn't UTF-8 alone", async () => {
    await addAgents();
    const bytes = Buffer.concat([
      Buffer.from('R\xe9sum\xe9\n', 'latin1'),
      readFileSync(join(root, 'AGENTS.md')),
    ]);
    writeFileSync(join(root, 'AGENTS.md'), bytes);
    commit();
    expect((await plan('flat')).notes.join()).toContain(
      "AGENTS.md isn't UTF-8",
    );
    expect(await relayout('flat')).toEqual({ success: true });
    expect(readFileSync(join(root, 'AGENTS.md'))).toEqual(bytes);
    expect(read('docs/specs/web-00-contract.md')).toContain('spec-web-0000');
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
