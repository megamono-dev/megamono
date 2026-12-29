import { mappedProjects } from './context';
import { code, escapeText } from './text';
import {
  MAP_END,
  MAP_START,
  agentsCommand,
  compareText,
  sectionBody,
  sectionBytes,
  type AgentProject,
  type AgentsContext,
} from './types';

/** Every session loads this section, so it has a hard limit. */
export const MAP_BUDGET_BYTES = 8 * 1024;
/** Above this, the Projects table shows one row per scope. */
export const MAX_PROJECT_ROWS = 40;
/** Above this, databases are counted. Each one also has a project. */
export const MAX_DATABASES = 40;
const MAX_SKILL_DESCRIPTION = 100;
const TYPE_ORDER = ['app', 'feature', 'ui', 'data', 'util'];
const EMPTY = '—';

/** How much each part shows. A smaller form is used only to meet the budget. */
export interface MapForm {
  readonly projects: 'rows' | 'scopes' | 'count';
  readonly databases: 'names' | 'count';
  readonly services: 'names' | 'count';
  readonly skills: 'descriptions' | 'names' | 'count';
}

/**
 * One part of the map. To add one, write its `render` and put it in `MAP_PARTS`
 * where it should appear. Return undefined to leave the part out.
 */
export interface MapPart {
  readonly id: string;
  readonly title: string;
  readonly render: (
    context: AgentsContext,
    form: MapForm,
  ) => string | undefined;
}

function table(
  columns: readonly string[],
  rows: readonly (readonly string[])[],
): string {
  return [columns, columns.map(() => '---'), ...rows]
    .map((cells) => `| ${cells.join(' | ')} |`)
    .join('\n');
}

export function tagValues({ tags }: AgentProject, family: string): string[] {
  return tags
    .filter((tag) => tag.startsWith(`${family}:`))
    .map((tag) => tag.slice(family.length + 1))
    .sort(compareText);
}

/** An untagged application is still an app; other untagged projects have no type. */
export function projectType(project: AgentProject): string {
  return (
    tagValues(project, 'type')[0] ??
    (project.projectType === 'application' ? 'app' : '')
  );
}

export function projectScope(project: AgentProject): string {
  return tagValues(project, 'scope')[0] ?? '';
}

/** Types outside the known order follow it. */
function typeRank(type: string): number {
  const rank = TYPE_ORDER.indexOf(type);
  return rank < 0 ? TYPE_ORDER.length : rank;
}

export function compareTypes(left: string, right: string): number {
  return typeRank(left) - typeRank(right) || compareText(left, right);
}

/** Tagged scopes in order, then projects that have none. */
export function compareScopes(left: string, right: string): number {
  return Number(left === '') - Number(right === '') || compareText(left, right);
}

/** A path as the target of a Markdown link, whatever is in it. */
function linkTarget(path: string): string {
  return path
    .split('/')
    .map((part) =>
      encodeURIComponent(Buffer.from(part).toString()).replace(
        /[!'()*]/g,
        (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`,
      ),
    )
    .join('/')
    .replaceAll('%40', '@');
}

function noteLink(path: string | undefined): string {
  return path === undefined ? EMPTY : `[Notes](${linkTarget(path)})`;
}

/** The table only shows some projects, or none, so say where notes are. */
function noteCount(
  { notePaths }: AgentsContext,
  projects: AgentProject[],
): string[] {
  const count = projects.filter(({ name }) => notePaths?.has(name)).length;
  return count === 0
    ? []
    : [
        `${count} ${count === 1 ? 'project has' : 'projects have'} notes in an \`AGENTS.md\` of ${count === 1 ? 'its' : 'their'} own. Look for one in a project's folder before you change it.`,
      ];
}

function projectRows(context: AgentsContext, projects: AgentProject[]): string {
  const { notePaths } = context;
  const withNotes = projects.some(({ name }) => notePaths?.has(name));
  const rows = [...projects]
    .sort(
      (left, right) =>
        compareScopes(projectScope(left), projectScope(right)) ||
        compareTypes(projectType(left), projectType(right)) ||
        compareText(left.name, right.name),
    )
    .map((project) => {
      const type = projectType(project);
      const visibility = tagValues(project, 'visibility').join(', ');
      const portName = projectPortName(context.ports, project);
      const port = portName === undefined ? undefined : context.ports[portName];
      return [
        project.name,
        project.root,
        type && type === 'app' && visibility ? `${type} (${visibility})` : type,
        tagValues(project, 'platform').join(', '),
        port === undefined ? '' : String(port),
        ...(context.specs
          ? [(context.specs.get(project.name) ?? []).join(', ')]
          : []),
      ]
        .map((cell) => escapeText(cell) || EMPTY)
        .concat(withNotes ? [noteLink(notePaths?.get(project.name))] : []);
    });
  const scopes = [
    ...new Set(projects.flatMap((project) => tagValues(project, 'scope'))),
  ].sort(compareText);
  return [
    table(
      [
        'Project',
        'Root',
        'Type',
        'Platform',
        'Port',
        ...(context.specs ? ['Specs'] : []),
        ...(withNotes ? ['Notes'] : []),
      ],
      rows,
    ),
    ...(scopes.length > 0 ? [`Scopes: ${scopes.map(code).join(', ')}.`] : []),
  ].join('\n\n');
}

/**
 * `ports` in megamono.json uses the app's short name: its folder under `apps/`,
 * or its project name without the scope.
 */
export function projectPortName(
  ports: AgentsContext['ports'],
  project: AgentProject,
): string | undefined {
  if (projectType(project) !== 'app') return undefined;
  const scope = projectScope(project);
  const names = [
    project.name,
    ...(scope && project.name.startsWith(`${scope}-`)
      ? [project.name.slice(scope.length + 1)]
      : []),
    project.root.split('/').at(-1) ?? '',
  ];
  return names.find((candidate) => Object.hasOwn(ports, candidate));
}

function scopeRows(context: AgentsContext, projects: AgentProject[]): string {
  const scopes = new Map<string, AgentProject[]>();
  for (const project of projects) {
    const scope = projectScope(project);
    scopes.set(scope, [...(scopes.get(scope) ?? []), project]);
  }
  const rows = [...scopes]
    .sort(([left], [right]) => compareScopes(left, right))
    .map(([scope, members]) => {
      const counts = new Map<string, number>();
      for (const member of members) {
        const type = projectType(member);
        counts.set(type, (counts.get(type) ?? 0) + 1);
      }
      return [
        escapeText(scope) || EMPTY,
        String(members.length),
        [...counts]
          .sort(([left], [right]) => compareTypes(left, right))
          .map(([type, count]) => `${count} ${escapeText(type) || 'untyped'}`)
          .join(', '),
      ];
    });
  return [
    table(['Scope', 'Projects', 'By type'], rows),
    `List a scope's projects with \`${context.nx} show projects --projects="tag:scope:<scope>"\`.`,
    ...noteCount(context, projects),
  ].join('\n\n');
}

function renderProjects(
  context: AgentsContext,
  form: MapForm,
): string | undefined {
  const projects = mappedProjects(context);
  if (projects.length === 0) return 'None yet.';
  if (form.projects === 'count')
    return [
      `${projects.length} projects. List them with \`${context.nx} show projects\`.`,
      ...noteCount(context, projects),
    ].join('\n\n');
  return form.projects === 'scopes'
    ? scopeRows(context, projects)
    : projectRows(context, projects);
}

const PRODUCT_NAMES: Readonly<Record<string, string>> = {
  springbar: 'Springbar',
  prisma: 'Prisma',
  drizzle: 'Drizzle',
};

/** How to write a tool that megamono.json names in lowercase. */
export function productName(name: string): string {
  return PRODUCT_NAMES[name] ?? name;
}

function renderServices(
  { services, databases }: AgentsContext,
  form: MapForm,
): string | undefined {
  const label = (name: string) => escapeText(productName(name));
  const counted = (title: string, count: number) =>
    `${title}: ${count}, listed in \`megamono.json\`.`;
  const databaseEntries = Object.entries(databases);
  const facts = [
    ...(services.runner === 'none'
      ? []
      : [
          `Runner: ${label(services.runner)}${services.runnerFile ? ` (${code(services.runnerFile)})` : ''}.`,
        ]),
    ...(services.names.length > 0
      ? [
          form.services === 'count'
            ? counted('Services', services.names.length)
            : `Services: ${services.names.map(escapeText).join(', ')}.`,
        ]
      : []),
    ...(form.databases === 'count' && databaseEntries.length > 0
      ? [counted('Databases', databaseEntries.length)]
      : databaseEntries
          .sort(([left], [right]) => compareText(left, right))
          .map(
            ([name, { adapter, project }]) =>
              `Database ${code(name)} (${label(adapter)}) lives in ${code(project)}.`,
          )),
  ];
  return facts.length > 0 ? facts.join(' ') : undefined;
}

/**
 * One row of "Add structure with". To add one, append it to `STRUCTURE_ROWS`.
 * Options and values come from the generator's schema: an option it doesn't have
 * is dropped, one it requires is added, and the row disappears when the
 * generator doesn't resolve in this workspace. A generator that runs an Nx
 * plugin fails without it, so name those packages too: the line below the table
 * lists the ones this workspace doesn't have.
 */
export interface StructureRow {
  readonly label: string;
  /** Options to show, in order. */
  readonly options: readonly string[];
  /** Options whose allowed values are listed. */
  readonly values?: readonly string[];
  /** What to put in an option whose name doesn't say it. */
  readonly placeholders?: Readonly<Record<string, string>>;
  readonly generator?: string;
  /** Several generators that share a prefix, shown as `<prefix><kind>`. */
  readonly family?: {
    readonly prefix: string;
    readonly kinds: readonly string[];
  };
  /** Packages the generator loads from the workspace. */
  readonly needs?: readonly string[];
  /** The same for one of the listed values, when only some need a package. */
  readonly valueNeeds?: Readonly<Record<string, readonly string[]>>;
}

export const STRUCTURE_ROWS: readonly StructureRow[] = [
  {
    label: 'An app',
    generator: 'app',
    options: ['type', 'name', 'scope'],
    values: ['type'],
    valueNeeds: {
      web: ['@nx/next'],
      site: ['@nx/next'],
      api: ['@nx/nest'],
      worker: ['@megamono/nx-cloudflare'],
      mobile: ['@nx/expo'],
      apple: ['@megamono/nx-apple'],
      extension: ['@megamono/nx-extension', '@nx/eslint'],
    },
  },
  {
    label: 'A library',
    generator: 'library',
    options: ['name', 'scope', 'type'],
    values: ['type'],
    // Nx's library generator loads @nx/eslint, and won't fetch it in a dry run.
    needs: ['@nx/js', '@nx/eslint'],
  },
  {
    label: 'A feature with its spec and plan',
    generator: 'feature',
    options: ['name', 'app'],
    needs: ['@nx/js', '@nx/eslint'],
  },
  {
    label: 'A database',
    generator: 'database',
    options: ['name', 'adapter', 'scope'],
    values: ['adapter'],
  },
  {
    label: 'A document',
    family: {
      prefix: 'docs-',
      kinds: ['spec', 'decision', 'plan', 'research', 'audit'],
    },
    options: ['project', 'title'],
    placeholders: { spec: 'spec-id' },
  },
];

function allowedValues(
  { generators }: AgentsContext,
  row: StructureRow,
  option: string,
): string[] {
  const allowed = generators.get(row.generator ?? '')?.options[option]?.enum;
  return Array.isArray(allowed) ? allowed.map(String) : [];
}

function missingPackages(
  { packages }: AgentsContext,
  needs: readonly string[] = [],
): string[] {
  return needs.filter((name) => !packages.has(name));
}

function structureCells(
  context: AgentsContext,
  row: StructureRow,
): string[] | undefined {
  const { nx, generators } = context;
  const kinds = row.family
    ? row.family.kinds.filter((kind) =>
        generators.has(`${row.family?.prefix}${kind}`),
      )
    : [];
  const members = (
    row.family
      ? kinds.map((kind) => `${row.family?.prefix}${kind}`)
      : [row.generator ?? '']
  ).flatMap((name) => generators.get(name) ?? []);
  if (members.length === 0) return undefined;
  const everyMember = (option: string) =>
    members.every((member) => Object.hasOwn(member.options, option));
  const shown = [
    ...row.options.filter(everyMember),
    ...members[0].required.filter(
      (option) =>
        !row.options.includes(option) &&
        members.every(({ required }) => required.includes(option)),
    ),
  ];
  const flag = (option: string) =>
    `--${option}=<${row.placeholders?.[option] ?? option}>`;
  const flags = [
    ...shown.map(flag),
    // Without --yes, these stop at the plan when there's nobody to ask.
    ...(everyMember('yes') ? ['--yes'] : []),
  ];
  const target = row.family ? `${row.family.prefix}<kind>` : row.generator;
  const values = [
    ...(row.family ? [`kind: ${kinds.join(', ')}`] : []),
    ...(row.values ?? []).flatMap((option) => {
      const allowed = allowedValues(context, row, option);
      return allowed.length > 0 ? [`${option}: ${allowed.join(', ')}`] : [];
    }),
    ...(row.family
      ? members.flatMap((member, index) => {
          const extra = member.required.filter(
            (option) => !shown.includes(option),
          );
          return extra.length > 0
            ? [
                `${kinds[index]} also needs ${extra.map((option) => `\`${flag(option)}\``).join(' and ')}`,
              ]
            : [];
        })
      : []),
  ];
  return [
    row.label,
    `\`${nx} g @megamono/plugin:${target} ${flags.join(' ')}\``,
    values.join('; ') || EMPTY,
  ];
}

/**
 * What fails until the workspace has a package. The table still lists these:
 * spec 0020 asks for every value in the schema.
 */
function structureNeeds(context: AgentsContext): string | undefined {
  const waiting = new Map<string, string[]>();
  const add = (label: string, needs?: readonly string[]) => {
    const missing = missingPackages(context, needs)
      .map((name) => `\`${name}\``)
      .join(', ');
    if (missing) waiting.set(missing, [...(waiting.get(missing) ?? []), label]);
  };
  for (const row of STRUCTURE_ROWS) {
    if (!context.generators.has(row.generator ?? '')) continue;
    add(row.label.toLowerCase(), row.needs);
    for (const option of row.values ?? [])
      for (const value of allowedValues(context, row, option))
        add(value, row.valueNeeds?.[value]);
  }
  return waiting.size > 0
    ? `Before you run these, add the package to the root \`package.json\` and install it, or they fail: ${[
        ...waiting,
      ]
        .map(([packages, labels]) => `${labels.join(', ')} (${packages})`)
        .join('; ')}.`
    : undefined;
}

function renderStructure(context: AgentsContext): string | undefined {
  const rows = STRUCTURE_ROWS.flatMap((row) => {
    const cells = structureCells(context, row);
    return cells ? [cells] : [];
  });
  const needs = structureNeeds(context);
  return rows.length > 0
    ? [
        'Work on a branch and commit first. Add `--dry-run` to see the plan without writing anything.',
        table(['To add', 'Run', 'Values'], rows),
        ...(needs ? [needs] : []),
      ].join('\n\n')
    : undefined;
}

/** The first sentence, cut on a word boundary when it's too long. */
export function useWhen(description: string): string {
  const text = description.replace(/\s+/g, ' ').trim();
  const sentence = (
    /^.*?[.!?](?=\s+["'(`]?[A-Z]|$)/.exec(text)?.[0] ?? text
  ).replace(/\.$/, '');
  const characters = [...sentence];
  if (characters.length <= MAX_SKILL_DESCRIPTION) return sentence;
  // One character more than fits beside the ellipsis, to see where a word ends.
  const cut = characters.slice(0, MAX_SKILL_DESCRIPTION).join('');
  const boundary = cut.lastIndexOf(' ');
  const kept =
    boundary > 0
      ? cut.slice(0, boundary)
      : characters.slice(0, MAX_SKILL_DESCRIPTION - 1).join('');
  return `${kept.replace(/[\s,;:]+$/, '')}…`;
}

function renderSkills(
  { skills }: AgentsContext,
  form: MapForm,
): string | undefined {
  if (skills.length === 0) return undefined;
  if (form.skills === 'count')
    return `${skills.length} skills, in \`.agents/skills\`.`;
  if (form.skills === 'names')
    return `In \`.agents/skills\`: ${skills.map(({ name }) => escapeText(name)).join(', ')}.`;
  return table(
    ['Skill', 'Use when'],
    skills.map(({ name, description }) => [
      escapeText(name),
      escapeText(useWhen(description)) || EMPTY,
    ]),
  );
}

export function hasTarget(
  { projects }: AgentsContext,
  name: string,
  target: string,
): boolean {
  return projects.some(
    (project) => project.name === name && project.targets.includes(target),
  );
}

function renderVerify(context: AgentsContext): string | undefined {
  const { nx, projects, docsRoot } = context;
  const affected = ['lint', 'typecheck', 'test', 'build'].filter((target) =>
    projects.some(({ targets }) => targets.includes(target)),
  );
  const steps = [
    ...(hasTarget(context, 'megamono', 'check')
      ? [`\`${nx} run megamono:check\``]
      : []),
    ...(affected.length > 0
      ? [`\`${nx} affected -t ${affected.join(' ')}\``]
      : []),
    ...(hasTarget(context, 'megamono-docs', 'validate')
      ? [
          `\`${nx} run megamono-docs:validate\` when files in ${code(`${docsRoot}/`)} changed`,
        ]
      : []),
  ];
  return steps.length > 0
    ? steps.map((step, index) => `${index + 1}. ${step}`).join('\n')
    : undefined;
}

/** The parts, in the order spec 0020 gives them. */
export const MAP_PARTS: readonly MapPart[] = [
  { id: 'projects', title: 'Projects', render: renderProjects },
  { id: 'services', title: 'Services', render: renderServices },
  { id: 'structure', title: 'Add structure with', render: renderStructure },
  { id: 'skills', title: 'Skills', render: renderSkills },
  { id: 'verify', title: 'Verify', render: renderVerify },
];

export function renderMapForm(context: AgentsContext, form: MapForm): string {
  const parts = MAP_PARTS.flatMap(({ title, render }) => {
    const content = render(context, form);
    return content === undefined ? [] : [`### ${title}\n\n${content}`];
  });
  return sectionBody(
    [
      '## Repository map',
      `Generated by Megamono from the project graph and \`megamono.json\`. After changing structure by hand, run \`${agentsCommand(context.nx, hasTarget(context, 'megamono', 'agents'))}\`. \`megamono:check\` reports this section when it's out of date.`,
      ...parts,
    ].join('\n\n'),
  );
}

export function mapBytes(body: string): number {
  return sectionBytes(body, MAP_START, MAP_END);
}

/**
 * Forms to try, largest first. The first two are spec 0020's steps. The last two
 * only matter for workspaces whose names alone would pass the limit.
 */
export function mapForms(
  projectCount: number,
  databaseCount = 0,
): readonly MapForm[] {
  const full = {
    projects: projectCount > MAX_PROJECT_ROWS ? 'scopes' : 'rows',
    databases: databaseCount > MAX_DATABASES ? 'count' : 'names',
    services: 'names',
  } as const;
  const scopes = { projects: 'scopes', databases: 'count' } as const;
  return [
    { ...full, skills: 'descriptions' },
    { ...full, skills: 'names' },
    { ...full, ...scopes, skills: 'names' },
    {
      projects: 'count',
      databases: 'count',
      services: 'count',
      skills: 'count',
    },
  ];
}

export function renderMap(context: AgentsContext): string {
  let body = '';
  for (const form of mapForms(
    mappedProjects(context).length,
    Object.keys(context.databases).length,
  )) {
    body = renderMapForm(context, form);
    if (mapBytes(body) < MAP_BUDGET_BYTES) break;
  }
  return body;
}
