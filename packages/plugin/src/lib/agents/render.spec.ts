import { mapBytes, mapForms, renderMap, useWhen } from './map';
import { readAcceptedSpecs, readAgentsContext } from './context';
import {
  RULES_BUDGET_BYTES,
  RULE_PARTS,
  renderRules,
  rulesBytes,
} from './rules';
import { PACKAGE_MANAGERS, packageManagerAdapter } from '../package-manager';
import { ADOPTION_MODULES, DEFAULT_MEGAMONO_CONFIG } from '../config';
import { DOCS_LAYOUTS } from '../docs-layout';
import type { AgentGenerator, AgentProject, AgentsContext } from './types';

function context(overrides: Partial<AgentsContext> = {}): AgentsContext {
  return {
    nx: 'npm exec -- nx',
    modules: new Set(ADOPTION_MODULES),
    docsRoot: 'docs',
    docsLayout: 'nested',
    projects: [],
    ports: {},
    services: { runner: 'none', names: [] },
    databases: {},
    packages: new Set(['@nx/js', '@nx/eslint']),
    generators: new Map(),
    skills: [],
    projectNotes: 'platform',
    ...overrides,
  };
}

function project(
  name: string,
  tags: string,
  overrides: Partial<AgentProject> = {},
): AgentProject {
  return {
    name,
    root: `libs/${name}`,
    projectType: 'library',
    tags: tags.split(' ').filter(Boolean),
    targets: ['lint', 'test'],
    ...overrides,
  };
}

/** Projects spread over scopes and types, as a growing repository has them. */
function manyProjects(count: number, scopes: number): AgentProject[] {
  const types = ['app', 'feature', 'ui', 'data', 'util'];
  return Array.from({ length: count }, (_, index) => {
    const scope = `product-${index % scopes}`;
    const type = types[index % types.length];
    return project(
      `${scope}-${type}-${index}`,
      `scope:${scope} type:${type} platform:node`,
    );
  });
}

const manySkills = (count: number) =>
  Array.from({ length: count }, (_, index) => ({
    name: `skill-${index}`,
    description: `Use this ${'long '.repeat(30)}description. Then more.`,
  }));

const part = (map: string, title: string) =>
  map.split(`### ${title}\n\n`)[1]?.split(/\n\n(?:### |<!-- )/)[0];

describe('the rules section', () => {
  const lineText = (id: string, value = context()) => {
    const line = RULE_PARTS.flatMap(({ lines }) => lines).find(
      (candidate) => candidate.id === id,
    );
    return line && (line.when?.(value) ?? true) ? line.text(value) : undefined;
  };

  it('gives every part and line its own ID', () => {
    const ids = RULE_PARTS.flatMap(({ id, lines }) => [
      id,
      ...lines.map((line) => `${id}.${line.id}`),
    ]);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it.each(
    PACKAGE_MANAGERS.flatMap((manager) =>
      DOCS_LAYOUTS.map((docsLayout) => [manager, docsLayout] as const),
    ),
  )('stays within 2.5 KB with %s and %s docs', (manager, docsLayout) => {
    const nx = packageManagerAdapter(manager).agentNx;
    const size = rulesBytes(renderRules(context({ nx, docsLayout })));
    expect(RULES_BUDGET_BYTES).toBe(2560);
    expect(size).toBeLessThanOrEqual(RULES_BUDGET_BYTES);
  });

  it.each([
    [
      'nested',
      'nested',
      'Specs go at `docs/specs/<project>/NN-<slug>.md` and plans at `docs/plans/<project>/<date>-<slug>.md`.',
    ],
    [
      'flat',
      'flat',
      'Specs go at `docs/specs/<project>-NN-<slug>.md` and plans at `docs/plans/<project>-<date>-<slug>.md`.',
    ],
    [
      'no',
      undefined,
      'Specs go at `docs/specs/<project>/NN-<slug>.md` and plans at `docs/plans/<project>/<date>-<slug>.md`.',
    ],
  ] as const)('says where documents go with %s layout', (_, layout, line) => {
    const config = {
      ...DEFAULT_MEGAMONO_CONFIG,
      adoption: { ...DEFAULT_MEGAMONO_CONFIG.adoption, modules: ['docs'] },
      docs: { ...DEFAULT_MEGAMONO_CONFIG.docs, layout },
    };
    const value = readAgentsContext(
      {
        root: '/workspace',
        read: (path) =>
          path === 'megamono.json' ? JSON.stringify(config) : null,
        bytes: () => null,
        children: () => [],
      },
      new Map(),
    );
    expect(lineText('docs-layout', value)).toBe(line);
    expect(renderRules(value)).toContain(`- ${line}\n`);
  });

  it('leaves out the parts of modules that are not adopted', () => {
    const rules = renderRules(
      context({ modules: new Set(['agents', 'skills']) }),
    );
    expect(rules.match(/^### .+$/gm)).toEqual([
      '### Before you change anything',
      '### Make structure with generators',
      '### Before you finish',
      '### When a check disagrees',
    ]);
    expect(rules).not.toMatch(/INDEX\.md|megamono-docs|scope:|documents/);
  });

  it('points to docs/DESIGN.md without the docs module', () => {
    const value = context({ modules: new Set(['agents']) });
    expect(lineText('read-docs', value)).toBeUndefined();
    expect(lineText('read-design', value)).toBe(
      'Read `docs/DESIGN.md` and the repository guidance above.',
    );
  });

  it('uses the configured docs folder', () => {
    const rules = renderRules(context({ docsRoot: 'handbook' }));
    expect(rules).toContain('`handbook/INDEX.md`');
    expect(rules).not.toContain('docs/');
  });

  it('names skills only where they are installed', () => {
    const rules = renderRules(
      context({ modules: new Set(['agents', 'docs']) }),
    );
    expect(rules).not.toMatch(/docs-placement|drift-check/);
    expect(rules).toContain('`docs-*` generators.');
  });

  it('sends people to explain before they change an unfamiliar project', () => {
    expect(lineText('explain-project')).toBe(
      "Run `megamono explain <project> --format=md` before changing a project you haven't worked on.",
    );
  });

  it('starts work in a worktree, and protects the cache they share', () => {
    expect(lineText('worktree-start')).toContain('`megamono worktree setup`');
    expect(lineText('no-nx-reset')).toContain('`--skip-nx-cache`');
    expect(lineText('cache-fallback')).toContain('`nx-cache-fallback`');
  });

  it('sends environment failures to doctor first', () => {
    expect(lineText('doctor')).toBe(
      'If a task fails because a tool, service or env name is missing, run `megamono doctor` first.',
    );
  });

  it('asks for a tidy preview after structural work', () => {
    expect(lineText('tidy')).toBe(
      'After structural work, run `megamono tidy`. Add `--yes` only if its plan is what you expect.',
    );
  });

  it('keeps the Affected CI paragraph as it was', () => {
    expect(renderRules(context())).toContain(
      '### Affected CI\n\nCI checks out full history and runs `nrwl/nx-set-shas@v5` before `nx affected`. Preserve that base/head convention when changing workflows so pull requests, merge queues, and default-branch runs compute the correct project set.\n',
    );
  });
});

describe('the repository map', () => {
  it('sorts projects by scope, type and name, and leaves out e2e projects', () => {
    const map = renderMap(
      context({
        projects: [
          project('zeta', ''),
          project('shared-ui', 'scope:shared type:ui platform:web'),
          project('acme-util', 'scope:acme type:util'),
          project('acme-data', 'scope:acme type:data'),
          project('acme-b', 'scope:acme type:feature'),
          project('acme-Z', 'scope:acme type:feature'),
          project('acme-web-e2e', 'scope:acme type:app', {
            projectType: 'application',
          }),
          project('checks', 'scope:acme type:app role:e2e'),
          project(
            'acme-web',
            'scope:acme type:app visibility:public platform:web',
            {
              root: 'apps/web',
              projectType: 'application',
            },
          ),
          project('megamono', 'scope:shared type:app', { root: '.megamono' }),
          project('megamono-docs', 'scope:shared type:util', { root: 'docs' }),
        ],
        ports: { web: 4200 },
        specs: new Map([['acme-web', ['spec-a', 'spec-b']]]),
      }),
    );
    expect(part(map, 'Projects')).toBe(
      [
        '| Project | Root | Type | Platform | Port | Specs |',
        '| --- | --- | --- | --- | --- | --- |',
        '| acme-web | apps/web | app (public) | web | 4200 | spec-a, spec-b |',
        '| acme-Z | libs/acme-Z | feature | — | — | — |',
        '| acme-b | libs/acme-b | feature | — | — | — |',
        '| acme-data | libs/acme-data | data | — | — | — |',
        '| acme-util | libs/acme-util | util | — | — | — |',
        '| shared-ui | libs/shared-ui | ui | web | — | — |',
        '| zeta | libs/zeta | — | — | — | — |',
        '',
        'Scopes: `acme`, `shared`.',
      ].join('\n'),
    );
  });

  it('renders the same bytes whatever order the inputs arrive in', () => {
    const projects = manyProjects(30, 4);
    const forward = renderMap(context({ projects }));
    expect(renderMap(context({ projects: [...projects].reverse() }))).toBe(
      forward,
    );
  });

  it('keeps every value inside its cell and the section delimiters', () => {
    const map = renderMap(
      context({
        projects: [project('a|b', 'scope:acme type:util')],
        skills: [
          {
            name: 'odd',
            description: 'Split | this\nline <!-- megamono map end --> here',
          },
        ],
      }),
    );
    expect(map).toContain('| a\\|b | libs/a\\|b |');
    expect(map).toContain(
      '| odd | Split \\| this line &lt;!-- megamono map end --> here |',
    );
  });

  it('switches to one row per scope above 40 projects', () => {
    const forty = renderMap(context({ projects: manyProjects(40, 3) }));
    expect(part(forty, 'Projects')).toContain('| Project | Root |');

    const map = renderMap(context({ projects: manyProjects(41, 3) }));
    expect(part(map, 'Projects')).toBe(
      [
        '| Scope | Projects | By type |',
        '| --- | --- | --- |',
        '| product-0 | 14 | 3 app, 3 feature, 2 ui, 3 data, 3 util |',
        '| product-1 | 14 | 3 app, 3 feature, 3 ui, 2 data, 3 util |',
        '| product-2 | 13 | 3 app, 2 feature, 3 ui, 3 data, 2 util |',
        '',
        'List a scope\'s projects with `npm exec -- nx show projects --projects="tag:scope:<scope>"`.',
      ].join('\n'),
    );
  });

  it('says how many projects have notes when it has no row for each', () => {
    const projects = manyProjects(41, 3);
    const paths = (count: number) =>
      new Map(
        projects
          .slice(0, count)
          .map(({ name, root }) => [name, `${root}/AGENTS.md`]),
      );
    const map = (count: number) =>
      renderMap(context({ projects, notePaths: paths(count) }));
    expect(map(2)).toContain(
      '2 projects have notes in an `AGENTS.md` of their own.',
    );
    expect(map(1)).toContain(
      '1 project has notes in an `AGENTS.md` of its own.',
    );
    expect(map(0)).not.toContain('notes in an');
  });

  it('does not count e2e or Megamono projects toward the 40', () => {
    const map = renderMap(
      context({
        projects: [
          ...manyProjects(40, 3),
          project('web-e2e', 'scope:acme', { projectType: 'application' }),
          project('megamono', 'scope:shared', { root: '.megamono' }),
        ],
      }),
    );
    expect(part(map, 'Projects')).toContain('| Project | Root |');
  });

  it('drops skill descriptions only when the map is still over 8 KB', () => {
    const projects = manyProjects(41, 3);
    const fits = renderMap(context({ projects, skills: manySkills(20) }));
    expect(part(fits, 'Skills')).toContain('| Skill | Use when |');

    const map = renderMap(context({ projects, skills: manySkills(80) }));
    expect(part(map, 'Skills')).toMatch(/^In `\.agents\/skills`: skill-0, /);
    expect(mapBytes(map)).toBeLessThan(8192);
  });

  it.each([1, 8, 200])(
    'stays under 8 KB with 200 projects in %i scopes',
    (scopes) => {
      const map = renderMap(
        context({
          projects: manyProjects(200, scopes),
          skills: manySkills(80),
        }),
      );
      expect(mapBytes(map)).toBeLessThan(8192);
    },
  );

  it('shortens in a fixed order', () => {
    const named = { databases: 'names', services: 'names' };
    const counted = { databases: 'count', services: 'names' };
    expect(mapForms(40, 40)).toEqual([
      { projects: 'rows', ...named, skills: 'descriptions' },
      { projects: 'rows', ...named, skills: 'names' },
      { projects: 'scopes', ...counted, skills: 'names' },
      {
        projects: 'count',
        databases: 'count',
        services: 'count',
        skills: 'count',
      },
    ]);
    expect(mapForms(41, 41)[0]).toEqual({
      projects: 'scopes',
      ...counted,
      skills: 'descriptions',
    });
  });

  it('counts databases above 40, and services only when nothing else fits', () => {
    const databases = (count: number) =>
      Object.fromEntries(
        Array.from({ length: count }, (_, index) => [
          `database-${index}`,
          {
            adapter: 'prisma' as const,
            project: `acme-prisma-database-${index}`,
          },
        ]),
      );
    const names = Array.from({ length: 900 }, (_, index) => `service-${index}`);
    const services = (map: string) => part(map, 'Services');

    const forty = renderMap(context({ databases: databases(40) }));
    expect(services(forty)).toContain('Database `database-39` (Prisma)');

    const many = renderMap(
      context({
        databases: databases(150),
        services: { runner: 'none', names: ['postgres'] },
      }),
    );
    expect(services(many)).toBe(
      'Services: postgres. Databases: 150, listed in `megamono.json`.',
    );
    expect(mapBytes(many)).toBeLessThan(8192);

    const most = renderMap(
      context({ services: { runner: 'none', names }, skills: manySkills(80) }),
    );
    expect(services(most)).toBe('Services: 900, listed in `megamono.json`.');
    expect(mapBytes(most)).toBeLessThan(8192);
  });

  it('keeps every value, and says which need a package first', () => {
    const generators = new Map<string, AgentGenerator>([
      [
        'app',
        {
          name: 'app',
          required: [],
          options: { type: { enum: ['web', 'site', 'api', 'desktop'] } },
        },
      ],
      ['library', { name: 'library', required: [], options: { name: {} } }],
    ]);
    const structure = (...packages: string[]) =>
      part(
        renderMap(context({ generators, packages: new Set(packages) })),
        'Add structure with',
      );

    const none = structure('@nx/js');
    expect(none).toContain('| type: web, site, api, desktop |');
    expect(none).toContain('plugin:library --name=<name>`');
    expect(none).toContain(
      'Before you run these, add the package to the root `package.json` and install it, or they fail: web, site (`@nx/next`); api (`@nx/nest`); a library (`@nx/eslint`).',
    );

    const all = structure('@nx/js', '@nx/eslint', '@nx/next', '@nx/nest');
    expect(all).toContain('| type: web, site, api, desktop |');
    expect(all).toContain('plugin:library --name=<name>`');
    expect(all).not.toContain('Before you run these');
  });

  it('lists services and databases by name only', () => {
    const map = renderMap(
      context({
        services: {
          runner: 'springbar',
          names: ['postgres', 'redis'],
          runnerFile: 'springbar.toml',
        },
        databases: {
          primary: { adapter: 'prisma', project: 'acme-prisma-primary' },
        },
      }),
    );
    expect(part(map, 'Services')).toBe(
      'Runner: Springbar (`springbar.toml`). Services: postgres, redis. Database `primary` (Prisma) lives in `acme-prisma-primary`.',
    );
    expect(renderMap(context())).not.toContain('### Services');
  });

  it('takes structure options and values from the schema', () => {
    const generators = new Map([
      [
        'library',
        {
          name: 'library',
          required: ['name', 'owner'],
          options: {
            name: {},
            type: { enum: ['util', 'ui'] },
            owner: {},
          },
        },
      ],
    ]);
    // `--scope` isn't in this schema, `owner` is required, and there's no `yes`.
    expect(
      part(renderMap(context({ generators })), 'Add structure with'),
    ).toContain(
      '| A library | `npm exec -- nx g @megamono/plugin:library --name=<name> --type=<type> --owner=<owner>` | type: util, ui |',
    );
  });

  it('names only targets that some project has', () => {
    const map = renderMap(
      context({
        projects: [
          project('megamono', 'scope:shared', {
            root: '.megamono',
            targets: ['check'],
          }),
          project('acme-a', 'scope:acme', { targets: ['build'] }),
          project('acme-b', 'scope:acme', { targets: ['lint'] }),
        ],
      }),
    );
    expect(part(map, 'Verify')).toBe(
      [
        '1. `npm exec -- nx run megamono:check`',
        '2. `npm exec -- nx affected -t lint build`',
      ].join('\n'),
    );
  });
});

describe('skill descriptions', () => {
  it.each([
    ['Use for X. Then Y.', 'Use for X'],
    ['Use for X, e.g. a thing. Then Y.', 'Use for X, e.g. a thing'],
    ['No full stop', 'No full stop'],
    ['Really? Yes.', 'Really?'],
    ['', ''],
  ])('keeps the first sentence of %j', (description, expected) => {
    expect(useWhen(description)).toBe(expected);
  });

  it('cuts at 100 characters on a word boundary', () => {
    const cut = useWhen(`${'word '.repeat(40)}end.`);
    expect(cut).toBe(`${'word '.repeat(19)}word…`);
    expect(cut.length).toBeLessThanOrEqual(100);
    expect([...useWhen('é'.repeat(150))]).toHaveLength(100);
  });
});

describe('the documentation index', () => {
  it('reads accepted specs per project', () => {
    const specs = readAcceptedSpecs(
      [
        '# Repository documentation index',
        '',
        '| ID | Type | Status | Visibility | Projects | Topics | Summary |',
        '| --- | :-- | --- | --- | --- | --- | --- |',
        '| [`spec-b`](b.md) | spec | accepted | internal | web, api | docs | A \\| B |',
        '| [`spec-a`](a.md) | spec | accepted | internal | web | docs | One |',
        '| [`spec-c`](c.md) | spec | draft | internal | web | docs | One |',
        '| [`plan-a`](p.md) | plan | accepted | internal | web | docs | One |',
        '',
      ].join('\n'),
    );
    expect([...specs]).toEqual([
      ['web', ['spec-a', 'spec-b']],
      ['api', ['spec-b']],
    ]);
  });
});
