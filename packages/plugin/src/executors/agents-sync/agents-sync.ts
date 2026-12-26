import { logger, type ExecutorContext, type PromiseExecutor } from '@nx/devkit';
import { workspaceFilesOnDisk } from '../../lib/agents/context';
import {
  AGENTS_FINDINGS,
  agentsFreshness,
  agentsLinkProblem,
  agentsProjectsInGraph,
  editedSectionMessage,
  type AgentsFreshness,
  type AgentsSectionStatus,
} from '../../lib/agents/freshness';
import { writeAgentsSections } from '../../lib/agents/refresh';
import { AGENTS_PATH, agentsCommand } from '../../lib/agents/types';
import { readMegamonoConfig } from '../../lib/config';
import { readArtifactRegistryFromDisk } from '../../lib/managed-artifacts';
import { packageManagerAdapter } from '../../lib/package-manager';
import type { AgentsSyncExecutorSchema } from './schema';

/** Something has to be repaired before this can run at all. */
const PREFLIGHT_REFUSAL = 3;

/** The `megamono:agents` target. */
export async function executeAgentsSync(
  { check = false }: AgentsSyncExecutorSchema,
  { root, projectGraph }: Pick<ExecutorContext, 'root' | 'projectGraph'>,
): Promise<{ success: boolean; exitCode?: number }> {
  let nx: string;
  let freshness: AgentsFreshness;
  try {
    const config = await readMegamonoConfig(root);
    nx = packageManagerAdapter(config.conventions.packageManager).agentNx;
    freshness = agentsFreshness(
      workspaceFilesOnDisk(root),
      readArtifactRegistryFromDisk(root),
      agentsProjectsInGraph(projectGraph),
    );
  } catch (error) {
    logger.error(
      `agents-sync-preflight: Can't work out what ${AGENTS_PATH} should say. ${(error as Error).message}`,
    );
    return { success: false, exitCode: PREFLIGHT_REFUSAL };
  }
  const { sections, original, source } = freshness;
  if (sections.length === 0) {
    logger.info(
      `Megamono has no sections in ${AGENTS_PATH} here. To add them, run ${agentsCommand(nx, false)}.`,
    );
    return { success: true };
  }
  const problem = source !== original ? agentsLinkProblem(root) : undefined;
  if (!check && problem) {
    logger.error(`${problem}, then run ${agentsCommand(nx, true)}.`);
    return { success: false, exitCode: 1 };
  }
  if (!check)
    try {
      writeAgentsSections(root, freshness);
    } catch (error) {
      logger.error(
        `Couldn't write ${AGENTS_PATH}, so it stays as it was. ${(error as Error).message}`,
      );
      return { success: false, exitCode: 1 };
    }
  let success = true;
  for (const section of sections) {
    if (section.state === 'ejected') continue;
    const line = describe(section, nx, check, original, problem);
    if (section.state === 'current') logger.info(line);
    else if (check) {
      logger.error(line);
      success = false;
    } else if (section.state === 'stale') logger.info(line);
    else logger.warn(line);
  }
  return success ? { success } : { success, exitCode: 1 };
}

/** One line about a section: what happened, then what to do. */
function describe(
  { id, state }: AgentsSectionStatus,
  nx: string,
  check: boolean,
  original: string | null,
  problem: string | undefined,
): string {
  const { label, message } = AGENTS_FINDINGS[id];
  switch (state) {
    case 'stale':
      return check
        ? `${message}. ${problem ?? 'To update it'}, ${problem ? 'then ' : ''}run ${agentsCommand(nx, true)}.`
        : `Updated ${label} in ${AGENTS_PATH}.`;
    case 'edited':
      return editedSectionMessage(id, nx, original);
    case 'missing':
      return `There is no ${AGENTS_PATH} to hold ${label}. Restore the file from Git, or run ${agentsCommand(nx, false)} to write a new one.`;
    default:
      return `Nothing to change in ${label} in ${AGENTS_PATH}.`;
  }
}

const runExecutor: PromiseExecutor<AgentsSyncExecutorSchema> = (
  options,
  context,
) => executeAgentsSync(options, context);

export default runExecutor;
