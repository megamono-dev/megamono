import { docsLayoutPattern } from '../docs-layout';
import { code } from './text';
import {
  INSTRUCTIONS_END,
  INSTRUCTIONS_START,
  sectionBody,
  sectionBytes,
  type AgentsContext,
} from './types';

/** Every session loads this section, so it stays small. */
export const RULES_BUDGET_BYTES = 2560;

/**
 * One rule. To add one, append it to its part below and test it by ID in
 * `render.spec.ts`. Name a command only once it works in a generated workspace.
 */
export interface RuleLine {
  readonly id: string;
  /** Leave the line out when this returns false. */
  readonly when?: (context: AgentsContext) => boolean;
  readonly text: (context: AgentsContext) => string;
}

export interface RulePart {
  readonly id: string;
  readonly title: string;
  /** Leave the whole part out when this returns false. */
  readonly when?: (context: AgentsContext) => boolean;
  /** `list` is the default. A paragraph part joins its lines into one. */
  readonly layout?: 'list' | 'paragraph';
  readonly lines: readonly RuleLine[];
}

const hasDocs = ({ modules }: AgentsContext) => modules.has('docs');
const hasSkills = ({ modules }: AgentsContext) => modules.has('skills');

/** The parts, in the order spec 0020 gives them. */
export const RULE_PARTS: readonly RulePart[] = [
  {
    id: 'before-changing',
    title: 'Before you change anything',
    lines: [
      {
        id: 'worktree-start',
        text: () =>
          'Start with `megamono worktree add <branch>`, or `megamono worktree setup` in a worktree.',
      },
      {
        id: 'read-docs',
        when: hasDocs,
        text: ({ docsRoot }) =>
          `Read ${code(`${docsRoot}/INDEX.md`)}, then the accepted specs for the projects you're touching, their decisions and any in-progress plan.`,
      },
      {
        id: 'read-design',
        when: (context) => !hasDocs(context),
        text: ({ docsRoot }) =>
          `Read ${code(`${docsRoot}/DESIGN.md`)} and the repository guidance above.`,
      },
      {
        id: 'explain-project',
        text: () =>
          "Run `megamono explain <project> --format=md` before changing a project you haven't worked on.",
      },
      {
        id: 'ui-work',
        text: ({ docsRoot }) =>
          `Before UI work, read ${code(`${docsRoot}/DESIGN.md`)} and any ${code(`${docsRoot}/design/`)} handoff. If a visual reference and an accepted spec disagree, follow the spec and report it.`,
      },
    ],
  },
  {
    id: 'structure',
    title: 'Make structure with generators',
    lines: [
      {
        id: 'use-generators',
        text: (context) =>
          `Create apps, libraries${hasDocs(context) ? ', databases and documents' : ' and databases'} with the generators in the map. Never hand-write a \`project.json\`, path alias or tag set they can create.`,
      },
      {
        id: 'no-generator',
        text: () => 'If no generator fits, say so instead of improvising.',
      },
    ],
  },
  {
    id: 'checks',
    title: 'Rules the checks enforce',
    when: ({ modules }) => modules.has('lint'),
    lines: [
      {
        id: 'fix-structure',
        text: () => 'If one fails, fix the structure, never the rule.',
      },
      {
        id: 'tags',
        text: () =>
          'Tags: one `type:` and one `scope:` per project, one `platform:` if it runs, one `visibility:` per app.',
      },
      {
        id: 'types',
        text: () =>
          'Types import downward: app → feature → ui or data → util. No feature imports another.',
      },
      {
        id: 'scopes',
        text: () => 'A scope imports itself or `scope:shared`.',
      },
      {
        id: 'platforms',
        text: () =>
          'A platform imports itself or code with no platform: worker never imports node.',
      },
      {
        id: 'nest-features',
        text: () => 'Name Nest features `@<scope>/nest-<feature>`.',
      },
      {
        id: 'dev-only',
        text: () => 'Keep `@megamono/*` in the root `devDependencies`.',
      },
    ],
  },
  {
    id: 'documents',
    title: 'Documents',
    when: hasDocs,
    lines: [
      {
        id: 'docs-generators',
        text: (context) =>
          `Write them with the \`docs-*\` generators${hasSkills(context) ? ', where the `docs-placement` skill says' : ''}.`,
      },
      {
        id: 'docs-layout',
        text: ({ docsLayout, docsRoot }) =>
          `Specs go at ${code(docsLayoutPattern(docsLayout, 'spec', docsRoot))} and plans at ${code(docsLayoutPattern(docsLayout, 'plan', docsRoot))}.`,
      },
      {
        id: 'accepted-docs',
        text: (context) =>
          `Never edit an accepted spec or decision to match the code. ${hasSkills(context) ? 'Run the `drift-check` skill and report.' : 'Report the difference.'}`,
      },
      {
        id: 'docs-index',
        text: ({ nx }) =>
          `After adding or retitling one, run \`${nx} run megamono-docs:index\`.`,
      },
    ],
  },
  {
    id: 'finishing',
    title: 'Before you finish',
    lines: [
      {
        id: 'verify',
        text: () => 'Run the commands under Verify in the map, in order.',
      },
      {
        id: 'doctor',
        text: () =>
          'If a task fails because a tool, service or env name is missing, run `megamono doctor` first.',
      },
      {
        id: 'tidy',
        text: () =>
          'After structural work, run `megamono tidy`. Add `--yes` only if its plan is what you expect.',
      },
      {
        id: 'no-nx-reset',
        text: () =>
          "Don't run `nx reset` unasked: it clears every worktree's cache. Use `--skip-nx-cache`.",
      },
      {
        id: 'cache-fallback',
        text: () =>
          'If `megamono cache status` reports `nx-cache-fallback`, say so.',
      },
    ],
  },
  {
    id: 'affected-ci',
    title: 'Affected CI',
    when: ({ modules }) => modules.has('ci'),
    layout: 'paragraph',
    lines: [
      {
        id: 'base-and-head',
        text: () =>
          'CI checks out full history and runs `nrwl/nx-set-shas@v5` before `nx affected`. Preserve that base/head convention when changing workflows so pull requests, merge queues, and default-branch runs compute the correct project set.',
      },
    ],
  },
  {
    id: 'disagreements',
    title: 'When a check disagrees',
    layout: 'paragraph',
    lines: [
      {
        id: 'check-wins',
        text: () =>
          'The check wins. Report the mismatch so this file can be fixed.',
      },
    ],
  },
];

export function renderRules(context: AgentsContext): string {
  const parts = RULE_PARTS.filter((part) => part.when?.(context) ?? true)
    .map((part) => {
      const lines = part.lines
        .filter((line) => line.when?.(context) ?? true)
        .map((line) => line.text(context));
      return { ...part, lines };
    })
    .filter(({ lines }) => lines.length > 0)
    .map(
      ({ title, layout, lines }) =>
        `### ${title}\n\n${
          layout === 'paragraph'
            ? lines.join(' ')
            : lines.map((line) => `- ${line}`).join('\n')
        }`,
    );
  return sectionBody(['## Working in this repository', ...parts].join('\n\n'));
}

export function rulesBytes(body: string): number {
  return sectionBytes(body, INSTRUCTIONS_START, INSTRUCTIONS_END);
}
