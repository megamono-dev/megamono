import {
  AGENTS_FINDINGS,
  agentsFreshness,
  agentsProjectsInGraph,
  listPaths,
  PROJECT_NOTES_PART,
  staleNotes,
  type AgentsPart,
} from '../../agents/freshness';
import { writeNoteFiles } from '../../agents/generator';
import { workspaceFilesInTree } from '../../agents/tree';
import { AGENTS_PATH, agentsCommand } from '../../agents/types';
import {
  readArtifactRegistry,
  writeArtifactRegistry,
} from '../../managed-artifacts';
import { encodingProblem, isReadable } from '../../readable-text';
import type { TidyContext, TidyFinding, TidyFix, TidyProposal } from '../types';

const IDS = Object.keys(AGENTS_FINDINGS) as readonly AgentsPart[];

/**
 * What the staged copy of the workspace should say in AGENTS.md and the notes.
 * Tidy only deletes expired reports, so it leaves notes that nothing needs.
 */
function freshness(
  { graph, tree }: TidyContext,
  only?: readonly AgentsPart[],
  prune = false,
) {
  return agentsFreshness(
    workspaceFilesInTree(tree),
    readArtifactRegistry(tree),
    agentsProjectsInGraph(graph),
    only,
    { prune },
  );
}

/** Writes the sections that are out of date, and returns them as findings. */
function render(
  context: TidyContext,
  only?: readonly AgentsPart[],
): readonly TidyFinding[] {
  const { sections, source, original, notes, noteFiles, registry, changed } =
    freshness(context, only);
  if (!changed) return [];
  if (source !== null && source !== original)
    context.tree.write(AGENTS_PATH, source);
  writeNoteFiles(context.tree, noteFiles);
  writeArtifactRegistry(context.tree, registry);
  const [note] = staleNotes(notes);
  return [
    ...sections
      .filter(({ state }) => state === 'stale')
      .map(({ id }) => ({ id, path: AGENTS_PATH })),
    ...(note ? [{ id: PROJECT_NOTES_PART, path: note.path } as const] : []),
  ].map(({ id, path }) => {
    const { code, message } = AGENTS_FINDINGS[id];
    return { source: 'survey', code, message, path };
  });
}

function updateCommand({ graph, nx }: TidyContext): string {
  return agentsCommand(nx, Boolean(graph.nodes.megamono?.data.targets?.agents));
}

function planNotesFix(context: TidyContext): TidyProposal | undefined {
  const { changed, notes } = freshness(context, [PROJECT_NOTES_PART], true);
  if (!changed) return undefined;
  const stale = staleNotes(notes);
  // Only the whole job settles the finding, and part of this isn't for tidy.
  if (
    freshness(context, [PROJECT_NOTES_PART]).notes.length !== notes.length ||
    stale.some(({ state, problem }) => state === 'leftover' || problem)
  )
    return {
      safe: false,
      next: 'Projects were moved or removed, or their notes are no longer wanted. Commit first, then bring the notes in line. That deletes the ones nobody edited.',
      command: updateCommand(context),
    };
  return {
    safe: true,
    summary: `${AGENTS_FINDINGS[PROJECT_NOTES_PART].message}: ${listPaths(stale)}`,
    apply: () => {
      render(context, [PROJECT_NOTES_PART]);
    },
  };
}

/** Writes Megamono's own sections of AGENTS.md again, if nobody edited them. */
export const agentsMap: TidyFix = {
  id: 'agents-map',
  group: 'agents',
  codes: IDS.map((id) => AGENTS_FINDINGS[id].code),
  plan({ code }, context) {
    const id = IDS.find(
      (candidate) => AGENTS_FINDINGS[candidate].code === code,
    );
    if (id === PROJECT_NOTES_PART) return planNotesFix(context);
    if (!id || freshness(context, [id]).sections[0]?.state !== 'stale') return;
    if (!isReadable(workspaceFilesInTree(context.tree), AGENTS_PATH))
      return {
        safe: false,
        next: `${encodingProblem(AGENTS_PATH)}, then bring it up to date.`,
        command: updateCommand(context),
      };
    return {
      safe: true,
      summary: AGENTS_FINDINGS[id].message,
      apply: () => {
        render(context, [id]);
      },
    };
  },
  // The map lists projects, tags, skills and accepted specs.
  follow: (context) => render(context),
};
