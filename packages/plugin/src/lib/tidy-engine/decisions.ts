import { posix } from 'node:path';
import { readArtifactRegistry } from '../managed-artifacts';
import { RUNTIME_POLICY } from '../workspace-runtime';
import { lastCommitDay } from './git';
import type { TidyContext, TidyDecision, TidyFile, TidyFinding } from './types';

/** What the plan says about a finding that no safe fix resolves. */
export interface TidyGuide {
  /** What `--only` selects. Without one, only a full run lists it. */
  readonly group?: string;
  /** The name in the text plan, in place of the code. */
  readonly label?: string;
  readonly decide: (
    finding: TidyFinding,
    context: TidyContext,
  ) => Omit<TidyDecision, 'safe'>;
}

function list(values: readonly string[]): string {
  if (values.length < 2) return values[0] ?? '';
  return `${values.slice(0, -1).join(', ')} or ${values.at(-1)}`;
}

/** Edit distance, to find the ID someone probably meant. */
function distance(left: string, right: string): number {
  let row = Array.from({ length: right.length + 1 }, (_, index) => index);
  for (let i = 1; i <= left.length; i += 1) {
    const next = [i];
    for (let j = 1; j <= right.length; j += 1)
      next[j] = Math.min(
        next[j - 1] + 1,
        row[j] + 1,
        row[j - 1] + (left[i - 1] === right[j - 1] ? 0 : 1),
      );
    row = next;
  }
  return row[right.length];
}

function closestDocument(id: string, context: TidyContext) {
  const [best] = context.documents
    .map(({ data, relativePath }) => ({
      id: data.id,
      path: `${context.docsRoot}/${relativePath}`,
      score: distance(id, data.id),
    }))
    .sort((a, b) => a.score - b.score || a.id.localeCompare(b.id));
  return best && best.score <= Math.max(id.length, best.id.length) / 2
    ? best
    : undefined;
}

/** Scopes used next to a project, or named in its path. */
export function scopeCandidates(
  finding: TidyFinding,
  { graph }: TidyContext,
): readonly string[] {
  const root = finding.path ?? '';
  const parent = posix.dirname(root);
  const segments = new Set(root.split('/').flatMap((part) => part.split('-')));
  const scopes = Object.values(graph.nodes).flatMap(({ data }) =>
    (data.tags ?? [])
      .filter((tag) => tag.startsWith('scope:'))
      .map((tag) => ({ tag, near: posix.dirname(data.root) === parent })),
  );
  const candidates = scopes
    .filter(({ tag, near }) => near || segments.has(tag.slice(6)))
    .map(({ tag }) => tag);
  return [...new Set([...candidates.sort(), 'scope:shared'])];
}

/** The ID in the registry, which is what `workspace-eject` takes. */
function artifactId(finding: TidyFinding): string | undefined {
  const skill = /^\.agents\/skills\/([^/]+)$/.exec(finding.path ?? '')?.[1];
  return (
    (skill && `skill.${skill}`) ??
    /artifact ([a-z][a-z0-9.-]*[a-z0-9]) /.exec(finding.message)?.[1]
  );
}

const editedFile: TidyGuide = {
  group: 'managed',
  label: 'edited managed file',
  decide: (finding, { nx, tree }) => {
    const id = artifactId(finding);
    const summary = `${finding.path ?? finding.message} has been edited`;
    const artifact = readArtifactRegistry(tree).artifacts.find(
      (entry) => entry.id === id,
    );
    return artifact?.ejectable
      ? {
          summary,
          next: 'Undo the edit, or eject the file if you mean to keep it.',
          command: `${nx} g @megamono/plugin:workspace-eject ${id}`,
        }
      : { summary, next: 'Restore it from Git.' };
  },
};

const reinstall: TidyGuide = {
  group: 'managed',
  decide: (_, { nx }) => ({
    next: 'Restore it from Git, or run workspace-init to write it again.',
    command: `${nx} g @megamono/plugin:workspace-init --dry-run`,
  }),
};

const boundary: TidyGuide = {
  decide: () => ({
    next: 'Move the import, or the code it reaches.',
    skill: 'structure-review',
  }),
};

const brokenReference: TidyGuide = {
  group: 'docs',
  label: 'broken reference',
  decide: (finding, context) => {
    const match = finding.subject && closestDocument(finding.subject, context);
    return {
      summary: `${finding.path} refers to ${finding.subject}, which doesn't exist`,
      next: match
        ? `Did you mean ${match.id}? It's at ${match.path}.`
        : 'Fix the ID, or remove the reference.',
    };
  },
};

const publicReview: TidyGuide = {
  group: 'docs',
  decide: () => ({
    next: 'Review what the document makes public, then update visibility_reviewed_at.',
    skill: 'visibility-recheck',
  }),
};

function owners(files: readonly TidyFile[]): string {
  return files
    .map(({ path, writtenBy, probablyWrittenBy }) =>
      writtenBy
        ? `${path} (written by ${writtenBy})`
        : probablyWrittenBy
          ? `${path} (probably written by ${probablyWrittenBy})`
          : path,
    )
    .join(', ');
}

/** Files that more than one agent tool has a say in. Tidy never touches them. */
const otherTools: TidyGuide = {
  group: 'agents',
  decide: ({ files = [] }) => ({
    next: files.length
      ? `Change these with the tool that owns them: ${owners(files)}.`
      : 'Change it with the tool that owns it.',
  }),
};

const missingTag: TidyGuide = {
  group: 'tags',
  label: 'project tags',
  decide: (finding, context) => {
    const project = finding.project ?? finding.path;
    if (finding.subject === 'scope') {
      return {
        summary: `${project} has no scope tag`,
        next: `Is it ${list(scopeCandidates(finding, context))}?`,
        skill: 'structure-review',
      };
    }
    return {
      summary: finding.subject
        ? `${project} has no ${finding.subject} tag`
        : `${project}: ${finding.message}`,
      next: 'Choose the tags that say what this project is.',
      skill: 'structure-review',
    };
  },
};

const featureSpec: TidyGuide = {
  group: 'docs',
  label: 'feature spec',
  decide: () => ({
    next: "Name the spec that replaced it in the README, or decide whether the library is still needed. Tidy won't change either one.",
    skill: 'drift-check',
  }),
};

/** By finding code. These come before the health check's own guide below. */
export const CODE_GUIDES: Readonly<Record<string, TidyGuide>> = {
  'module-boundaries': boundary,
  'platform-boundary': boundary,
  'playstack-direction': boundary,
  'extension-runtime-policy': boundary,
  'require-tags': missingTag,
  'managed-artifact-modified': editedFile,
  'managed-skill-modified': editedFile,
  'managed-artifact-missing': reinstall,
  'managed-skill-missing': reinstall,
  'managed-skill-outdated': reinstall,
  'managed-skill-invalid-provenance': reinstall,
  'artifact-registry-missing': reinstall,
  'docs-reference-integrity': brokenReference,
  'docs-supersedes-integrity': brokenReference,
  'docs-public-review': publicReview,
  'docs-public-review-stale': publicReview,
  'docs-plan-location': {
    group: 'docs',
    decide: () => ({
      next: 'Say whether the plan is finished, then archive it if it is.',
      skill: 'plan-sync',
    }),
  },
  'feature-spec-missing': featureSpec,
  'feature-spec-retired': featureSpec,
  // Choosing a layout is a person's call, so these only name the command.
  'docs-layout-mismatch': {
    group: 'docs',
    label: 'docs layout',
    decide: () => ({
      next: 'Preview the move, or change docs.layout in megamono.json if the files are where you want them.',
      skill: 'docs-placement',
    }),
  },
  'docs-layout-nested-suggested': {
    group: 'docs',
    label: 'docs layout',
    decide: () => ({
      next: 'Preview the move, or keep the docs flat.',
      skill: 'docs-placement',
    }),
  },
  'docs-topic-vocabulary': {
    group: 'docs',
    decide: ({ subject }) => ({
      next: `Use a topic from the list, or add "${subject}" to topics.extend in megamono.json.`,
      skill: 'docs-placement',
    }),
  },
  'nx-cache-directory-set': {
    group: 'cache',
    label: 'Nx cache',
    decide: ({ path = 'nx.json' }) => ({
      next: `Take cacheDirectory out of ${path} to share one cache between checkouts, or keep it if you want the cache there.`,
    }),
  },
  'nx-cache-env-set': {
    group: 'cache',
    label: 'Nx cache',
    decide: ({ path }) => ({
      next: `Take the variable out of ${path ?? 'the file that sets it'}, or keep it if you want a cache for each checkout.`,
    }),
  },
  'cargo-cache-inputs': {
    group: 'cache',
    label: 'Cargo cache',
    decide: () => ({
      next: "Take cache and inputs for this target out of nx.json and the project's own files, so that @megamono/nx-cargo sets both.",
    }),
  },
  'nx-outdated': {
    group: 'cache',
    label: 'Nx version',
    decide: (_, { nx }) => ({
      next: 'Upgrade Nx, and read what its migrations change.',
      command: `${nx} migrate ${RUNTIME_POLICY.nx?.upgradeTo}`,
    }),
  },
  'skill-duplicate-name': otherTools,
  'skill-duplicate-copy': otherTools,
  'agents-gemini-context': otherTools,
  'workspace-dependencies': {
    decide: () => ({
      next: 'Declare the dependency where it is used, or agree on one version.',
      skill: 'dependency-review',
    }),
  },
};

export const HEALTH_GUIDES: Readonly<
  Record<NonNullable<TidyFinding['check']>, TidyGuide>
> = {
  'dependency-alignment': {
    label: 'dependency alignment',
    decide: ({ evidence = [] }) => ({
      next: `Agree on one version: ${evidence.join(', ')}.`,
      skill: 'dependency-review',
    }),
  },
  'spec-drift': {
    group: 'docs',
    label: 'spec drift',
    decide: ({ evidence = [] }) => ({
      next: evidence.length
        ? `Compare the spec with the code: ${evidence.join(', ')}.`
        : 'Compare the spec with the code.',
      skill: 'drift-check',
    }),
  },
  'stale-plans': {
    group: 'docs',
    label: 'stale plan',
    decide: ({ evidence = [] }) => {
      const changed = evidence
        .find((entry) => entry.startsWith('last changed: '))
        ?.slice('last changed: '.length, 'last changed: '.length + 10);
      return {
        next: changed
          ? `Last changed ${changed}. Update it, or say that it's finished.`
          : "Update it, or say that it's finished.",
        skill: 'plan-sync',
      };
    },
  },
  'orphaned-libraries': {
    label: 'orphaned library',
    decide: ({ project, path }, { root }) => {
      const changed = path && lastCommitDay(root, path);
      return {
        summary: `Nothing in the repository uses ${project}`,
        next: `${changed ? `Last changed ${changed}. ` : ''}Decide whether it's still needed. Tidy never deletes a library.`,
        skill: 'archive-review',
      };
    },
  },
  'integration-template-drift': {
    label: 'integration template',
    decide: () => ({
      next: 'Compare the integration with its template.',
      skill: 'dependency-review',
    }),
  },
};

const plain: TidyGuide = { decide: () => ({ next: 'Fix it by hand.' }) };
const plainDocument: TidyGuide = {
  group: 'docs',
  decide: () => ({
    next: 'Fix the document. The docs-placement skill has the rules.',
    skill: 'docs-placement',
  }),
};

export function guideFor(finding: TidyFinding): TidyGuide {
  return (
    CODE_GUIDES[finding.code] ??
    (finding.check && HEALTH_GUIDES[finding.check]) ??
    (finding.code.startsWith('docs-') ? plainDocument : plain)
  );
}
