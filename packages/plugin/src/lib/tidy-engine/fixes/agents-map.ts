import {
  applyAgentsSections,
  renderAgentsSections,
  type AgentsSectionId,
} from '../../agents/sections';
import { readAgentsContext } from '../../agents/context';
import { workspaceFilesInTree } from '../../agents/tree';
import { AGENTS_PATH } from '../../agents/types';
import {
  hashArtifactBytes,
  readArtifactRegistry,
  writeArtifactRegistry,
  type ManagedArtifactRegistry,
} from '../../managed-artifacts';
import { isWorkspaceProjectRoot } from '../../resolved-projects';
import type { TidyContext, TidyFix } from '../types';

interface AgentsFinding {
  readonly code: string;
  readonly message: string;
}

const SECTIONS: Readonly<Record<AgentsSectionId, AgentsFinding>> = {
  'agents.map': {
    code: 'agents-map-stale',
    message: `The repository map in ${AGENTS_PATH} is out of date`,
  },
  'agents.instructions': {
    code: 'agents-instructions-outdated',
    message: `The Megamono rules in ${AGENTS_PATH} are out of date`,
  },
};
const IDS = Object.keys(SECTIONS) as readonly AgentsSectionId[];

/** What the registered, unedited sections should say, if that's a change. */
function rendered(
  { graph, tree }: TidyContext,
  only: readonly AgentsSectionId[],
):
  | { readonly source: string; readonly registry: ManagedArtifactRegistry }
  | undefined {
  const original = tree.read(AGENTS_PATH, 'utf8');
  if (original === null) return undefined;
  const registry = readArtifactRegistry(tree);
  const registered = only.filter((id) =>
    registry.artifacts.some((artifact) => artifact.id === id),
  );
  if (registered.length === 0) return undefined;
  const projects = new Map(
    Object.entries(graph.nodes)
      .filter(([, { data }]) => isWorkspaceProjectRoot(data.root))
      .map(([name, { data }]) => [name, data]),
  );
  const sections = renderAgentsSections(
    readAgentsContext(workspaceFilesInTree(tree), projects),
  ).filter(({ id }) => registered.includes(id));
  const { source, written } = applyAgentsSections(
    original,
    sections,
    registry.artifacts,
  );
  if (source === original) return undefined;
  const hashes = new Map<string, string>(
    sections
      .filter(({ id }) => written.has(id))
      .map(({ id, body }) => [id, hashArtifactBytes(body)]),
  );
  return {
    source,
    registry: {
      ...registry,
      artifacts: registry.artifacts.map((artifact) => {
        const hash = hashes.get(artifact.id);
        return hash
          ? { ...artifact, templateHash: hash, installedHash: hash }
          : artifact;
      }),
    },
  };
}

function render(context: TidyContext, only = IDS): void {
  const next = rendered(context, only);
  if (!next) return;
  context.tree.write(AGENTS_PATH, next.source);
  writeArtifactRegistry(context.tree, next.registry);
}

/** Writes Megamono's own sections of AGENTS.md again, if nobody edited them. */
export const agentsMap: TidyFix = {
  id: 'agents-map',
  group: 'agents',
  codes: IDS.map((id) => SECTIONS[id].code),
  find: (context) =>
    IDS.flatMap((id) => {
      const { code, message } = SECTIONS[id];
      return context.findings.some((finding) => finding.code === code) ||
        !rendered(context, [id])
        ? []
        : [{ source: 'survey' as const, code, message, path: AGENTS_PATH }];
    }),
  plan({ code }, context) {
    const id = IDS.find((candidate) => SECTIONS[candidate].code === code);
    if (!id || !rendered(context, [id])) return;
    return {
      safe: true,
      summary: SECTIONS[id].message,
      apply: () => render(context, [id]),
    };
  },
  // The map lists projects, tags, skills and accepted specs.
  follow: (context) => render(context),
};
