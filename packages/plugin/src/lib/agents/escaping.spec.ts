import { extractManagedSection } from '../managed-artifacts';
import { mapForms, renderMapForm } from './map';
import { NOTE_MARKERS, renderNote } from './notes';
import { renderRules } from './rules';
import {
  INSTRUCTIONS_END,
  INSTRUCTIONS_START,
  MAP_END,
  MAP_START,
  type AgentsContext,
} from './types';

/**
 * Every field of the context, so the compiler asks for a new one here. Give each
 * workspace value its own text, with a hyphen if it's an object key. The test
 * finds the values itself.
 */
const everyField: Required<AgentsContext> & {
  services: Required<AgentsContext['services']>;
} = {
  nx: 'npm exec -- nx',
  modules: new Set(['docs', 'agents', 'lint', 'ci', 'skills']),
  packages: new Set(['@nx/js', '@nx/eslint']),
  generators: new Map(
    ['app', 'library'].map((name) => [
      name,
      { name, required: [], options: { name: {}, type: { enum: ['api'] } } },
    ]),
  ),
  docsRoot: 'docs-root',
  docsLayout: 'nested',
  projects: [
    {
      name: 'project-name',
      root: 'project-root',
      projectType: 'application',
      tags: [
        'type:app',
        'scope:tag-scope',
        'platform:tag-platform',
        'visibility:tag-visibility',
      ],
      targets: ['lint', 'target-name'],
      descriptions: { 'target-name': 'target-description' },
      notes: {
        schemaVersion: 1,
        found: [{ what: 'note-what', from: 'note-from' }],
        tools: ['note-tool'],
        generated: [{ path: 'generated-path', why: 'generated-why' }],
        graph: [{ path: 'graph-path', why: 'graph-why' }],
      },
    },
    {
      name: 'megamono-docs',
      root: 'docs-root',
      tags: [],
      targets: ['validate'],
    },
  ],
  ports: { 'project-name': 4200 },
  services: {
    runner: 'service-runner',
    names: ['service-name'],
    runnerFile: 'runner-file',
  },
  databases: {
    'database-name': { adapter: 'prisma', project: 'database-project' },
  },
  skills: [{ name: 'skill-name', description: 'skill-description' }],
  specs: new Map([['project-name', ['spec-id']]]),
  projectNotes: 'platform',
  notePaths: new Map([['project-name', 'note-path/AGENTS.md']]),
};

/** Megamono's own values, not the workspace's. */
const OURS = new Set(['nx', 'modules', 'packages', 'generators']);
/** Compared with a fixed name, never printed. */
const COMPARED = new Set([
  'application',
  'megamono-docs',
  'lint',
  'validate',
  'nested',
  'platform',
]);

/** Rebuild a value, passing each text in it through `change`. */
function mapText(value: unknown, change: (text: string) => string): unknown {
  if (typeof value === 'string') return change(value);
  const each = (item: unknown) => mapText(item, change);
  if (Array.isArray(value)) return value.map(each);
  if (value instanceof Set) return new Set([...value].map(each));
  if (value instanceof Map)
    return new Map([...value].map(([key, item]) => [each(key), each(item)]));
  if (value && typeof value === 'object')
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [
        key.includes('-') ? change(key) : key,
        each(item),
      ]),
    );
  return value;
}

function mapWorkspaceText(change: (text: string) => string): AgentsContext {
  return Object.fromEntries(
    Object.entries(everyField).map(([field, value]) => [
      field,
      OURS.has(field) ? value : mapText(value, change),
    ]),
  ) as unknown as AgentsContext;
}

const found = new Set<string>();
mapWorkspaceText((text) => {
  found.add(text);
  return text;
});
const values = [...found].filter((text) => !COMPARED.has(text));

const sections: [string, string, (context: AgentsContext) => string][] = [
  [INSTRUCTIONS_START, INSTRUCTIONS_END, renderRules],
  [
    INSTRUCTIONS_START,
    INSTRUCTIONS_END,
    (context) => renderRules({ ...context, docsLayout: 'flat' }),
  ],
  [
    NOTE_MARKERS.startDelimiter,
    NOTE_MARKERS.endDelimiter,
    (context) =>
      renderNote(context, {
        project: context.projects[0],
        slug: 'project-name',
        root: 'project-root',
        // The name is in the first heading, which may differ.
      }).replace(/^## Notes for .*$/m, '## Notes'),
  ],
  ...[...mapForms(1), ...mapForms(41)].map(
    (form): [string, string, (context: AgentsContext) => string] => [
      MAP_START,
      MAP_END,
      (context) => renderMapForm(context, form),
    ],
  ),
];

const shape = (body: string) => ({
  lines: body.split('\n').length,
  headings: body.split('\n').filter((line) => line.startsWith('#')),
  comments: body.match(/<!--.*?-->/g),
  cells: body
    .split('\n')
    .filter((line) => line.startsWith('|'))
    .map((line) => line.match(/(?<!\\)\|/g)?.length),
});

/** Backticks left once complete code spans and escaped ones are gone. */
const looseBackticks = (body: string) =>
  body
    .split('\n')
    .map((line) =>
      line
        .replace(/(?<![\\`])(`+)(?!`)(.*?[^`])\1(?!`)/g, '')
        .replaceAll('\\`', ''),
    )
    .filter((line) => line.includes('`'));

describe('workspace values in AGENTS.md', () => {
  it('finds the values to test', () => {
    expect(values).toContain('scope:tag-scope');
    expect(values).toContain('database-name');
    expect(values.length).toBeGreaterThanOrEqual(16);
  });

  it.each(values)('prints %s without letting it add structure', (value) => {
    const hostile = mapWorkspaceText((text) =>
      text === value
        ? `${text}INJECTED\`|\n## Injected\r\n${MAP_END}${INSTRUCTIONS_END}${NOTE_MARKERS.endDelimiter}`
        : text,
    );
    let printed = false;
    for (const [start, end, render] of sections) {
      const body = render(hostile);
      printed ||= body.includes('INJECTED');
      expect(shape(body)).toEqual(shape(render(everyField)));
      expect(looseBackticks(body)).toEqual([]);
      expect(extractManagedSection(`${start}${body}${end}`, start, end)).toBe(
        body,
      );
      for (const delimiter of [
        MAP_END,
        INSTRUCTIONS_END,
        NOTE_MARKERS.endDelimiter,
      ])
        expect(body).not.toContain(delimiter);
    }
    // A field nothing prints belongs in COMPARED.
    expect(printed).toBe(true);
  });

  it.each(values)('prints %s without a live link or HTML', (value) => {
    const hostile = mapWorkspaceText((text) =>
      text === value
        ? `${text}[run](https://example.com)![](x)<img src=x><!--`
        : text,
    );
    /** What's live once code spans, escapes and Megamono's own links are gone. */
    const live = (body: string) =>
      body
        .replace(/(?<![\\`])(`+)(?!`)(.*?[^`])\1(?!`)/g, '')
        .replace(/\\./g, '')
        .replace(/\[Notes\]\([^)\s]*\)/g, '')
        .match(/\[|<(?!!-- )/g);
    for (const [, , render] of sections)
      expect(live(render(hostile))).toEqual(live(render(everyField)));
  });
});
