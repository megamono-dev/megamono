import { writeFileSync } from 'node:fs';
import { logger, type ProjectGraph, type Tree } from '@nx/devkit';
import { gitOperation, readGitState } from './git';
import { interruptedTidy } from './interrupted';
import { parseGroups, planTidy, TidyOptionsError, type TidyPlan } from './plan';
import {
  recheckInNewProcess,
  TIDY_OUTPUT_FILE,
  type RecheckOptions,
} from './recheck';
import { renderTidyPlan, renderTidyResult } from './render';
import { findRepository } from '../relayout-git';
import { unfinishedRelayout } from './relayout';
import { surveyWorkspace } from './survey';
import type {
  TidyError,
  TidyFix,
  TidyProfile,
  TidyReport,
  TidyStatus,
} from './types';
import { writePlan } from './write';

export interface TidyOptions {
  readonly only?: string | readonly string[];
  readonly yes?: boolean;
  readonly json?: boolean;
  readonly allowDirty?: boolean;
  readonly profile?: TidyProfile;
  readonly now?: string;
}

/** Replaced in tests. */
export interface TidyDependencies {
  readonly fixes?: readonly TidyFix[];
  readonly recheck?: (
    options: RecheckOptions,
  ) => TidyReport | Promise<TidyReport>;
}

/** A run that stopped. The report says why, and has already been printed. */
export class TidyStopped extends Error {
  constructor(readonly report: TidyReport) {
    super(report.error?.message);
    this.name = 'TidyStopped';
  }
}

const EMPTY: TidyReport = {
  schemaVersion: 1,
  type: 'megamono.tidy',
  status: 'failed',
  profile: null,
  only: null,
  summary: { findings: 0, safe: 0, decisions: 0 },
  items: [],
  changes: [],
};

const ALLOW_DIRTY_WARNING =
  'You had uncommitted changes, so the fixes are now in the same diff as your own work. Tidy left alone every file that had changes of its own. To undo the fixes, restore only the files in the plan: restoring everything would lose your work too.';

export function serializeTidyReport(report: TidyReport): string {
  return JSON.stringify(report, null, 2);
}

/**
 * Hand over the report once. The CLI names a file, because Nx prints its own
 * lines around a generator's output and can exit before a pipe drains.
 */
function publish(report: TidyReport, json: boolean, text?: string): void {
  const file = process.env[TIDY_OUTPUT_FILE];
  if (file) writeFileSync(file, serializeTidyReport(report), 'utf8');
  if (!json) {
    if (text) logger.info(text);
  } else if (!file) logger.info(serializeTidyReport(report));
}

export interface TidyRun {
  readonly report: TidyReport;
  /** On a dry run, the files that Nx should list as changes. */
  readonly staged?: TidyPlan;
}

/**
 * The whole command. It writes the files itself rather than through Nx, which
 * can't put them back if one fails.
 */
export async function runTidy(
  options: TidyOptions & {
    readonly root: string;
    readonly loadGraph: () => Promise<ProjectGraph>;
    readonly dryRun?: boolean;
  },
  { fixes, recheck = recheckInNewProcess }: TidyDependencies = {},
): Promise<TidyRun> {
  const json = options.json ?? false;
  const stop = (
    status: TidyStatus,
    code: TidyError['code'],
    message: string,
    base: TidyReport = EMPTY,
    text?: string,
  ): never => {
    const report: TidyReport = { ...base, status, error: { code, message } };
    publish(report, json, text);
    throw new TidyStopped(report);
  };
  const repository = await findRepository(options.root);
  const stopForGit = (base?: TidyReport) => {
    const operation = repository && gitOperation(repository.gitDirectory);
    if (operation)
      stop(
        'refused',
        'git-operation',
        `Nothing was changed. Git is in the middle of a ${operation}, so files may be from more than one commit. Finish or abort it, then run tidy again.`,
        base,
      );
  };
  const stopForRelayout = async (base?: TidyReport) => {
    const message = await unfinishedRelayout(options.root);
    if (message) stop('refused', 'relayout-unfinished', message, base);
  };
  // First of all, because a relayout that stopped halfway leaves files that
  // would make everything below look wrong.
  await stopForRelayout();
  stopForGit();
  let only: readonly string[] | null = null;
  let plan: TidyPlan;
  try {
    only = parseGroups(options.only, fixes);
    const now = options.now ? new Date(options.now) : undefined;
    if (now && Number.isNaN(now.getTime()))
      throw new TidyOptionsError(`--now takes a date, not ${options.now}.`);
    plan = await planTidy(
      await surveyWorkspace({
        root: options.root,
        graph: await options.loadGraph(),
        ...(options.profile ? { profile: options.profile } : {}),
        ...(now ? { now } : {}),
      }),
      { only, fixes },
    );
  } catch (error) {
    return stop(
      'failed',
      error instanceof TidyOptionsError ? 'invalid-options' : 'plan-failed',
      (error as Error).message,
      { ...EMPTY, only, profile: options.profile ?? null },
    );
  }
  const { report } = plan;
  // A fix that waits because of uncommitted changes is a reason to say so.
  if (!options.yes || options.dryRun || !(report.changes.length || plan.held)) {
    publish(report, json, renderTidyPlan(plan));
    return {
      report,
      ...(options.yes && options.dryRun ? { staged: plan } : {}),
    };
  }
  const git = readGitState(options.root);
  const text = renderTidyPlan(plan);
  if (!git.available)
    stop(
      'refused',
      'git-unavailable',
      "Nothing was changed. This isn't a Git repository, so there would be no diff to review or undo. Run git init and commit your files first.",
      report,
      text,
    );
  // Even with --allow-dirty: going on would lose track of what that run wrote.
  const interrupted =
    repository && interruptedTidy(options.root, repository.gitDirectory);
  if (interrupted)
    stop('refused', 'tidy-interrupted', interrupted, report, text);
  if (!options.allowDirty && !git.clean)
    stop(
      'refused',
      'uncommitted-changes',
      'Nothing was changed. You have uncommitted changes, and the fixes would end up in the same diff. Commit them first, or pass --allow-dirty.',
      report,
      text,
    );
  if (report.changes.length === 0) {
    publish(report, json, renderTidyPlan(plan));
    return { report };
  }
  await stopForRelayout(report);
  stopForGit(report);
  const warnings = git.clean ? [] : [ALLOW_DIRTY_WARNING];
  if (!json) {
    logger.info(renderTidyPlan(plan, { applying: true }));
    for (const warning of warnings) logger.warn(warning);
  }
  try {
    await writePlan(options.root, plan);
  } catch (error) {
    return stop('failed', 'write-failed', (error as Error).message, report);
  }
  let done: TidyReport = {
    ...report,
    status: 'applied',
    ...(warnings.length > 0 ? { warnings } : {}),
  };
  try {
    const { summary, items } = await recheck({
      root: options.root,
      only,
      ...(options.profile ? { profile: options.profile } : {}),
      ...(options.now ? { now: options.now } : {}),
    });
    done = { ...done, remaining: { summary, items } };
    const left = items.filter((item) => item.safe);
    if (left.length > 0)
      done = {
        ...done,
        status: 'failed',
        error: {
          code: 'unresolved-findings',
          message: `The fixes were applied, but check and health still report ${left.length} of them: ${left.map(({ summary: text }) => text).join('; ')}. Review the diff before you commit it.`,
        },
      };
  } catch (error) {
    done = {
      ...done,
      status: 'failed',
      error: {
        code: 'recheck-failed',
        message: `The fixes were applied, but check and health couldn't run again. ${(error as Error).message}`,
      },
    };
  }
  publish(done, json, renderTidyResult(done));
  if (done.error) throw new TidyStopped(done);
  return { report: done };
}

/** Copy the staged files into the tree that Nx lists. */
export function stageFiles(tree: Tree, plan: TidyPlan): void {
  for (const { path, content } of plan.files)
    if (content) tree.write(path, content);
    else tree.delete(path);
}
