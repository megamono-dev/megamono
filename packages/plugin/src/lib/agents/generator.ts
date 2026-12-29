import {
  logger,
  type GeneratorCallback,
  type ProjectConfiguration,
  type Tree,
} from '@nx/devkit';
import { accessSync, constants, existsSync } from 'node:fs';
import { join } from 'node:path';
import {
  ARTIFACT_REGISTRY_PATH,
  extractManagedSection,
  readArtifactRegistry,
  writeArtifactRegistry,
} from '../managed-artifacts';
import { agentNxInTree } from '../package-manager';
import { resolvedProjects } from '../resolved-projects';
import { keepSectionMarkers } from '../section-markers';
import { runOnCopy } from '../tree-copy';
import {
  agentsFreshness,
  agentsFileProblem,
  editedSectionMessage,
  mayUpdateAgents,
  STRUCTURE_PARTS,
  type AgentsFreshness,
} from './freshness';
import { refreshAgentsSectionsAfterSetup } from './refresh';
import { isNoteEntry, type NoteFile } from './note-files';
import type { AgentsSectionId } from './sections';
import { workspaceFilesInTree } from './tree';
import { AGENTS_PATH, MAP_END, MAP_START, type WorkspaceFiles } from './types';

/** A project that a generator is about to add or change. */
export interface PlannedProject extends Pick<
  ProjectConfiguration,
  'projectType' | 'tags' | 'targets'
> {
  readonly name: string;
  readonly root: string;
}

/** What a generator is about to change, as far as the map shows it. */
export interface AgentsMapPlan {
  readonly projects?: readonly PlannedProject[];
  /** Entries to add to a part of megamono.json, such as `ports`. */
  readonly settings?: Readonly<
    Record<string, Readonly<Record<string, unknown>>>
  >;
}

interface GeneratorRun {
  plan: AgentsMapPlan;
  /** The change people have seen, so nested generators don't repeat it. */
  shown?: string;
}

const runs = new WeakMap<Tree, GeneratorRun>();

/** Marks a wrapped generator, for the test that looks for ones without it. */
export const UPDATES_AGENTS_MAP = Symbol.for('megamono.updates-agents-map');

/**
 * Wrap a generator that adds or changes projects, so it updates the repository
 * map in AGENTS.md, and the projects' own notes, as its last file step. They
 * follow the same rules as everywhere else: an edited or ejected one stays as it
 * is. If the generator fails or changes nothing, so does this. It also keeps the
 * markers that Nx drops from the root ESLint config.
 */
export function updatesAgentsMap<
  Options extends unknown[],
  Result extends GeneratorCallback | void,
>(
  generator: (tree: Tree, ...options: Options) => Promise<Result>,
): (tree: Tree, ...options: Options) => Promise<Result | GeneratorCallback> {
  const wrapped = async (tree: Tree, ...options: Options) => {
    // Generators call each other. The first one has the whole change.
    if (runs.has(tree)) return generator(tree, ...options);
    const run: GeneratorRun = { plan: {} };
    runs.set(tree, run);
    try {
      const before = stagedContent(tree);
      const restoreMarkers = keepSectionMarkers(tree);
      const result = await generator(tree, ...options);
      restoreMarkers();
      if (!changedSince(tree, before)) return result;
      const refresh = await updateAgentsMap(tree, run);
      if (!refresh) return result;
      return async () => {
        await result?.();
        refresh();
      };
    } finally {
      runs.delete(tree);
    }
  };
  return Object.assign(wrapped, { [UPDATES_AGENTS_MAP]: true });
}

/**
 * Show how a plan changes the map. A generator calls this with its plan, before
 * it changes anything, so a dry run prints both. It writes nothing. Outside a
 * generator wrapped in `updatesAgentsMap`, it does nothing.
 */
export async function planAgentsMap(
  tree: Tree,
  plan: AgentsMapPlan,
): Promise<void> {
  const run = runs.get(tree);
  if (!run) return;
  run.plan = {
    projects: [...(run.plan.projects ?? []), ...(plan.projects ?? [])],
    settings: mergeSettings(run.plan.settings, plan.settings),
  };
  const next = await plannedMap(tree, run.plan).catch(() => undefined);
  if (next) show(next, run);
}

/**
 * The same for a generator where nearly every step can change the map, such as
 * workspace-init. It runs on a copy of the tree, which is then thrown away, and
 * prints nothing.
 */
export async function previewAgentsMap(
  tree: Tree,
  generate: (copy: Tree) => Promise<unknown>,
): Promise<void> {
  let copy: Tree;
  try {
    if (!canUpdateMap(tree)) return;
    copy = await runOnCopy(tree, generate);
  } catch {
    // The real run stops with this error, and says why.
    return;
  }
  showAgentsMap(tree, copy);
}

/** Print how the map changes in a copy of the tree that a generator ran on. */
export function showAgentsMap(tree: Tree, copy: Tree): void {
  if (!canUpdateMap(tree)) return;
  show(
    {
      original: tree.read(AGENTS_PATH, 'utf8'),
      source: copy.read(AGENTS_PATH, 'utf8'),
      noteFiles: readArtifactRegistry(copy)
        .artifacts.filter(isNoteEntry)
        .map(({ target }) => ({
          path: target,
          source: copy.read(target, 'utf8'),
        }))
        .filter(({ path, source }) => source !== tree.read(path, 'utf8')),
    },
    { plan: {} },
  );
}

/**
 * Write the map in the tree, for a generator that has to know every file it
 * changes before it finishes.
 */
export async function writeAgentsMap(tree: Tree): Promise<void> {
  await updateAgentsMap(tree, runs.get(tree) ?? { plan: {} });
}

/** Returns what's left to do once the files and packages are in place. */
async function updateAgentsMap(
  tree: Tree,
  run: GeneratorRun,
): Promise<(() => void) | undefined> {
  try {
    const next = await plannedMap(tree, run.plan);
    if (!next) return undefined;
    const { changed: changes } = next;
    const problem = changes ? agentsFileProblem(tree.root) : undefined;
    if (problem) {
      warnOnce(
        tree,
        `The repository map in ${AGENTS_PATH} wasn't updated. ${problem}, then run the megamono:agents target.`,
      );
      return undefined;
    }
    const readOnly = readOnlyFiles(
      tree.root,
      next.noteFiles.map(({ path }) => path),
    );
    if (readOnly.length > 0) {
      if (changes)
        warnOnce(
          tree,
          `The repository map in ${AGENTS_PATH} wasn't updated, because ${readOnly.join(' and ')} can't be written. Allow writing, then run the megamono:agents target.`,
        );
      return undefined;
    }
    if (changes) {
      if (next.source !== null && next.source !== next.original)
        tree.write(AGENTS_PATH, next.source);
      writeNoteFiles(tree, next.noteFiles);
      writeArtifactRegistry(tree, next.registry);
      if (process.env.NX_DRY_RUN === 'true') show(next, run);
    }
    return () => refreshAgentsSectionsAfterSetup(tree.root, STRUCTURE_PARTS);
  } catch (error) {
    logger.warn(
      `The repository map in ${AGENTS_PATH} wasn't updated. ${(error as Error).message} Run the megamono:agents target once that's fixed.`,
    );
    return undefined;
  }
}

/** The map with a plan's changes, or undefined when Megamono can't write it. */
async function plannedMap(
  tree: Tree,
  plan: AgentsMapPlan,
): Promise<AgentsFreshness | undefined> {
  if (!canUpdateMap(tree)) return undefined;
  const projects = new Map<string, Omit<PlannedProject, 'name'>>(
    await resolvedProjects(tree),
  );
  for (const { name, ...project } of plan.projects ?? []) {
    const current = projects.get(name);
    projects.set(name, {
      ...current,
      ...project,
      targets: { ...current?.targets, ...project.targets },
    });
  }
  return agentsFreshness(
    withPlan(workspaceFilesInTree(tree), plan),
    readArtifactRegistry(tree),
    projects,
    STRUCTURE_PARTS,
    // The projects that this run adds aren't in Nx's graph yet, and what
    // plugins infer about them isn't either.
    { prune: false },
  );
}

export function writeNoteFiles(tree: Tree, files: readonly NoteFile[]): void {
  for (const { path, source } of files)
    if (source === null) tree.delete(path);
    else tree.write(path, source);
}

/** Whether there's anything to write. Says so when someone edited the map. */
function canUpdateMap(tree: Tree): boolean {
  const files = workspaceFilesInTree(tree);
  const registry = readArtifactRegistry(tree);
  const map: readonly AgentsSectionId[] = ['agents.map'];
  if (mayUpdateAgents(files, registry, map)) return true;
  const [section] = agentsFreshness(files, registry, new Map(), map).sections;
  if (section?.state === 'edited')
    warnOnce(tree, editedMessage(tree, section.id));
  return mayUpdateAgents(files, registry, STRUCTURE_PARTS);
}

/**
 * The files this needs that it couldn't write. Nx writes a generator's
 * files one by one, so one that fails would leave the others behind.
 */
function readOnlyFiles(
  root: string,
  notes: readonly string[],
): readonly string[] {
  return [AGENTS_PATH, ARTIFACT_REGISTRY_PATH, ...notes].filter((path) => {
    const file = join(root, path);
    if (!existsSync(file)) return false;
    try {
      accessSync(file, constants.W_OK);
      return false;
    } catch {
      return true;
    }
  });
}

const warned = new WeakSet<Tree>();

function warnOnce(tree: Tree, message: string): void {
  if (warned.has(tree)) return;
  warned.add(tree);
  logger.warn(message);
}

function editedMessage(tree: Tree, id: AgentsSectionId): string {
  return editedSectionMessage(
    id,
    agentNxInTree(tree),
    tree.read(AGENTS_PATH, 'utf8'),
  );
}

function mergeSettings(
  left: AgentsMapPlan['settings'] = {},
  right: AgentsMapPlan['settings'] = {},
): NonNullable<AgentsMapPlan['settings']> {
  const added = Object.entries(right).map(
    ([part, entries]) => [part, { ...left[part], ...entries }] as const,
  );
  return { ...left, ...Object.fromEntries(added) };
}

/** The files as the plan leaves them, for what the sections read from them. */
function withPlan(
  files: WorkspaceFiles,
  { projects = [], settings }: AgentsMapPlan,
): WorkspaceFiles {
  return {
    ...files,
    children: (path) => {
      const children = files.children(path);
      return children.length === 0 && projects.some(({ root }) => root === path)
        ? ['project.json']
        : children;
    },
    read: (path) => {
      const source = files.read(path);
      return path === 'megamono.json' && source !== null
        ? JSON.stringify(mergeSettings(JSON.parse(source), settings))
        : source;
    },
  };
}

function show(
  {
    original,
    source,
    noteFiles,
  }: Pick<AgentsFreshness, 'original' | 'source' | 'noteFiles'>,
  run: GeneratorRun,
): void {
  const body = (text: string | null) =>
    (extractManagedSection(text ?? '', MAP_START, MAP_END) ?? '').split(
      /\r?\n/,
    );
  const change = changedLines(body(original), body(source)).join('\n');
  const notes = noteFiles.map(({ path }) => `- ${path}`).join('\n');
  const shown = `${change}\n${notes}`;
  if (shown === '\n' || shown === run.shown) return;
  run.shown = shown;
  if (change !== '')
    logger.info(`## Repository map in ${AGENTS_PATH}\n\n${change}\n`);
  if (notes !== '') logger.info(`## Project notes to write\n\n${notes}\n`);
}

/** The lines that differ, removed ones first, as in a diff without context. */
export function changedLines(
  before: readonly string[],
  after: readonly string[],
): string[] {
  // common[i][j] is how many lines before[i..] and after[j..] share, in order.
  const common = Array.from({ length: before.length + 1 }, () =>
    new Array<number>(after.length + 1).fill(0),
  );
  for (let i = before.length - 1; i >= 0; i--)
    for (let j = after.length - 1; j >= 0; j--)
      common[i][j] =
        before[i] === after[j]
          ? common[i + 1][j + 1] + 1
          : Math.max(common[i + 1][j], common[i][j + 1]);
  const lines: string[] = [];
  let i = 0;
  let j = 0;
  while (i < before.length || j < after.length)
    if (i < before.length && j < after.length && before[i] === after[j]) {
      i++;
      j++;
    } else if (
      i < before.length &&
      (j === after.length || common[i + 1][j] >= common[i][j + 1])
    )
      lines.push(`- ${before[i++]}`.trimEnd());
    else lines.push(`+ ${after[j++]}`.trimEnd());
  return lines;
}

function stagedContent(tree: Tree): ReadonlyMap<string, Buffer | null> {
  return new Map(
    tree.listChanges().map(({ path, content }) => [path, content]),
  );
}

function changedSince(
  tree: Tree,
  before: ReadonlyMap<string, Buffer | null>,
): boolean {
  const after = stagedContent(tree);
  return (
    after.size !== before.size ||
    [...after].some(([path, content]) => {
      const earlier = before.get(path);
      return (
        earlier === undefined ||
        (earlier === null || content === null
          ? earlier !== content
          : !earlier.equals(content))
      );
    })
  );
}
