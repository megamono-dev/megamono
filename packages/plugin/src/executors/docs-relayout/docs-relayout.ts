import { logger, type PromiseExecutor } from '@nx/devkit';
import { readMegamonoConfig } from '../../lib/config';
import {
  applyDocsRelayout,
  planDocsRelayout,
  relayoutIsEmpty,
  type RelayoutPlan,
} from '../../lib/docs-relayout';
import { packageManagerAdapter } from '../../lib/package-manager';
import type { DocsRelayoutExecutorSchema } from './schema';

const MENTIONS_SHOWN = 20;

function count(value: number, noun: string): string {
  return `${value} ${noun}${value === 1 ? '' : 's'}`;
}

export function renderRelayoutPlan(plan: RelayoutPlan): string {
  const links = plan.edits.reduce(
    (total, { changes }) => total + changes.length,
    0,
  );
  const lines = [
    `megamono-docs:relayout · ${plan.from === plan.to ? plan.to : `${plan.from} to ${plan.to}`}`,
    '',
    `Files to move: ${plan.moves.length}`,
    ...plan.moves.map(({ from, to }) => `  ${from} -> ${to}`),
    '',
    `Links to update: ${links}${links > 0 ? ` in ${count(plan.edits.length, 'file')}` : ''}`,
    ...plan.edits.flatMap(({ path, changes }) => [
      `  ${path}`,
      ...changes.map(
        ({ line, before, after }) => `    line ${line}: ${before} -> ${after}`,
      ),
    ]),
    '',
    ...(plan.config
      ? [`${plan.config.path}: docs.layout becomes "${plan.to}"`]
      : []),
    plan.agentsRules === 'updated'
      ? 'The docs indexes and the Megamono rules in AGENTS.md are updated to match.'
      : 'The docs indexes are updated to match.',
  ];
  if (plan.mentions.length > 0)
    lines.push(
      '',
      'Old paths outside links, left as they are:',
      ...plan.mentions.slice(0, MENTIONS_SHOWN).map((entry) => `  ${entry}`),
      ...(plan.mentions.length > MENTIONS_SHOWN
        ? [`  and ${plan.mentions.length - MENTIONS_SHOWN} more`]
        : []),
    );
  if (plan.notes.length > 0)
    lines.push('', 'Worth knowing:', ...plan.notes.map((note) => `  ${note}`));
  return lines.join('\n');
}

const runExecutor: PromiseExecutor<DocsRelayoutExecutorSchema> = async (
  options,
  context,
) => {
  try {
    const configPath = options.config ?? 'megamono.json';
    const config = await readMegamonoConfig(context.root, configPath);
    const plan = await planDocsRelayout(context.root, config, {
      to: options.to,
      configPath,
    });
    if (plan.problems.length > 0) {
      if (!relayoutIsEmpty(plan)) logger.info(renderRelayoutPlan(plan));
      logger.error(
        `\nNothing has moved. Fix these first:\n${plan.problems.map((problem) => `- ${problem}`).join('\n')}`,
      );
      return { success: false };
    }
    if (relayoutIsEmpty(plan)) {
      logger.info(`Docs are already ${options.to}. There is nothing to move.`);
      return { success: true };
    }
    logger.info(renderRelayoutPlan(plan));
    if (!options.yes) {
      const { nx } = packageManagerAdapter(config.conventions.packageManager);
      logger.info(
        `\nNothing has changed. To apply this plan, commit your work, then run:\n  ${nx} run megamono-docs:relayout --to=${options.to} --yes`,
      );
      return { success: true };
    }
    const { renames } = await applyDocsRelayout(context.root, config, plan);
    logger.info(
      `\nMoved ${count(plan.moves.length, 'file')} and staged the result. Review it with git diff --cached, then commit it.`,
    );
    if (renames < plan.moves.length)
      logger.warn(
        `Git shows ${plan.moves.length - renames} of these as a new file rather than a rename, because the updated links are most of the file.`,
      );
    logger.info(
      `To undo it later, run the same command with --to=${options.to === 'flat' ? 'nested' : 'flat'}.`,
    );
    return { success: true };
  } catch (error) {
    logger.error((error as Error).message);
    return { success: false };
  }
};

export default runExecutor;
