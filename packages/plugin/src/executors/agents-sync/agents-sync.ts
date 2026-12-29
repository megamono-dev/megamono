import { logger, type ExecutorContext, type PromiseExecutor } from '@nx/devkit';
import { workspaceFilesOnDisk } from '../../lib/agents/context';
import {
  AGENTS_FINDINGS,
  agentsFreshness,
  agentsFileProblem,
  agentsProjectsInGraph,
  editedSectionMessage,
  listPaths,
  noteProblem,
  PROJECT_NOTES_PART,
  staleNotes,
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
  const files = workspaceFilesOnDisk(root);
  let nx: string;
  let freshness: AgentsFreshness;
  try {
    const config = await readMegamonoConfig(root);
    nx = packageManagerAdapter(config.conventions.packageManager).agentNx;
    freshness = agentsFreshness(
      files,
      readArtifactRegistryFromDisk(root),
      agentsProjectsInGraph(projectGraph),
    );
  } catch (error) {
    logger.error(
      `agents-sync-preflight: Can't work out what ${AGENTS_PATH} should say. ${(error as Error).message}`,
    );
    return { success: false, exitCode: PREFLIGHT_REFUSAL };
  }
  const { sections, original, changed } = freshness;
  if (sections.length === 0) {
    logger.info(
      `Megamono has no sections in ${AGENTS_PATH} here. To add them, run ${agentsCommand(nx, false)}.`,
    );
    return { success: true };
  }
  const problem = changed ? agentsFileProblem(root) : undefined;
  if (!check && problem) {
    logger.error(`${problem}, then run ${agentsCommand(nx, true)}.`);
    return { success: false, exitCode: 1 };
  }
  if (!check)
    try {
      writeAgentsSections(root, freshness);
    } catch (error) {
      logger.error(
        `Couldn't write ${AGENTS_PATH} or the project notes, so every file stays as it was. ${(error as Error).message}`,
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
  if (!reportNotes(freshness, nx, check, problem, files.read)) success = false;
  return success ? { success } : { success, exitCode: 1 };
}

/** The same for the projects' own notes. False when `--check` should fail. */
function reportNotes(
  { notes }: AgentsFreshness,
  nx: string,
  check: boolean,
  linkProblem: string | undefined,
  read: (path: string) => string | null,
): boolean {
  let success = true;
  const writable = staleNotes(notes).filter(({ problem }) => !problem);
  const { label, message } = AGENTS_FINDINGS[PROJECT_NOTES_PART];
  if (check && writable.length > 0) {
    const first = linkProblem
      ? `${linkProblem}, then run`
      : 'To update them, run';
    logger.error(
      `${message}: ${listPaths(writable)}. ${first} ${agentsCommand(nx, true)}.`,
    );
    success = false;
  } else if (writable.length > 0) {
    const written = writable.filter(({ state }) => state === 'stale');
    const removed = writable.filter(({ state }) => state === 'leftover');
    if (written.length > 0)
      logger.info(`Updated ${label}: ${listPaths(written)}.`);
    if (removed.length > 0)
      logger.info(
        `Removed project notes that nothing needs any more: ${listPaths(removed)}. Any other text in those files stays.`,
      );
  } else if (notes.some(({ state }) => state === 'current'))
    logger.info(`Nothing to change in ${label}.`);
  for (const note of notes) {
    const line = noteProblem(note, nx, read);
    if (!line) continue;
    // The other states are for a person to know, not for CI to stop at.
    const fails = ['stale', 'edited', 'missing'].includes(note.state);
    logger[check && fails ? 'error' : 'warn'](line);
    if (check && fails) success = false;
  }
  return success;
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
