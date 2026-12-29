import { code, escapeText } from './agents/text';

/** One project that depends on another, or that it depends on. */
export interface ExplainNeighbor {
  readonly name: string;
  readonly root: string;
  /** Its `type:` tags without the prefix, usually one. */
  readonly typeTags: readonly string[];
  /** Why Nx links them: `static`, `dynamic` or `implicit`. */
  readonly edges: readonly string[];
}

export interface ExplainDependent extends ExplainNeighbor {
  /** Accepted specs that allow the dependency. */
  readonly declaredIn: readonly string[];
  /** A project that holds end-to-end tests. */
  readonly e2e: boolean;
}

export interface ExplainTask {
  readonly name: string;
  readonly description?: string;
  /** It keeps running until it's stopped. */
  readonly continuous: boolean;
  /** The task that Nx split this one from. */
  readonly partOf?: string;
  /** The project that holds the task, when it's another one. */
  readonly inProject?: string;
}

export interface ExplainServices {
  /** Always the whole repository: megamono.json doesn't list them by project. */
  readonly appliesTo: 'repository';
  readonly runner: string;
  readonly names: readonly string[];
}

export interface ExplainDocument {
  readonly id: string;
  readonly type: string;
  readonly status: string;
  readonly title: string;
  /** The date in the document, which isn't when it last changed. */
  readonly date: string;
  /**
   * When Git last recorded a change. Only for a plan in progress, and left out
   * when Git can't tell.
   */
  readonly lastChangedAt?: string;
  /** Since that change. */
  readonly ageDays?: number;
  readonly path: string;
}

export interface ExplainDocs {
  readonly index: string;
  /** Whether INDEX.md lists exactly these documents as they are now. */
  readonly indexStatus: 'current' | 'stale' | 'missing';
  /** Files that couldn't be read as documents, so they're missing here. */
  readonly unreadable: readonly string[];
}

export interface ExplainFinding {
  readonly check: string;
  /** The check's name in plain words. */
  readonly label: string;
  readonly state: string;
  readonly summary: string;
  /** The skill or command that deals with it, when the report names one. */
  readonly next?: string;
}

export interface ExplainHealth {
  readonly path: string;
  /** `no-projects` is a report from a version that didn't save them. */
  readonly status: 'saved' | 'missing' | 'unreadable' | 'no-projects';
  readonly savedAt?: string;
  readonly ageDays?: number;
  /** Checks that were skipped or couldn't look at everything. */
  readonly incompleteChecks: readonly string[];
}

export interface ExplainProject {
  readonly name: string;
  readonly root: string;
  readonly typeTags: readonly string[];
  readonly platformTags: readonly string[];
  readonly scopeTags: readonly string[];
  readonly visibilityTags: readonly string[];
  /** Families that `megamono:check` requires and this project has no tag of. */
  readonly missingTags: readonly string[];
  readonly frameworks: readonly string[];
  readonly port: number | null;
  readonly dependsOn: readonly ExplainNeighbor[];
  readonly usedBy: readonly ExplainDependent[];
  readonly tasks: readonly ExplainTask[];
  readonly services: ExplainServices;
  /** Null when the repository doesn't use Megamono's documents. */
  readonly docs:
    (ExplainDocs & { readonly entries: readonly ExplainDocument[] }) | null;
  readonly health: ExplainHealth & {
    readonly findings: readonly ExplainFinding[];
  };
  /** The project's own AGENTS.md, or null. */
  readonly notes: string | null;
  /** Prints everything Nx knows about the project. */
  readonly nxCommand: string;
}

export interface ExplainScope {
  readonly scope: string;
  readonly types: readonly {
    readonly type: string;
    readonly projects: readonly string[];
  }[];
}

export interface ExplainWorkspace {
  readonly name: string;
  /** Without E2E projects, and without Megamono's own two. */
  readonly projectCount: number;
  readonly e2eProjects: readonly string[];
  readonly scopes: readonly ExplainScope[];
  readonly platforms: readonly string[];
  readonly services: ExplainServices;
  readonly docs:
    | (ExplainDocs & {
        readonly acceptedSpecs: readonly ExplainDocument[];
        readonly inProgressPlans: readonly ExplainDocument[];
        readonly openDecisions: readonly ExplainDocument[];
      })
    | null;
  readonly health: ExplainHealth & {
    readonly findingCount: number;
    readonly checks: readonly {
      readonly check: string;
      readonly label: string;
      readonly findingCount: number;
    }[];
  };
  /** Nx's task cache. Null when Nx can't say where it is. */
  readonly cache?: {
    readonly path: string;
    /** Whether every checkout of this repository uses it. */
    readonly shared: boolean;
  } | null;
  readonly startWith: {
    readonly doctor: string;
    readonly dev: readonly string[];
    readonly explain: string;
  };
}

interface ReportBase {
  readonly schemaVersion: 1;
  readonly type: 'megamono.explain';
}

interface Answer {
  readonly status: 'ok';
  /** What Nx plugins couldn't read. With any, the graph may lack something. */
  readonly graphWarnings: readonly string[];
}

/** Matches schemas/explain-report.schema.json. */
export type ExplainReport = ReportBase &
  (
    | (Answer & { readonly project: ExplainProject })
    | (Answer & { readonly workspace: ExplainWorkspace })
    | {
        readonly status: 'failed';
        /** Only when Nx made the graph, and the project isn't in it. */
        readonly graphWarnings?: readonly string[];
        readonly error: {
          readonly code: 'invalid-options' | 'preflight' | 'failed';
          readonly message: string;
        };
      }
  );

export type ExplainFormat = 'text' | 'md' | 'json';

type Body<Report> = Report extends unknown
  ? Omit<Report, keyof ReportBase>
  : never;

export function explainReport(body: Body<ExplainReport>): ExplainReport {
  return { schemaVersion: 1, type: 'megamono.explain', ...body };
}

export function explainExitCode(report: ExplainReport): number {
  return report.status === 'ok'
    ? 0
    : { 'invalid-options': 2, preflight: 3, failed: 1 }[report.error.code];
}

/** A few words. Text prints them as they are, and Markdown can link them. */
interface Words {
  readonly text: string;
  readonly code?: boolean;
  /** From the repository's root. */
  readonly href?: string;
}
type Phrase = readonly (string | Words)[];

/** One labelled part. Text and Markdown both come from these. */
interface Part {
  readonly label: string;
  /** Joined with commas, or one on each line. */
  readonly layout: 'list' | 'lines';
  readonly items: readonly Phrase[];
  /** What Markdown lists in place of `items`. Empty leaves the part out. */
  readonly markdown?: readonly Phrase[];
}

interface Page {
  readonly title: string;
  readonly facts: readonly (readonly string[])[];
  readonly parts: readonly Part[];
}

const WIDTH = 80;
const LABEL = 14;
/** More documents than this are counted, and INDEX.md lists them all. */
const MAX_DOCUMENTS = 10;
export const MAX_OVERVIEW_LINES = 40;

const name = (text: string): Words => ({ text, code: true });
const plural = (count: number, one: string, many = `${one}s`) =>
  `${count} ${count === 1 ? one : many}`;
const daysAgo = (days: number) =>
  days === 0 ? 'today' : `${plural(days, 'day')} ago`;

/** Names and summaries can hold anything, so keep them to one plain line. */
function plain(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(/[\u0000-\u001f\u007f-\u009f\s]+/g, ' ').trim();
}

function neighborPhrase(
  neighbor: ExplainNeighbor & Partial<ExplainDependent>,
): Phrase {
  const imported = neighbor.edges.some((edge) => edge !== 'implicit');
  const details = [
    neighbor.typeTags.join(' + ') || 'no type tag',
    ...(imported || neighbor.edges.length === 0 ? [] : ['implicit']),
    ...(imported || !neighbor.declaredIn?.length
      ? []
      : [`declared in ${neighbor.declaredIn.join(', ')}`]),
  ];
  return [name(neighbor.name), ` (${details.join(', ')})`];
}

function taskPhrases(
  tasks: readonly ExplainTask[],
  descriptions: boolean,
): readonly Phrase[] {
  return tasks
    .filter(({ partOf }) => partOf === undefined)
    .map((task) => {
      const parts = tasks.filter(({ partOf }) => partOf === task.name).length;
      const notes = [
        ...(task.continuous ? ['continuous'] : []),
        ...(parts > 0 ? [`in ${plural(parts, 'part')}`] : []),
      ];
      return [
        name(task.name),
        ...(task.inProject ? [' → ', name(task.inProject)] : []),
        ...(notes.length > 0 ? [` (${notes.join(', ')})`] : []),
        ...(descriptions && task.description ? [`: ${task.description}`] : []),
      ];
    });
}

function servicesPart({ names, runner }: ExplainServices): Part {
  const run = runner === 'none' ? '' : ` (${runner})`;
  return {
    label: 'Services',
    layout: 'lines',
    items: [
      names.length > 0
        ? [`${names.join(', ')}${run}, for the whole repository`]
        : ['none in megamono.json'],
    ],
  };
}

function documentPhrase({
  id,
  status,
  title,
  ageDays,
  path,
}: ExplainDocument): Phrase {
  const updated = ageDays === undefined ? '' : `, updated ${daysAgo(ageDays)}`;
  return [{ text: id, href: path }, ` ${title} (${status}${updated})`];
}

const indexLink = ({ index, indexStatus }: ExplainDocs): Words => ({
  text: index,
  ...(indexStatus === 'missing' ? {} : { href: index }),
});

/** What keeps the documents above from being the whole truth. */
function docsProblems(docs: ExplainDocs): readonly Phrase[] {
  return [
    ...(docs.unreadable.length > 0
      ? [
          [
            `${plural(docs.unreadable.length, 'file')} couldn't be read as a document: ${docs.unreadable.slice(0, 3).join(', ')}${docs.unreadable.length > 3 ? ' and more' : ''}`,
          ],
        ]
      : []),
    ...(docs.indexStatus === 'current'
      ? []
      : [
          [
            indexLink(docs),
            docs.indexStatus === 'missing' ? ' is missing' : ' is out of date',
          ],
        ]),
  ];
}

const NO_DOCS: Phrase = ["this repository doesn't use Megamono's documents"];

function healthProblem({ status, path }: ExplainHealth): Phrase | undefined {
  if (status === 'missing')
    return ['No health report yet; run ', name('megamono health'), '.'];
  if (status === 'unreadable')
    return [`${path} can't be read; run `, name('megamono health'), ' again.'];
  if (status === 'no-projects')
    return [
      "The saved report doesn't say which projects it's about; run ",
      name('megamono health'),
      ' again.',
    ];
  return undefined;
}

const age = ({ ageDays = 0 }: ExplainHealth): string => daysAgo(ageDays);

function incomplete({ incompleteChecks }: ExplainHealth): readonly Phrase[] {
  return incompleteChecks.length > 0
    ? [[`Not fully checked: ${incompleteChecks.join(', ')}`]]
    : [];
}

const warningPhrases = (warnings: readonly string[]): readonly Phrase[] => [
  ...warnings.slice(0, 3).map((warning) => [warning]),
  ...(warnings.length > 3
    ? [[`and ${warnings.length - 3} more in `, name('--json')]]
    : []),
];

/** First, because everything after it may be missing something. */
function graphPart(warnings: readonly string[]): readonly Part[] {
  return warnings.length === 0
    ? []
    : [
        {
          label: 'Incomplete',
          layout: 'lines',
          items: [
            [
              "Nx couldn't read everything, so projects, uses or tasks may be missing. The reason is below. If a tool is missing, ",
              name('megamono doctor'),
              ' says how to install it.',
            ],
            ...warningPhrases(warnings),
          ],
        },
      ];
}

function projectPage(project: ExplainProject): Page {
  const { docs, health } = project;
  const tags = (
    [
      ['type', project.typeTags],
      ['platform', project.platformTags],
      ['scope', project.scopeTags.map((scope) => `scope:${scope}`)],
      ['visibility', project.visibilityTags],
    ] as const
  ).flatMap(([family, values]) =>
    values.length > 0
      ? [values.join(' + ')]
      : project.missingTags.includes(family)
        ? [`no ${family} tag`]
        : [],
  );
  // Tests for this project are under Tasks, so they aren't repeated here.
  const tested = project.tasks.flatMap(({ inProject }) => inProject ?? []);
  const usedBy = project.usedBy.filter(({ name }) => !tested.includes(name));
  const more: Phrase = ['More: ', name(project.nxCommand)];
  return {
    title: project.name,
    facts: [
      tags,
      [
        project.root,
        ...(project.frameworks.length > 0
          ? [project.frameworks.join(' + ')]
          : []),
        ...(project.port === null ? [] : [`port ${project.port}`]),
      ],
    ],
    parts: [
      {
        label: 'Depends on',
        layout: 'list',
        items:
          project.dependsOn.length > 0
            ? project.dependsOn.map(neighborPhrase)
            : [['no other project']],
      },
      {
        label: 'Used by',
        layout: 'list',
        items:
          usedBy.length > 0
            ? usedBy.map(neighborPhrase)
            : [[tested.length > 0 ? 'only its E2E tests' : 'no other project']],
      },
      {
        label: 'Tasks',
        layout: 'list',
        items:
          project.tasks.length > 0
            ? taskPhrases(project.tasks, false)
            : [['none']],
        markdown: [...taskPhrases(project.tasks, true), more],
      },
      servicesPart(project.services),
      {
        label: 'Docs',
        layout: 'lines',
        items: !docs
          ? [NO_DOCS]
          : [
              ...(docs.entries.length > 0
                ? docs.entries.slice(0, MAX_DOCUMENTS).map(documentPhrase)
                : [['none about this project']]),
              ...(docs.entries.length > MAX_DOCUMENTS
                ? [
                    [
                      `and ${docs.entries.length - MAX_DOCUMENTS} more in `,
                      indexLink(docs),
                    ],
                  ]
                : []),
              ...docsProblems(docs),
            ],
      },
      {
        label: 'Health',
        layout: 'lines',
        items: [
          healthProblem(health) ?? [
            `${health.findings.length > 0 ? plural(health.findings.length, 'finding') : 'no findings'}, saved ${age(health)}`,
          ],
          ...health.findings.map(({ label, summary, next }): Phrase => [
            `${label}: ${summary}`,
            ...(next ? [' → ', name(next)] : []),
          ]),
          ...incomplete(health),
        ],
      },
      ...(project.notes
        ? [
            {
              label: 'Notes',
              layout: 'lines' as const,
              items: [[{ text: project.notes, href: project.notes }]],
            },
          ]
        : []),
      // Markdown has this under Tasks.
      {
        label: 'More',
        layout: 'lines',
        items: [[name(project.nxCommand)]],
        markdown: [],
      },
    ],
  };
}

/** How much the overview says about each scope, from most to least. */
type OverviewForm = 'names' | 'counts' | 'few';

function workspacePage(workspace: ExplainWorkspace, form: OverviewForm): Page {
  const { cache, docs, health, scopes, startWith } = workspace;
  const shown = form === 'few' ? scopes.slice(0, 10) : scopes;
  const scopePart = ({ scope, types }: ExplainScope): Part => ({
    label: scope || 'no scope tag',
    layout: 'lines',
    items:
      form === 'names'
        ? types.map(({ type, projects }) => [
            `${type || 'no type tag'}: `,
            ...projects.flatMap((project, index) => [
              ...(index > 0 ? [', '] : []),
              name(project),
            ]),
          ])
        : [
            [
              types
                .map(
                  ({ type, projects }) =>
                    `${projects.length} ${type || 'with no type tag'}`,
                )
                .join(', '),
            ],
          ],
  });
  const dev = startWith.dev.slice(0, form === 'names' ? 5 : 3);
  const named = scopes.filter(({ scope }) => scope !== '').length;
  return {
    title: workspace.name,
    facts: [
      [
        `${plural(workspace.projectCount, 'project')}${named > 0 ? ` in ${plural(named, 'scope')}` : ''}`,
        ...(workspace.e2eProjects.length > 0
          ? [plural(workspace.e2eProjects.length, 'E2E project')]
          : []),
      ],
    ],
    parts: [
      ...shown.map(scopePart),
      ...(shown.length < scopes.length
        ? [
            {
              label: 'More scopes',
              layout: 'lines' as const,
              items: [
                [
                  `${scopes.length - shown.length}, listed by `,
                  name('megamono explain --json'),
                ],
              ],
            },
          ]
        : []),
      {
        label: 'Platforms',
        layout: 'list',
        items:
          workspace.platforms.length > 0
            ? workspace.platforms.map((platform) => [platform])
            : [['none in megamono.json']],
      },
      servicesPart(workspace.services),
      {
        label: 'Docs',
        layout: 'lines',
        items: !docs
          ? [NO_DOCS]
          : [
              [
                [
                  plural(docs.acceptedSpecs.length, 'accepted spec'),
                  plural(docs.inProgressPlans.length, 'in-progress plan'),
                  plural(docs.openDecisions.length, 'open decision'),
                ].join(', '),
                ', in ',
                indexLink(docs),
              ],
              ...docsProblems(docs),
            ],
      },
      {
        label: 'Health',
        layout: 'lines',
        items: [
          healthProblem(health) ?? [
            health.findingCount === 0
              ? `no findings, saved ${age(health)}`
              : `${plural(health.findingCount, 'finding')}, saved ${age(health)}: ${health.checks.map(({ label, findingCount }) => `${findingCount} ${label}`).join(', ')}`,
          ],
          ...incomplete(health),
        ],
      },
      ...(cache
        ? [
            {
              label: 'Cache',
              layout: 'lines' as const,
              items: [
                cache.shared
                  ? [`${cache.path}, shared by every checkout`]
                  : [
                      `${cache.path}, only for this checkout → `,
                      name('megamono cache status'),
                    ],
              ],
            },
          ]
        : []),
      {
        label: 'Start with',
        layout: 'lines',
        items: [
          [name(startWith.doctor)],
          ...dev.map((command) => [name(command)]),
          ...(dev.length < startWith.dev.length
            ? [[`and ${startWith.dev.length - dev.length} more dev tasks`]]
            : []),
          [name(startWith.explain)],
        ],
      },
    ],
  };
}

/** Break between words, so a long name stays whole and can be copied. */
function wrap(text: string, width: number): readonly string[] {
  const lines: string[] = [];
  let line = '';
  for (const word of text.split(' ')) {
    if (line && line.length + 1 + word.length > width) {
      lines.push(line);
      line = word;
    } else line = line ? `${line} ${word}` : word;
  }
  return [...lines, line];
}

const words = (phrase: Phrase): string =>
  plain(
    phrase
      .map((part) => (typeof part === 'string' ? part : part.text))
      .join(''),
  );

function pageText({ title, facts, parts }: Page): string {
  const [first = [], ...rest] = facts;
  return [
    ...[[title, ...first], ...rest].flatMap((fact) =>
      wrap(fact.map(plain).join(' · '), WIDTH),
    ),
    '',
    ...parts.flatMap(({ label, layout, items }) => {
      const lines =
        layout === 'list'
          ? wrap(items.map(words).join(', '), WIDTH - LABEL)
          : // A line that wraps goes two in, so the next item stands out.
            items.flatMap((item) =>
              wrap(words(item), WIDTH - LABEL - 2).map((line, index) =>
                index === 0 ? line : `  ${line}`,
              ),
            );
      const heading = plain(label);
      return heading.length < LABEL
        ? lines.map((line, index) =>
            `${(index === 0 ? heading : '').padEnd(LABEL)}${line}`.trimEnd(),
          )
        : [heading, ...lines.map((line) => ' '.repeat(LABEL) + line)];
    }),
  ].join('\n');
}

function markdownPhrase(phrase: Phrase): string {
  // Only what `escapeText` leaves: escaping a character twice brings it back.
  const escape = (text: string) =>
    escapeText(plain(text)).replace(/[\]*_>]/g, '\\$&');
  return phrase
    .map((part) => {
      if (typeof part === 'string') {
        // Trimming would join it to its neighbors.
        const [, before = '', text = '', after = ''] =
          /^(\s*)([\s\S]*?)(\s*)$/.exec(part) ?? [];
        return `${before && ' '}${text && escape(text)}${after && ' '}`;
      }
      const text = part.code ? code(plain(part.text)) : escape(part.text);
      return part.href
        ? `[${text}](${part.href.split('/').map(encodeURIComponent).join('/')})`
        : text;
    })
    .join('');
}

function pageMarkdown({ title, facts, parts }: Page): string {
  return [
    `# ${markdownPhrase([title])}`,
    facts
      .map((fact) => fact.map((text) => markdownPhrase([text])).join(' · '))
      .join('  \n'),
    ...parts
      .filter(({ markdown }) => markdown?.length !== 0)
      .map(({ label, layout, items, markdown }) => {
        const entries = markdown ?? items;
        const heading = `## ${markdownPhrase([label])}`;
        return `${heading}\n\n${
          entries.length === 1 || (layout === 'list' && !markdown)
            ? entries.map(markdownPhrase).join(', ')
            : entries.map((entry) => `- ${markdownPhrase(entry)}`).join('\n')
        }`;
      }),
  ].join('\n\n');
}

/**
 * The report as `--format` asks for it. A failure has its message, and under
 * it what Nx couldn't read.
 */
export function renderExplainReport(
  report: ExplainReport,
  format: ExplainFormat,
): string {
  if (format === 'json') return JSON.stringify(report, null, 2);
  if (report.status === 'failed')
    return [
      report.error.message,
      ...warningPhrases(report.graphWarnings ?? []).map(
        (phrase) => `- ${words(phrase)}`,
      ),
    ].join('\n');
  const print = format === 'md' ? pageMarkdown : pageText;
  const complete = (page: Page): Page => ({
    ...page,
    parts: [...graphPart(report.graphWarnings), ...page.parts],
  });
  if ('project' in report) return print(complete(projectPage(report.project)));
  // The text form decides, so both say the same.
  const { workspace } = report;
  const form =
    (['names', 'counts'] as const).find(
      (candidate) =>
        pageText(complete(workspacePage(workspace, candidate))).split('\n')
          .length <= MAX_OVERVIEW_LINES,
    ) ?? 'few';
  return print(complete(workspacePage(workspace, form)));
}
