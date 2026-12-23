import {
  AGENTS_FINDINGS,
  agentsFreshness,
  agentsProjectsInGraph,
} from '../../agents/freshness';
import type { AgentsSectionId } from '../../agents/sections';
import { workspaceFilesInTree } from '../../agents/tree';
import { AGENTS_PATH } from '../../agents/types';
import {
  readArtifactRegistry,
  writeArtifactRegistry,
} from '../../managed-artifacts';
import type { TidyContext, TidyFinding, TidyFix } from '../types';

const IDS = Object.keys(AGENTS_FINDINGS) as readonly AgentsSectionId[];

/** What the staged copy of the workspace should say in AGENTS.md. */
function freshness(
  { graph, tree }: TidyContext,
  only?: readonly AgentsSectionId[],
) {
  return agentsFreshness(
    workspaceFilesInTree(tree),
    readArtifactRegistry(tree),
    agentsProjectsInGraph(graph),
    only,
  );
}

/** Writes the sections that are out of date, and returns them as findings. */
function render(
  context: TidyContext,
  only?: readonly AgentsSectionId[],
): readonly TidyFinding[] {
  const { sections, source, original, registry } = freshness(context, only);
  if (source === null || source === original) return [];
  context.tree.write(AGENTS_PATH, source);
  writeArtifactRegistry(context.tree, registry);
  return sections
    .filter(({ state }) => state === 'stale')
    .map(({ id }) => {
      const { code, message } = AGENTS_FINDINGS[id];
      return { source: 'survey', code, message, path: AGENTS_PATH };
    });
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
    if (!id || freshness(context, [id]).sections[0]?.state !== 'stale') return;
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
