import type { ProjectGraph, Tree } from '@nx/devkit';
import type { MegamonoConfig } from '../config';
import type { Diagnostic, DiagnosticFile } from '../diagnostics';
import type { RepositoryDocument } from '../docs';
import type { HealthCheck, RepositoryHealthReport } from '../health';

export type TidyProfile = 'development' | 'migration' | 'ci' | 'release';

export type TidyFile = DiagnosticFile;

/**
 * One problem that `megamono:check` or `megamono:health` reports. A `survey`
 * finding comes from a fix's own `find`, for a problem that an existing command
 * reports and those two don't, such as a stale docs index.
 */
export interface TidyFinding {
  readonly source: 'check' | 'health' | 'survey';
  readonly code: string;
  readonly message: string;
  readonly severity?: 'error' | 'warning';
  /** The health check and fingerprint, as `.megamono/health.json` has them. */
  readonly check?: HealthCheck;
  readonly fingerprint?: string;
  readonly evidence?: readonly string[];
  readonly project?: string;
  /** Workspace-relative. */
  readonly path?: string;
  readonly subject?: string;
  readonly files?: readonly TidyFile[];
  /** A command that the finding itself names. */
  readonly command?: string;
}

/** What a person needs to decide, and what helps them do it. */
export interface TidyAdvice {
  readonly next: string;
  readonly skill?: string;
  readonly command?: string;
}

export interface TidyDecision extends TidyAdvice {
  readonly safe: false;
  /** Shown in place of the finding's own message. */
  readonly summary?: string;
  readonly files?: readonly TidyFile[];
}

export interface TidyMove {
  readonly from: string;
  readonly to: string;
}

export interface TidySafeFix {
  readonly safe: true;
  readonly summary: string;
  /**
   * Stage the change. The tree is a copy, so nothing reaches the disk until
   * every fix has worked. Running it twice must change nothing more.
   */
  readonly apply: (tree: Tree) => void | Promise<void>;
  /** Files this deletes or moves. Tidy refuses any it wasn't told about. */
  readonly deletes?: readonly string[];
  readonly moves?: readonly TidyMove[];
}

export type TidyProposal = TidySafeFix | TidyDecision;

/** How a file relates to Megamono, from the artifact registry. */
export type TidyOwnership =
  'repository' | 'managed' | 'derived' | 'edited' | 'ejected';

export interface TidyContext {
  readonly root: string;
  readonly config: MegamonoConfig;
  readonly docsRoot: string;
  /** Kept in step with `tree` by the fixes that change projects. */
  graph: ProjectGraph;
  readonly profile?: TidyProfile;
  readonly now: Date;
  /** How this workspace runs Nx, such as `pnpm exec nx`. */
  readonly nx: string;
  readonly findings: readonly TidyFinding[];
  /** The staged copy. Read from here to see what earlier fixes changed. */
  readonly tree: Tree;
  /** Kept in step with `tree` by the fixes that move or delete documents. */
  documents: readonly RepositoryDocument[];
  /** False when a document can't be read, so an index would lose its row. */
  readonly documentsReadable: boolean;
  ownership(path: string): TidyOwnership;
  /** Why Git couldn't bring a file back as it is now. Undefined when it could. */
  restoreProblem(path: string): string | undefined;
}

/**
 * One fix. To add one, write it in its own file in `fixes/`, then add it to the
 * list in `fixes/index.ts`. `packages/plugin/README.md` has the steps.
 */
export interface TidyFix {
  readonly id: string;
  /** What `--only` selects. A new name becomes a valid group by being used. */
  readonly group: string;
  /** The finding codes this can resolve. */
  readonly codes: readonly string[];
  /** Profiles where a person reviews this first, so it's never applied. */
  readonly reviewIn?: readonly TidyProfile[];
  /** Problems another command reports and check and health don't. */
  readonly find?: (
    context: TidyContext,
  ) => readonly TidyFinding[] | Promise<readonly TidyFinding[]>;
  /** The fix or the decision, or undefined when this doesn't apply. */
  readonly plan: (
    finding: TidyFinding,
    context: TidyContext,
  ) => TidyProposal | undefined | Promise<TidyProposal | undefined>;
  /** Runs once after this fix's changes, to refresh a file that lists them. */
  readonly after?: (context: TidyContext) => void | Promise<void>;
  /**
   * Runs once after every other fix, when anything has changed. It keeps a
   * generated file current when another fix changes what the file is made from.
   * It's skipped when `--only` leaves out a finding that this fix resolves.
   * The findings it returns are listed if its file is one to leave alone.
   */
  readonly follow?: (
    context: TidyContext,
  ) => void | readonly TidyFinding[] | Promise<void | readonly TidyFinding[]>;
  /** One line for the text plan when there's more than one item. */
  readonly headline?: (count: number, context: TidyContext) => string;
}

export type TidyAction = 'create' | 'update' | 'delete' | 'move';

export interface TidyChange {
  readonly path: string;
  readonly action: TidyAction;
  /** Where a moved file was. */
  readonly from?: string;
}

interface TidyItemBase extends Omit<TidyFinding, 'message' | 'files'> {
  readonly group?: string;
  readonly summary: string;
}

export interface TidySafeItem extends TidyItemBase {
  readonly safe: true;
  readonly fix: string;
  readonly files: readonly TidyChange[];
}

export interface TidyDecisionItem extends TidyItemBase, TidyAdvice {
  readonly safe: false;
  readonly files: readonly TidyFile[];
}

export type TidyItem = TidySafeItem | TidyDecisionItem;

export interface TidySummary {
  readonly findings: number;
  readonly safe: number;
  readonly decisions: number;
}

export type TidyStatus =
  /** Nothing was written. */
  | 'planned'
  /** Every safe fix was written, and check and health ran again. */
  | 'applied'
  /** Nothing was written: `error` says what has to happen first. */
  | 'refused'
  /** Something went wrong. `error` says what, and whether files changed. */
  | 'failed';

export interface TidyError {
  readonly code:
    | 'uncommitted-changes'
    | 'git-unavailable'
    | 'relayout-unfinished'
    | 'git-operation'
    | 'tidy-interrupted'
    | 'invalid-options'
    | 'plan-failed'
    | 'write-failed'
    | 'recheck-failed'
    | 'unresolved-findings';
  readonly message: string;
}

/** What `megamono tidy --json` prints: `schemas/tidy-plan.schema.json`. */
export interface TidyReport {
  readonly schemaVersion: 1;
  readonly type: 'megamono.tidy';
  readonly status: TidyStatus;
  readonly profile: TidyProfile | null;
  /** The groups `--only` selected, or null for all of them. */
  readonly only: readonly string[] | null;
  readonly summary: TidySummary;
  readonly items: readonly TidyItem[];
  /** Every file the safe fixes change. Tidy writes these and no others. */
  readonly changes: readonly TidyChange[];
  /** What check and health still report. Only after applying. */
  readonly remaining?: {
    readonly summary: TidySummary;
    readonly items: readonly TidyItem[];
  };
  readonly error?: TidyError;
  /** Worth knowing before trusting the result, such as with --allow-dirty. */
  readonly warnings?: readonly string[];
}

/** What the plan is made from. */
export interface TidySurvey {
  readonly root: string;
  readonly graph: ProjectGraph;
  readonly config: MegamonoConfig;
  readonly docsRoot: string;
  readonly profile?: TidyProfile;
  readonly now: Date;
  readonly documents: readonly RepositoryDocument[];
  readonly documentsReadable: boolean;
  readonly diagnostics: readonly Diagnostic[];
  readonly health?: RepositoryHealthReport;
}
