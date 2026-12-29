import { isUtf8 } from 'node:buffer';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { FsTree } from 'nx/src/generators/tree';
import { keepLineEndings } from '../managed-artifacts';
import { packageManagerAdapter } from '../package-manager';
import { guideFor } from './decisions';
import { TIDY_FIXES } from './fixes';
import { restoreProblem } from './git';
import {
  assertAllowed,
  assertUntouched,
  encodingReason,
  fileOwnership,
  reasonToAsk,
  type StagedChange,
} from './guard';
import { surveyFindings } from './survey';
import type {
  TidyChange,
  TidyContext,
  TidyDecisionItem,
  TidyFile,
  TidyFinding,
  TidyFix,
  TidyItem,
  TidyMove,
  TidyOwnership,
  TidyProposal,
  TidyReport,
  TidySafeItem,
  TidySummary,
  TidySurvey,
} from './types';

export interface TidyFileContent {
  readonly path: string;
  /** Undefined for a deletion. */
  readonly content?: Buffer;
  /** The file this was planned from. Undefined for a new file. */
  readonly before?: Buffer;
}

export interface TidyPlan {
  readonly report: TidyReport;
  /** The staged files, ready to write. */
  readonly files: readonly TidyFileContent[];
  /** Whether a safe fix waits for a person, because of the files it changes. */
  readonly held: boolean;
  /** For the text plan. */
  readonly headlines: ReadonlyMap<string, string>;
}

export class TidyOptionsError extends Error {}

export function tidyGroups(
  fixes: readonly TidyFix[] = TIDY_FIXES,
): readonly string[] {
  return [...new Set(fixes.map(({ group }) => group))].sort();
}

/** `--only=docs,tags`, a repeated option or a list, as group names. */
export function parseGroups(
  only: string | readonly string[] | undefined,
  fixes: readonly TidyFix[] = TIDY_FIXES,
): readonly string[] | null {
  if (only === undefined) return null;
  const names = [
    ...new Set(
      (typeof only === 'string' ? [only] : only)
        .flatMap((value) => value.split(','))
        .map((value) => value.trim())
        .filter(Boolean),
    ),
  ].sort();
  const groups = tidyGroups(fixes);
  const unknown = names.filter((name) => !groups.includes(name));
  if (unknown.length > 0 || names.length === 0)
    throw new TidyOptionsError(
      `--only takes ${groups.join(', ')}${unknown.length ? `, not ${unknown.join(', ')}` : ''}.`,
    );
  return names;
}

type Snapshot = ReadonlyMap<string, string>;

/** Nx also lists a folder once its last file is deleted. Tidy lists files. */
function stagedFiles(tree: FsTree) {
  return tree
    .listChanges()
    .filter(
      ({ path, type }) =>
        type !== 'DELETE' || !statSync(join(tree.root, path)).isDirectory(),
    );
}

function snapshot(tree: FsTree): Snapshot {
  return new Map(
    stagedFiles(tree).map(({ path, type, content }) => [
      path,
      `${type}:${createHash('sha256')
        .update(content ?? '')
        .digest('hex')}`,
    ]),
  );
}

/** Returns a function that puts the staged copy back to how it is now. */
function checkpoint(tree: FsTree, context: TidyContext): () => void {
  const staged = new Map(
    stagedFiles(tree).map((change) => [change.path, change]),
  );
  const { documents, graph } = context;
  return () => {
    for (const { path } of stagedFiles(tree)) {
      if (staged.has(path)) continue;
      const file = join(tree.root, path);
      // The tree forgets a change that matches the disk.
      if (existsSync(file)) tree.write(path, readFileSync(file));
      else tree.delete(path);
    }
    for (const { path, type, content } of staged.values())
      if (type === 'DELETE') tree.delete(path);
      else tree.write(path, content ?? '');
    context.documents = documents;
    context.graph = graph;
  };
}

/** The fixes write LF. A file that had CRLF gets it back, and so does its move. */
function restoreLineEndings(
  tree: FsTree,
  moves: readonly TidyMove[] = [],
): void {
  for (const { path, content } of stagedFiles(tree)) {
    const source = moves.find(({ to }) => to === path)?.from ?? path;
    const file = join(tree.root, source);
    if (!content || !statSync(file, { throwIfNoEntry: false })?.isFile())
      continue;
    const before = readFileSync(file);
    if (!isUtf8(before)) continue;
    const text = content.toString('utf8');
    const kept = keepLineEndings(before.toString('utf8'), text);
    if (kept !== text) tree.write(path, kept);
  }
}

/** What changed between two snapshots of the staged tree. */
function difference(
  tree: FsTree,
  before: Snapshot,
  after: Snapshot,
): readonly StagedChange[] {
  const types = new Map(
    stagedFiles(tree).map(({ path, type }) => [path, type]),
  );
  return [...new Set([...before.keys(), ...after.keys()])]
    .filter((path) => before.get(path) !== after.get(path))
    .map((path) => ({ path, type: types.get(path) ?? 'UPDATE' }));
}

const ACTIONS = {
  CREATE: 'create',
  UPDATE: 'update',
  DELETE: 'delete',
} as const;

function describeChanges(
  changes: readonly StagedChange[],
  moves: readonly TidyMove[],
): readonly TidyChange[] {
  const from = new Set(moves.map((move) => move.from));
  const origin = new Map(moves.map((move) => [move.to, move.from]));
  return changes
    .filter(({ path }) => !from.has(path))
    .map(({ path, type }): TidyChange => {
      const source = origin.get(path);
      return source
        ? { path, action: 'move', from: source }
        : { path, action: ACTIONS[type] };
    })
    .sort((left, right) => (left.path < right.path ? -1 : 1));
}

/** The files another finding of the same fix changed on this one's behalf. */
function sharedFiles(
  changes: readonly TidyChange[],
  about: string | undefined,
): readonly TidyChange[] {
  const own = changes.filter(
    ({ path, from }) => about !== undefined && [path, from].includes(about),
  );
  const files = own.length > 0 ? own : changes;
  return files.filter(
    ({ path }, index) =>
      files.findIndex((change) => change.path === path) === index,
  );
}

function summarize(items: readonly TidyItem[]): TidySummary {
  const safe = items.filter((item) => item.safe).length;
  return { findings: items.length, safe, decisions: items.length - safe };
}

/** The parts of a finding that its item keeps. */
function itemBase(finding: TidyFinding) {
  const item: Partial<TidyFinding> = { ...finding };
  delete (item as { message?: string }).message;
  delete (item as { files?: unknown }).files;
  return item as Omit<TidyFinding, 'message' | 'files'>;
}

function decisionItem(
  finding: TidyFinding,
  context: TidyContext,
  decision: Omit<TidyDecisionItem, 'safe' | 'files' | 'source' | 'code'> & {
    readonly files?: readonly TidyFile[];
  },
): TidyDecisionItem {
  return {
    safe: false,
    ...itemBase(finding),
    ...decision,
    files:
      decision.files ??
      finding.files ??
      (finding.path && context.tree.isFile(finding.path)
        ? [{ path: finding.path }]
        : []),
  };
}

/**
 * Sort every finding into a safe fix or a decision. The safe fixes are staged on
 * a copy of the workspace, so the plan lists exactly what applying it writes,
 * and a fix that fails leaves the workspace alone.
 */
export async function planTidy(
  survey: TidySurvey,
  options: {
    readonly only?: readonly string[] | null;
    readonly fixes?: readonly TidyFix[];
  } = {},
): Promise<TidyPlan> {
  const only = options.only ?? null;
  const selected = (group: string | undefined) =>
    only === null || (group !== undefined && only.includes(group));
  const allFixes = options.fixes ?? TIDY_FIXES;
  const tree = new FsTree(survey.root, false);
  const owners = new Map<string, TidyOwnership>();
  const problems = new Map<string, string | undefined>();
  const remember = <T>(cache: Map<string, T>, read: (path: string) => T) => {
    return (path: string): T => {
      if (cache.has(path)) return cache.get(path) as T;
      const value = read(path);
      cache.set(path, value);
      return value;
    };
  };
  const findings: TidyFinding[] = [...surveyFindings(survey)];
  const context: TidyContext = {
    root: survey.root,
    config: survey.config,
    docsRoot: survey.docsRoot,
    graph: survey.graph,
    ...(survey.profile ? { profile: survey.profile } : {}),
    now: survey.now,
    nx: packageManagerAdapter(survey.config.conventions.packageManager).nx,
    findings,
    tree,
    documents: survey.documents,
    documentsReadable: survey.documentsReadable,
    ownership: remember(owners, (path) => fileOwnership(survey.root, path)),
    restoreProblem: remember(problems, (path) =>
      restoreProblem(survey.root, path),
    ),
  };
  for (const fix of allFixes)
    findings.push(...((await fix.find?.(context)) ?? []));

  const items: TidyItem[] = [];
  const allMoves: TidyMove[] = [];
  const headlines = new Map<string, string>();
  const settled = new Set<TidyFinding>();
  let held = false;
  const ask = (fix: TidyFix, finding: TidyFinding, next: string) => {
    held = true;
    items.push(
      decisionItem(finding, context, {
        group: fix.group,
        summary: finding.message,
        next,
      }),
    );
  };
  for (const fix of allFixes) {
    let fixed: { finding: TidyFinding; item: TidySafeItem }[] = [];
    let moves: TidyMove[] = [];
    const undoFix = checkpoint(tree, context);
    try {
      const proposals: { finding: TidyFinding; proposal: TidyProposal }[] = [];
      for (const finding of findings) {
        if (settled.has(finding) || !fix.codes.includes(finding.code)) continue;
        const proposal = await fix.plan(finding, context);
        if (!proposal) continue;
        settled.add(finding);
        if (selected(fix.group)) proposals.push({ finding, proposal });
      }
      for (const { finding, proposal } of proposals) {
        if (!proposal.safe) {
          items.push(
            decisionItem(finding, context, {
              ...proposal,
              group: fix.group,
              summary: proposal.summary ?? finding.message,
            }),
          );
          continue;
        }
        if (survey.profile && fix.reviewIn?.includes(survey.profile)) {
          items.push(
            decisionItem(finding, context, {
              group: fix.group,
              summary: proposal.summary,
              next: `The ${survey.profile} profile leaves this for you to review.`,
            }),
          );
          continue;
        }
        const before = snapshot(tree);
        const undo = checkpoint(tree, context);
        await proposal.apply(tree);
        restoreLineEndings(tree, proposal.moves);
        const changes = difference(tree, before, snapshot(tree));
        const reason = reasonToAsk(proposal, changes, context);
        if (reason) {
          undo();
          ask(fix, finding, reason);
          continue;
        }
        assertAllowed(fix.id, proposal, changes, context);
        moves.push(...(proposal.moves ?? []));
        fixed.push({
          finding,
          item: {
            safe: true,
            fix: fix.id,
            group: fix.group,
            ...itemBase(finding),
            summary: proposal.summary,
            files: describeChanges(changes, proposal.moves ?? []),
          },
        });
      }
      if (fixed.length > 0 && fix.after) {
        const before = snapshot(tree);
        await fix.after(context);
        restoreLineEndings(tree);
        const changes = difference(tree, before, snapshot(tree));
        const reason = reasonToAsk({}, changes, context);
        if (reason) {
          // Without this file, the fix would only be half done.
          undoFix();
          for (const { finding } of fixed) ask(fix, finding, reason);
          fixed = [];
          moves = [];
        } else assertAllowed(fix.id, {}, changes, context);
        const extra = describeChanges(changes, []);
        for (const entry of fixed)
          entry.item = {
            ...entry.item,
            files: [
              ...entry.item.files.filter(
                ({ path }) => !extra.some((change) => change.path === path),
              ),
              ...extra,
            ],
          };
      }
    } catch (error) {
      throw new Error(
        `The ${fix.id} fix couldn't be prepared, so nothing was changed. ${(error as Error).message}`,
        { cause: error },
      );
    }
    // Two findings can share one edit, such as a topic that two documents use.
    const shared = fixed.flatMap(({ item }) => item.files);
    const listed: TidySafeItem[] = [];
    for (const { finding, item } of fixed) {
      const files =
        item.files.length > 0 ? item.files : sharedFiles(shared, finding.path);
      if (files.length > 0) listed.push({ ...item, files });
      // A fix that changes nothing would report the same problem forever.
      else settled.delete(finding);
    }
    items.push(...listed);
    allMoves.push(...moves);
    // Two findings about one plan are still one plan.
    const count = new Set(listed.map(({ summary }) => summary)).size;
    if (count > 1 && fix.headline)
      headlines.set(fix.id, fix.headline(count, context));
  }
  for (const finding of findings) {
    if (settled.has(finding)) continue;
    const guide = guideFor(finding);
    if (!selected(guide.group)) continue;
    const { summary, ...advice } = guide.decide(finding, context);
    items.push(
      decisionItem(finding, context, {
        ...(guide.group ? { group: guide.group } : {}),
        summary: summary ?? finding.message,
        ...advice,
      }),
    );
  }
  if (stagedFiles(tree).length > 0)
    for (const fix of allFixes) {
      const left = findings.some(({ code }) => fix.codes.includes(code));
      if (!fix.follow || (left && !selected(fix.group))) continue;
      const before = snapshot(tree);
      const undo = checkpoint(tree, context);
      const followed = await fix.follow(context);
      restoreLineEndings(tree);
      const changes = difference(tree, before, snapshot(tree));
      // A file that can't be written has no change that gives this away.
      const reason =
        reasonToAsk({}, changes, context) ??
        (followed ?? [])
          .map(({ path }) =>
            path && existsSync(join(tree.root, path))
              ? encodingReason(context, path)
              : undefined,
          )
          .find((problem) => problem !== undefined);
      if (reason) {
        undo();
        const known = new Set(items.map(({ code }) => code));
        if (selected(fix.group))
          for (const finding of followed ?? [])
            if (!known.has(finding.code)) ask(fix, finding, reason);
      } else assertAllowed(fix.id, {}, changes, context);
    }
  items.sort((left, right) => Number(right.safe) - Number(left.safe));
  assertUntouched(context, survey.documents, tree);
  const staged = stagedFiles(tree);
  return {
    report: {
      schemaVersion: 1,
      type: 'megamono.tidy',
      status: 'planned',
      profile: survey.profile ?? null,
      only,
      summary: summarize(items),
      items,
      changes: describeChanges(staged, allMoves),
    },
    files: staged.map(({ path, type, content }) => ({
      path,
      ...(type === 'DELETE' ? {} : { content: content ?? Buffer.alloc(0) }),
      ...(type === 'CREATE'
        ? {}
        : { before: readFileSync(join(tree.root, path)) }),
    })),
    held,
    headlines,
  };
}
