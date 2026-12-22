import { logger, type ExecutorContext } from '@nx/devkit';
import { FsTree } from 'nx/src/generators/tree';
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import check from '../executors/check/check';
import {
  AGENT_TOOLS,
  inspectAgentDiscovery,
  type AgentTool,
} from './agent-discovery';
import { DEFAULT_MEGAMONO_CONFIG } from './config';
import {
  renderWorkspaceInitSurvey,
  surveyWorkspaceInit,
} from './workspace-init-plan';

const SPEC = resolve(
  __dirname,
  '../../../../docs/specs/megamono/20-agent-instructions.md',
);

/** Windows ignores these permissions, and so does root. */
const canLock = process.platform !== 'win32' && process.getuid?.() !== 0;

let sandbox: string;
let root: string;

beforeEach(() => {
  sandbox = mkdtempSync(join(tmpdir(), 'megamono-agent-discovery-'));
  root = join(sandbox, 'workspace');
  mkdirSync(root);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(sandbox, { recursive: true, force: true });
});

function write(path: string, content: string): void {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), content);
}

function skill(directory: string, name: string, body = 'Do the work.'): string {
  const path = `${directory}/SKILL.md`;
  write(path, `---\nname: ${name}\ndescription: A skill.\n---\n\n${body}\n`);
  return path;
}

/** Junctions need no special rights on Windows and are plain links elsewhere. */
function linkDirectory(target: string, path: string): void {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  symlinkSync(
    process.platform === 'win32'
      ? resolve(dirname(join(root, path)), target)
      : target,
    join(root, path),
    'junction',
  );
}

function manageSkill(name: string, state: 'managed' | 'ejected'): void {
  const hash = `sha256:${'0'.repeat(64)}`;
  write(
    '.megamono/artifacts.json',
    JSON.stringify({
      schemaVersion: 1,
      artifacts: [
        {
          id: `skill.${name}`,
          module: 'skills',
          mode: 'managed',
          target: `.agents/skills/${name}`,
          files: ['SKILL.md'],
          sourceVersion: '1.0.0',
          templateHash: hash,
          installedHash: hash,
          state,
          ejectable: true,
        },
      ],
    }),
  );
}

const paths = (findings: ReturnType<typeof inspectAgentDiscovery>) =>
  findings.map(({ files }) => files.map(({ path }) => path));

/**
 * One row per tool, or per app of one. `documentation` is what the page said on the date given,
 * shortened. When a tool changes its directories, update that text: the row
 * then fails until the discovery table in the spec and AGENT_TOOLS agree.
 */
const DOCUMENTED: readonly {
  readonly tool: string;
  readonly sources: readonly {
    readonly page: string;
    readonly checked: string;
    readonly documentation: string;
  }[];
  /** Documented as read in parent folders too, which the spec's row leaves out. */
  readonly nestedButNotInSpec?: readonly string[];
}[] = [
  {
    tool: 'Codex',
    sources: [
      {
        page: 'https://learn.chatgpt.com/docs/build-skills',
        checked: '2026-12-22',
        documentation:
          'For repositories, Codex scans `.agents/skills` in every directory from your current working directory up to the repository root.',
      },
    ],
    nestedButNotInSpec: ['.agents/skills'],
  },
  {
    tool: 'Claude Code',
    sources: [
      {
        page: 'https://code.claude.com/docs/en/skills',
        checked: '2026-12-22',
        documentation:
          'Claude Code loads project skills from `.claude/skills/` in the directory where you start it and in every parent directory up to the repository root',
      },
    ],
    nestedButNotInSpec: ['.claude/skills'],
  },
  {
    tool: 'Grok Build: App',
    sources: [
      {
        page: 'https://docs.grok.com/build/agents-window/skills',
        checked: '2026-12-22',
        documentation:
          'A `.cursor/skills/` (or `.agents/skills/`) folder anywhere inside your repository is picked up. For compatibility, Grok Build also loads skills from Claude and Codex directories: `.claude/skills/`, `.codex/skills/`, `~/.claude/skills/`, and `~/.codex/skills/`.',
      },
    ],
  },
  {
    tool: 'Grok Build: `grok` in the terminal',
    sources: [
      {
        page: 'https://github.com/xai-org/grok-build/blob/2bdd1d6a6369de0e8c68132ea4539e9abd9e14a8/crates/codegen/xai-grok-pager/docs/user-guide/08-skills.md',
        checked: '2026-12-22',
        documentation:
          '`./.grok/skills/` Local (CWD); `./.claude/skills/` Local / Repo; `./.cursor/skills/` Local / Repo: Project Cursor skills (when cursor compat skills are enabled); Grok also scans `.agents/skills/` at each tier and walks every directory between your working directory and the repo root.',
      },
    ],
  },
  {
    tool: 'OpenCode',
    sources: [
      {
        page: 'https://opencode.ai/docs/skills/',
        checked: '2026-12-22',
        documentation:
          'Project: `.opencode/skills`; Project compatibility: `.claude/skills`, `.agents/skills`; For project sources, OpenCode searches from the current directory to the filesystem root and includes matching directories at every level.',
      },
    ],
  },
  {
    tool: 'Gemini CLI',
    sources: [
      {
        page: 'https://geminicli.com/docs/cli/skills/',
        checked: '2026-12-22',
        documentation:
          'Workspace skills: Located in `.gemini/skills/` or the `.agents/skills/` alias.',
      },
    ],
  },
  {
    tool: 'GitHub Copilot',
    sources: [
      {
        page: 'https://docs.github.com/en/copilot/concepts/agents/about-agent-skills',
        checked: '2026-12-22',
        documentation:
          'Project skills, stored in your repository (`.github/skills`, `.claude/skills`, or `.agents/skills`)',
      },
      {
        page: 'https://docs.github.com/en/copilot/reference/copilot-cli-reference/cli-command-reference',
        checked: '2026-12-22',
        documentation:
          'Parent `.github/skills/`: Inherited; Monorepo parent directory support.',
      },
    ],
    nestedButNotInSpec: ['.github/skills'],
  },
];

const ANY_DEPTH =
  /at any depth|anywhere inside|up to the (?:repository )?root|every directory between|at every level|parent directory support/;

/**
 * Project directories in a sentence or table cell, and whether it says they're
 * read below the root. That applies to the directories named before the phrase.
 * `~/.claude/skills` isn't a project directory.
 */
function directoriesIn(text: string): Record<string, boolean> {
  const found: Record<string, boolean> = {};
  for (const sentence of text.split(/\.\s/)) {
    const depth = sentence.search(ANY_DEPTH);
    for (const match of sentence.matchAll(/(?<!~\/)(\.[a-z]+\/skills)\b/g))
      found[match[1]] ||= match.index < depth;
  }
  return found;
}

/** "App: …. `grok` in the terminal: …" is two rows, so neither hides the other. */
function specRows(): Map<string, string> {
  const section = readFileSync(SPEC, 'utf8')
    .split('### Discovery table')[1]
    .split('\n### ')[0];
  return new Map(
    section
      .split('\n')
      .filter((line) => line.startsWith('|'))
      .slice(2)
      .map((line) => line.split('|').map((cell) => cell.trim()))
      .flatMap(([, label, cell]) => {
        const tool = label.replace(/\s*\(.*\)$/, '');
        const surfaces = cell
          .split(/\.\s/)
          .map((sentence) => sentence.match(/^([^:]+): (.*)$/));
        return surfaces.every((surface) => surface !== null)
          ? surfaces.map(([, surface, directories]): [string, string] => [
              `${tool}: ${surface}`,
              directories,
            ])
          : [[tool, cell] as [string, string]];
      }),
  );
}

const rowName = ({ name, surface }: AgentTool) =>
  surface ? `${name}: ${surface}` : name;

describe('agent tool discovery table', () => {
  it('has the same tools in the spec, the code and the fixtures', () => {
    const tools = AGENT_TOOLS.map(rowName);
    expect([...specRows().keys()]).toEqual(tools);
    expect(DOCUMENTED.map(({ tool }) => tool)).toEqual(tools);
  });

  describe.each(DOCUMENTED)(
    '$tool',
    ({ tool, sources, nestedButNotInSpec }) => {
      const directories = () =>
        AGENT_TOOLS.find((row) => rowName(row) === tool)?.skillDirectories ??
        [];

      it('matches the spec and the documented directories, and their depth', () => {
        const inCode = Object.fromEntries(
          directories().map(({ path, nested }) => [path, nested]),
        );
        expect(directoriesIn(specRows().get(tool) ?? '')).toEqual(inCode);
        expect(
          directoriesIn(
            sources.map(({ documentation }) => documentation).join('. '),
          ),
        ).toEqual({
          ...inCode,
          ...Object.fromEntries(
            (nestedButNotInSpec ?? []).map((path) => [path, true]),
          ),
        });
      });

      it('finds a clash in each of its directories', () => {
        for (const { path, nested } of directories()) {
          for (const base of nested ? ['', 'apps/web/'] : ['']) {
            rmSync(root, { recursive: true });
            mkdirSync(root);
            const first = skill(`${base}${path}/review`, 'review');
            const second = skill(`${base}${path}/group/other`, 'review');
            expect(paths(inspectAgentDiscovery(root))).toEqual([
              [first, second].sort(),
            ]);
          }
        }
      });
    },
  );
});

describe('reading the discovery table', () => {
  it.each([
    ['Grok Build: App', ', at any depth'],
    [
      'Grok Build: `grok` in the terminal',
      ', from the working directory up to the root',
    ],
    ['OpenCode', ', from the working directory up to the root'],
  ])('notices when %s loses its depth', (tool, phrase) => {
    const row = specRows().get(tool) ?? '';
    expect(row).toContain(phrase);
    expect(Object.values(directoriesIn(row))).toContain(true);
    expect(Object.values(directoriesIn(row.replace(phrase, '')))).not.toContain(
      true,
    );
  });
});

describe('duplicate skills', () => {
  it('says nothing about one skill reached through a linked directory', () => {
    skill('.agents/skills/review', 'review');
    linkDirectory('../.agents/skills', '.claude/skills');
    linkDirectory('../../.agents/skills/review', '.cursor/skills/review');

    expect(inspectAgentDiscovery(root)).toEqual([]);
  });

  it('says nothing about a linked SKILL.md', () => {
    skill('.agents/skills/review', 'review');
    mkdirSync(join(root, '.cursor/skills/review'), { recursive: true });
    symlinkSync(
      '../../../.agents/skills/review/SKILL.md',
      join(root, '.cursor/skills/review/SKILL.md'),
      'file',
    );

    expect(inspectAgentDiscovery(root)).toEqual([]);
  });

  it('follows links that Git checked out as plain files', () => {
    manageSkill('plan-sync', 'managed');
    skill('.agents/skills/plan-sync', 'plan-sync');
    write(
      '.cursor/skills/plan-sync/SKILL.md',
      '../../../.agents/skills/plan-sync/SKILL.md',
    );
    write('.claude/skills', '../.agents/skills');
    write('.opencode/skills/plan-sync', '../../.agents/skills/plan-sync');

    expect(inspectAgentDiscovery(root)).toEqual([]);
  });

  it('warns about an identical copy and names both files', () => {
    const original = skill('.agents/skills/review', 'review');
    const copy = skill('.cursor/skills/review', 'review');

    const findings = inspectAgentDiscovery(root);

    expect(findings).toEqual([
      {
        severity: 'warning',
        code: 'skill-duplicate-copy',
        path: copy,
        files: [{ path: original }, { path: copy }],
        message: expect.stringContaining(`${original}, ${copy}`),
      },
    ]);
  });

  it('warns, even for a managed skill, while the copy is identical', () => {
    manageSkill('plan-sync', 'managed');
    skill('.agents/skills/plan-sync', 'plan-sync');
    skill('.cursor/skills/plan-sync', 'plan-sync');

    expect(inspectAgentDiscovery(root)).toMatchObject([
      {
        severity: 'warning',
        code: 'skill-duplicate-copy',
        files: [{ writtenBy: 'Megamono' }, {}],
      },
    ]);
  });

  it('fails when a different file has the name of a managed skill', () => {
    manageSkill('plan-sync', 'managed');
    const managed = skill('.agents/skills/plan-sync', 'plan-sync');
    const other = skill('.cursor/skills/plan-sync', 'plan-sync', 'Other.');

    expect(inspectAgentDiscovery(root)).toMatchObject([
      {
        severity: 'error',
        code: 'skill-duplicate-name',
        path: other,
        files: [{ path: managed, writtenBy: 'Megamono' }, { path: other }],
        message: expect.stringContaining(
          `${managed} (written by Megamono), ${other}. They differ in SKILL.md`,
        ),
      },
    ]);
  });

  it('reads ownership recorded beside a skill by earlier releases', () => {
    skill('.agents/skills/plan-sync', 'plan-sync');
    write('.agents/skills/plan-sync/.megamono-skill.json', '{}');
    skill('.cursor/skills/plan-sync', 'plan-sync');
    expect(inspectAgentDiscovery(root)).toMatchObject([
      { severity: 'warning', code: 'skill-duplicate-copy' },
    ]);

    skill('.cursor/skills/plan-sync', 'plan-sync', 'Other.');
    expect(inspectAgentDiscovery(root)).toMatchObject([
      { severity: 'error', code: 'skill-duplicate-name' },
    ]);
  });

  it('only warns once the team has ejected the skill', () => {
    manageSkill('plan-sync', 'ejected');
    skill('.agents/skills/plan-sync', 'plan-sync');
    skill('.cursor/skills/plan-sync', 'plan-sync', 'Other.');

    expect(inspectAgentDiscovery(root)).toMatchObject([
      { severity: 'warning', code: 'skill-duplicate-name' },
    ]);
  });

  it('only calls Nx the probable writer, because a name proves nothing', () => {
    skill('.agents/skills/monitor-ci', 'monitor-ci', 'Our own steps.');
    skill('.opencode/skills/monitor-ci', 'monitor-ci');
    skill('.agents/skills/nx-ours', 'nx-ours');
    skill('.opencode/skills/nx-ours', 'nx-ours', 'Older text.');

    const [nx, ours] = inspectAgentDiscovery(root);

    expect(nx.files).toEqual([
      {
        path: '.agents/skills/monitor-ci/SKILL.md',
        probablyWrittenBy: 'nx configure-ai-agents',
      },
      {
        path: '.opencode/skills/monitor-ci/SKILL.md',
        probablyWrittenBy: 'nx configure-ai-agents',
      },
    ]);
    expect(nx.message).toContain(
      '(all probably written by nx configure-ai-agents)',
    );
    expect(ours.message).not.toContain('written by');
  });

  it('never suggests dropping a skill that differs from another', () => {
    manageSkill('plan-sync', 'managed');
    for (const [index, name] of [
      'plan-sync',
      'plan-sync',
      'review',
      'review',
      'review',
      'monitor-ci',
      'monitor-ci',
    ].entries())
      skill(
        `${['.agents', '.claude', '.cursor'][index % 3]}/skills/${name}`,
        name,
        `Version ${index}.`,
      );
    skill('.gemini/skills/plan-sync', 'plan-sync', 'Our plan.');
    skill('.agents/skills/partial', 'partial');
    skill('.claude/skills/partial', 'partial');
    linkDirectory('nowhere', '.claude/skills/partial/notes');

    const findings = inspectAgentDiscovery(root);

    expect(findings.map(({ files }) => files.length)).toEqual([2, 2, 3, 3]);
    for (const { code, message } of findings) {
      expect(code).toBe('skill-duplicate-name');
      expect(message).not.toMatch(
        /\b(?:delete|remove|replace|discard|drop|link|in place of)\b/i,
      );
    }
  });

  it('suggests renaming one, or ejecting the one Megamono manages', () => {
    write('pnpm-lock.yaml', '');
    manageSkill('plan-sync', 'managed');
    skill('.agents/skills/plan-sync', 'plan-sync');
    skill('.cursor/skills/plan-sync', 'plan-sync', 'Ours.');
    skill('.agents/skills/review', 'review');
    skill('.cursor/skills/review', 'review', 'Ours.');

    const [managed, own] = inspectAgentDiscovery(root);

    expect(managed.message).toContain(
      'Rename the other, in the folder name and in SKILL.md, or run `pnpm exec nx g @megamono/plugin:skill-eject --name=plan-sync`',
    );
    expect(own.message).toContain('If you need both, rename one');
  });

  it('says which identical copy to keep, and why', () => {
    manageSkill('plan-sync', 'managed');
    skill('.agents/skills/plan-sync', 'plan-sync');
    skill('.cursor/skills/plan-sync', 'plan-sync');
    skill('.agents/skills/review', 'review');
    skill('.cursor/skills/review', 'review');
    skill('.cursor/skills/solo', 'solo');
    skill('.opencode/skills/solo', 'solo');

    const [ours, shared, unshared] = inspectAgentDiscovery(root);

    expect(ours.message).toContain(
      'Keep .agents/skills/plan-sync/SKILL.md, because Megamono keeps it up to date, and remove the other.',
    );
    expect(shared.message).toContain(
      'Keep .agents/skills/review/SKILL.md, because every agent tool Megamono checks except Claude Code reads .agents/skills, and remove the other.',
    );
    expect(unshared.message).toContain('Move one to .agents/skills, because');
  });

  it('never calls something it could not read identical', () => {
    for (const directory of ['.agents', '.cursor']) {
      skill(`${directory}/skills/review`, 'review');
      linkDirectory('nowhere', `${directory}/skills/review/notes`);
    }

    expect(inspectAgentDiscovery(root)).toMatchObject([
      {
        severity: 'warning',
        code: 'skill-duplicate-name',
        message: expect.stringContaining(
          "Megamono couldn't read .agents/skills/review/notes, .cursor/skills/review/notes, so it can't tell whether they match.",
        ),
      },
    ]);
  });

  it.runIf(canLock).each([
    ['a supporting file', 'references/list.md'],
    ['a folder', 'references'],
    ['SKILL.md', 'SKILL.md'],
  ])('reports %s it has no permission to read', (_, locked) => {
    manageSkill('review', 'managed');
    for (const directory of ['.agents', '.cursor']) {
      skill(`${directory}/skills/review`, 'review');
      write(
        `${directory}/skills/review/references/list.md`,
        `${directory}'s list\n`,
      );
    }
    const targets = ['.agents', '.cursor'].map((directory) =>
      join(root, directory, 'skills/review', locked),
    );
    if (locked === 'SKILL.md')
      for (const directory of ['.agents', '.cursor'])
        write(`${directory}/skills/review/references/list.md`, 'Same.\n');
    for (const target of targets) chmodSync(target, 0o000);
    try {
      expect(inspectAgentDiscovery(root)).toMatchObject([
        {
          severity: 'warning',
          code: 'skill-duplicate-name',
          message: expect.stringContaining(
            `Megamono couldn't read .agents/skills/review/${locked}`,
          ),
        },
      ]);
    } finally {
      for (const target of targets) chmodSync(target, 0o755);
    }
  });

  it('compares supporting files too, but not line endings', () => {
    skill('.agents/skills/review', 'review');
    write('.agents/skills/review/references/list.md', 'one\ntwo\n');
    skill('.gemini/skills/review', 'review');
    write('.gemini/skills/review/references/list.md', 'one\r\ntwo\r\n');
    expect(inspectAgentDiscovery(root)).toMatchObject([
      { code: 'skill-duplicate-copy' },
    ]);

    write('.gemini/skills/review/references/list.md', 'one\nthree\n');
    expect(inspectAgentDiscovery(root)).toMatchObject([
      {
        code: 'skill-duplicate-name',
        message: expect.stringContaining('They differ in references/list.md'),
      },
    ]);
  });

  it('keeps the skill in reach of Claude Code when copies are identical', () => {
    skill('.agents/skills/review', 'review');
    skill('.claude/skills/review', 'review');

    expect(inspectAgentDiscovery(root)[0].message).toContain(
      'Claude Code reads only .claude/skills, so put a link to the one you keep in place of .claude/skills/review/SKILL.md.',
    );
  });

  it('ignores broken links, link loops and links out of the workspace', () => {
    skill('.agents/skills/review', 'review');
    linkDirectory('../../nowhere', '.cursor/skills/review');
    linkDirectory('..', '.agents/skills/loop/again');
    linkDirectory('self', '.agents/skills/self');
    const outside = join(sandbox, 'home/skills/review');
    mkdirSync(outside, { recursive: true });
    writeFileSync(join(outside, 'SKILL.md'), '---\nname: review\n---\nHome.\n');
    linkDirectory('../../home/skills', '.opencode/skills');

    expect(inspectAgentDiscovery(root)).toEqual([]);
  });

  it('survives a link loop inside a duplicated skill', () => {
    skill('.agents/skills/review', 'review');
    skill('.cursor/skills/review', 'review');
    linkDirectory('.', '.cursor/skills/review/loop');
    expect(inspectAgentDiscovery(root)).toMatchObject([
      { code: 'skill-duplicate-name' },
    ]);

    linkDirectory('.', '.agents/skills/review/loop');
    expect(inspectAgentDiscovery(root)).toMatchObject([
      { code: 'skill-duplicate-copy' },
    ]);
  });

  it('treats paths that differ only in case as one file when the disk does', () => {
    skill('.agents/skills/review', 'review');
    const caseInsensitive = existsSync(join(root, '.AGENTS/SKILLS'));
    linkDirectory('../.AGENTS/Skills', '.claude/skills');

    // On a case-sensitive disk the link is broken, so there's one skill too.
    expect(inspectAgentDiscovery(root)).toEqual([]);

    if (!caseInsensitive) return;
    skill('.Cursor/Skills/review', 'review');
    expect(paths(inspectAgentDiscovery(root))).toEqual([
      ['.Cursor/Skills/review/SKILL.md', '.agents/skills/review/SKILL.md'],
    ]);
  });

  it.runIf(canLock)('carries on past a directory it cannot read', () => {
    skill('.agents/skills/review', 'review');
    skill('.cursor/skills/review', 'review');
    mkdirSync(join(root, '.github/skills'), { recursive: true });
    chmodSync(join(root, '.github/skills'), 0o000);
    try {
      expect(inspectAgentDiscovery(root)).toHaveLength(1);
    } finally {
      chmodSync(join(root, '.github/skills'), 0o755);
    }
  });

  it('falls back to the directory name when front matter has none', () => {
    write('.agents/skills/review/SKILL.md', 'No front matter.\n');
    write('.cursor/skills/review/SKILL.md', '---\nname: [\n---\nBroken.\n');

    expect(paths(inspectAgentDiscovery(root))).toEqual([
      ['.agents/skills/review/SKILL.md', '.cursor/skills/review/SKILL.md'],
    ]);
  });

  it.each(['.grok/skills', '.cursor/skills'])(
    'checks %s inside a project, as its tool does',
    (directory) => {
      const shared = skill('.agents/skills/deploy', 'deploy');
      const nested = skill(`apps/web/${directory}/deploy`, 'deploy', 'Web.');
      expect(paths(inspectAgentDiscovery(root))).toEqual([[shared, nested]]);
    },
  );

  it('compares a project with its parents, not with sibling projects', () => {
    skill('apps/web/.cursor/skills/deploy', 'deploy', 'Web.');
    skill('apps/api/.cursor/skills/deploy', 'deploy', 'API.');
    expect(inspectAgentDiscovery(root)).toEqual([]);

    skill('.agents/skills/deploy', 'deploy', 'Everything.');
    expect(paths(inspectAgentDiscovery(root))).toEqual([
      [
        '.agents/skills/deploy/SKILL.md',
        'apps/api/.cursor/skills/deploy/SKILL.md',
        'apps/web/.cursor/skills/deploy/SKILL.md',
      ],
    ]);
  });

  it('leaves out other checkouts, dependencies and ignored folders', () => {
    skill('.agents/skills/review', 'review');
    for (const folder of ['checkout', 'node_modules/pkg', 'scratch'])
      skill(`${folder}/.agents/skills/review`, 'review', 'Other.');
    write('checkout/.git', 'gitdir: elsewhere\n');
    write('.gitignore', 'scratch/\n');

    expect(inspectAgentDiscovery(root)).toEqual([]);
  });
});

describe('Gemini CLI context', () => {
  const settings = (value: unknown) =>
    write('.gemini/settings.json', JSON.stringify(value));

  it('says nothing without a settings file', () => {
    expect(inspectAgentDiscovery(root)).toEqual([]);
  });

  it.each([
    ['a name', { context: { fileName: 'AGENTS.md' } }],
    ['a list', { context: { fileName: ['GEMINI.md', 'AGENTS.md'] } }],
  ])('accepts AGENTS.md as %s', (_, value) => {
    settings(value);
    expect(inspectAgentDiscovery(root)).toEqual([]);
  });

  it('accepts comments, which Gemini CLI allows', () => {
    write(
      '.gemini/settings.json',
      '{\n  // Shared\n  "context": { "fileName": "AGENTS.md" }\n}\n',
    );
    expect(inspectAgentDiscovery(root)).toEqual([]);
  });

  it.each([
    ['no context setting', {}, '["AGENTS.md","GEMINI.md"]'],
    [
      'another file name',
      { context: { fileName: 'TEAM.md' } },
      '["AGENTS.md","TEAM.md"]',
    ],
  ])('warns about %s and gives the setting', (_, value, names) => {
    settings(value);
    expect(inspectAgentDiscovery(root)).toEqual([
      {
        severity: 'warning',
        code: 'agents-gemini-context',
        path: '.gemini/settings.json',
        files: [{ path: '.gemini/settings.json' }],
        message: expect.stringContaining(`"context": { "fileName": ${names} }`),
      },
    ]);
  });

  // google-gemini/gemini-cli packages/cli/src/config/settings.ts maps the old
  // key up to v0.23.0. It's gone in v0.24.0, and v0.74.1 reads context.fileName
  // only.
  it('warns about the old key that Nx writes', () => {
    settings({ contextFileName: 'AGENTS.md' });
    expect(inspectAgentDiscovery(root)).toMatchObject([
      {
        severity: 'warning',
        code: 'agents-gemini-context',
        files: [{ probablyWrittenBy: 'nx configure-ai-agents' }],
        message: expect.stringContaining('ignored since 0.24.0'),
      },
    ]);
  });

  it('says so when the settings cannot be read', () => {
    write('.gemini/settings.json', '{ "context": ');
    expect(inspectAgentDiscovery(root)).toMatchObject([
      {
        severity: 'warning',
        message: expect.stringContaining("isn't valid JSON"),
      },
    ]);
  });
});

describe('where the findings appear', () => {
  const snapshot = () =>
    (readdirSync(root, { recursive: true }) as string[])
      .filter((path) => !path.startsWith('.nx')) // Nx's own cache
      .sort();

  beforeEach(() => {
    write('package.json', '{ "name": "fixture" }');
    write('nx.json', '{}');
    write(
      '.megamono/artifacts.json',
      '{ "schemaVersion": 1, "artifacts": [] }',
    );
    write(
      'megamono.json',
      JSON.stringify({
        ...DEFAULT_MEGAMONO_CONFIG,
        adoption: { ...DEFAULT_MEGAMONO_CONFIG.adoption, modules: [] },
      }),
    );
    skill('.agents/skills/review', 'review');
    cpSync(
      join(root, '.agents/skills/review'),
      join(root, '.cursor/skills/review'),
      { recursive: true },
    );
    write('.gemini/settings.json', '{}');
  });

  it('reports the same findings in the survey and changes nothing', () => {
    const before = snapshot();
    const survey = surveyWorkspaceInit(new FsTree(root, false));

    expect(survey.agents.findings).toEqual(inspectAgentDiscovery(root));
    expect(survey.agents.findings.map(({ code }) => code)).toEqual([
      'skill-duplicate-copy',
      'agents-gemini-context',
    ]);
    expect(renderWorkspaceInitSurvey(survey)).toContain(
      '- WARNING skill-duplicate-copy .cursor/skills/review/SKILL.md: ',
    );
    expect(snapshot()).toEqual(before);
  });

  it('reports them in megamono:check, which still passes on warnings', async () => {
    // In CI the check also wants a lockfile, which this fixture doesn't have.
    vi.stubEnv('CI', '');
    const info = vi.spyOn(logger, 'info').mockImplementation(() => undefined);
    const context = {
      root,
      projectGraph: { nodes: {}, dependencies: {} },
    } as unknown as ExecutorContext;

    expect(await check({ json: true }, context)).toEqual({ success: true });
    const report = JSON.parse(info.mock.calls[0][0] as string);
    expect(report.diagnostics).toEqual(
      expect.arrayContaining(inspectAgentDiscovery(root)),
    );

    write('.agents/skills/review/.megamono-skill.json', '{}');
    skill('.cursor/skills/review', 'review', 'Other.');
    info.mockClear();
    expect(await check({ json: true }, context)).toEqual({ success: false });
    expect(JSON.parse(info.mock.calls[0][0] as string).errors).toMatchObject([
      { code: 'skill-duplicate-name' },
    ]);
  });
});
