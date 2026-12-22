import { execFile } from 'node:child_process';
import {
  lstat,
  mkdir,
  readdir,
  readFile,
  realpath,
  rm,
  rmdir,
  writeFile,
} from 'node:fs/promises';
import { basename, dirname, join, posix } from 'node:path';
import { promisify } from 'node:util';
import { isMap, parseDocument } from 'yaml';
import { refreshAgentsRules } from './agents/refresh';
import { AGENTS_PATH } from './agents/types';
import type { MegamonoConfig } from './config';
import { hasErrors } from './diagnostics';
import {
  DOCS_PROJECT_LOCATION,
  generateDocsIndexes,
  validateRepositoryDocs,
  type RepositoryDocument,
} from './docs';
import {
  documentProject,
  documentProjects,
  isInLayout,
  isProjectDocumentType,
  projectDocumentName,
  projectDocumentPath,
  RESERVED_DOCUMENT_NAMES,
  resolveDocsLayout,
  undeclaredProjectMessage,
  type DocsLayout,
} from './docs-layout';
import { rewriteDocumentLinks, type LinkChange } from './docs-links';

const execFileAsync = promisify(execFile);

export interface RelayoutMove {
  readonly id: string;
  /** Both paths are relative to the workspace. */
  readonly from: string;
  readonly to: string;
}

export interface RelayoutEdit {
  /** Where the file is after the move, relative to the workspace. */
  readonly path: string;
  readonly content: string;
  readonly changes: readonly LinkChange[];
}

export interface RelayoutPlan {
  readonly from: DocsLayout;
  readonly to: DocsLayout;
  readonly moves: readonly RelayoutMove[];
  readonly edits: readonly RelayoutEdit[];
  /** The new text of the Megamono configuration, when `docs.layout` changes. */
  readonly config?: { readonly path: string; readonly content: string };
  /** Old paths written outside links. They're listed for you, not changed. */
  readonly mentions: readonly string[];
  readonly notes: readonly string[];
  /** Reasons this plan can't be applied. */
  readonly problems: readonly string[];
}

export interface RelayoutOptions {
  readonly to: DocsLayout;
  readonly configPath?: string;
}

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

async function git(
  workspaceRoot: string,
  args: readonly string[],
): Promise<string> {
  const { stdout } = await execFileAsync('git', [...args], {
    cwd: workspaceRoot,
    maxBuffer: 256 * 1024 * 1024,
  });
  return stdout;
}

/** Runs Git on exact file names, which can hold characters it reads as a pattern. */
function gitOnFiles(
  workspaceRoot: string,
  args: readonly string[],
  files: readonly string[],
): Promise<string> {
  return git(workspaceRoot, ['--literal-pathspecs', ...args, '--', ...files]);
}

async function isFile(path: string): Promise<boolean> {
  return lstat(path).then(
    (entry) => entry.isFile(),
    () => false,
  );
}

async function pathExists(path: string): Promise<boolean> {
  return lstat(path).then(
    () => true,
    () => false,
  );
}

/** Where each spec and plan goes in `layout`. Files already there are left out. */
export function planDocumentMoves(
  documents: readonly RepositoryDocument[],
  layout: DocsLayout,
  docsRoot: string,
): readonly RelayoutMove[] {
  const projects = documentProjects(documents);
  return documents
    .flatMap(({ data, relativePath, archived }) => {
      const project = documentProject(data);
      if (!project || !isProjectDocumentType(data.type)) return [];
      if (isInLayout(relativePath, project, layout)) return [];
      return [
        {
          id: data.id,
          from: posix.join(docsRoot, relativePath),
          to: projectDocumentPath({
            layout,
            type: data.type,
            project,
            name: projectDocumentName(relativePath, project, projects),
            archived,
            docsRoot,
          }),
        },
      ];
    })
    .sort((left, right) => compareText(left.from, right.from));
}

/** Sets `docs.layout` and leaves the rest of the file as it was written. */
export function setConfiguredLayout(
  source: string,
  layout: DocsLayout,
): string {
  const expected = JSON.parse(source) as Record<string, unknown>;
  expected.docs = { ...(expected.docs as object | undefined), layout };
  const document = parseDocument(source, { keepSourceTokens: true });
  const docs = document.get('docs', true);
  const current = document.getIn(['docs', 'layout'], true) as
    { readonly range?: readonly [number, number, number] } | undefined;
  let edited: string | undefined;
  if (current?.range) {
    edited = `${source.slice(0, current.range[0])}"${layout}"${source.slice(current.range[1])}`;
  } else if (isMap(docs) && docs.items.length > 0) {
    const last = docs.items.at(-1);
    const key = last?.key as { readonly range?: readonly number[] };
    const value = last?.value as { readonly range?: readonly number[] };
    if (key?.range && value?.range) {
      const before = source.slice(0, key.range[0]);
      const space = /\s*$/.exec(before)?.[0] ?? '';
      edited = `${source.slice(0, value.range[1])},${space}"layout": "${layout}"${source.slice(value.range[1])}`;
    }
  }
  try {
    if (
      edited &&
      JSON.stringify(JSON.parse(edited)) === JSON.stringify(expected)
    )
      return edited;
  } catch {
    // Fall through and write the file in the standard format.
  }
  return `${JSON.stringify(expected, null, 2)}\n`;
}

function destinationProblems(moves: readonly RelayoutMove[]): string[] {
  const problems: string[] = [];
  const claimed = new Map<string, string>();
  for (const { from, to } of moves) {
    // Some file systems treat Web-00.md and web-00.md as one file.
    const key = to.toLowerCase();
    const other = claimed.get(key);
    if (other)
      problems.push(
        `${from} and ${other} would both become ${to}. Rename one of them first.`,
      );
    else claimed.set(key, from);
    if (RESERVED_DOCUMENT_NAMES.has(basename(to)))
      problems.push(
        `${from} would become ${to}, and files with that name aren't read as documents. Rename it first.`,
      );
  }
  return problems;
}

/** Works out a move between layouts. It reads files and writes nothing. */
export async function planDocsRelayout(
  workspaceRoot: string,
  config: MegamonoConfig,
  { to, configPath = 'megamono.json' }: RelayoutOptions,
): Promise<RelayoutPlan> {
  const docsRoot = posix.normalize(config.docs.root).replace(/\/$/, '');
  const from = resolveDocsLayout(config);
  const { documents, diagnostics } = await validateRepositoryDocs(
    workspaceRoot,
    config,
  );
  const problems = diagnostics
    .filter(
      ({ severity, code }) =>
        severity === 'error' && code !== DOCS_PROJECT_LOCATION,
    )
    .map(
      ({ path, message }) => `${path ? `${docsRoot}/${path}: ` : ''}${message}`,
    );
  for (const { data, relativePath } of documents) {
    const undeclared = undeclaredProjectMessage(data);
    if (undeclared) problems.push(`${docsRoot}/${relativePath}: ${undeclared}`);
  }

  const moves = planDocumentMoves(documents, to, docsRoot);
  problems.push(...destinationProblems(moves));
  for (const move of moves) {
    if (await pathExists(join(workspaceRoot, move.to)))
      problems.push(
        `${move.to} already exists, so ${move.from} can't move there.`,
      );
    const folder = posix.dirname(move.to);
    if (await isFile(join(workspaceRoot, folder)))
      problems.push(`${folder} is a file, so ${move.from} can't move into it.`);
  }

  const source = await readFile(join(workspaceRoot, configPath), 'utf8');
  const configEdit =
    from === to
      ? {}
      : {
          config: {
            path: configPath,
            content: setConfiguredLayout(source, to),
          },
        };
  const notes: string[] = [];
  const base = { from, to, moves, ...configEdit };
  if (moves.length === 0)
    return { ...base, edits: [], mentions: [], notes, problems };

  let files: readonly string[];
  let prefix: string;
  try {
    prefix = (await git(workspaceRoot, ['rev-parse', '--show-prefix'])).trim();
    files = (await git(workspaceRoot, ['ls-files', '-z', '--full-name', ':/']))
      .split('\0')
      .filter(Boolean);
  } catch {
    problems.push(
      'The files move with git mv, so this needs a Git repository. Run git init and commit your files first.',
    );
    return { ...base, edits: [], mentions: [], notes, problems };
  }

  const links = await planLinkEdits({
    workspaceRoot,
    prefix,
    files,
    docsRoot,
    moves,
    problems,
    notes,
  });
  const tracked = new Set(files);
  for (const move of moves)
    if (!tracked.has(`${prefix}${move.from}`))
      problems.push(
        `${move.from} isn't tracked by Git. Add and commit it first, or move it by hand.`,
      );
  notes.push(...relayoutNotes(prefix, files, moves, to, docsRoot));
  notes.push(...publicReviewNotes(documents, links.edits, moves, docsRoot));
  return { ...base, ...links, notes, problems: [...new Set(problems)] };
}

function relayoutNotes(
  prefix: string,
  files: readonly string[],
  moves: readonly RelayoutMove[],
  to: DocsLayout,
  docsRoot: string,
): string[] {
  const notes: string[] = [];
  if (to !== 'flat') return notes;
  const deep = moves.filter(({ from }) => {
    const parts = from.slice(docsRoot.length + 1).split('/');
    return parts.length - (parts[0] === 'archives' ? 1 : 0) > 3;
  });
  if (deep.length > 0)
    notes.push(
      `Flat docs have no subfolders, so ${deep.map(({ from }) => from).join(', ')} ${deep.length === 1 ? 'takes its folder into its name' : 'take their folders into their names'}. Going back to nested won't recreate ${deep.length === 1 ? 'that folder' : 'those folders'}.`,
    );
  const moved = new Set(moves.map(({ from }) => `${prefix}${from}`));
  const folders = new Set(moves.map(({ from }) => posix.dirname(from)));
  for (const folder of [...folders].sort(compareText)) {
    const left = files.filter(
      (file) => file.startsWith(`${prefix}${folder}/`) && !moved.has(file),
    );
    const parts = folder.slice(docsRoot.length + 1).split('/');
    if (left.length > 0 && parts.at(-1) !== 'specs' && parts.at(-1) !== 'plans')
      notes.push(
        `${folder}/ stays, because it also holds ${left.map((file) => file.slice(prefix.length + folder.length + 1)).join(', ')}. Only specs and plans move.`,
      );
  }
  return notes;
}

function publicReviewNotes(
  documents: readonly RepositoryDocument[],
  edits: readonly RelayoutEdit[],
  moves: readonly RelayoutMove[],
  docsRoot: string,
): string[] {
  const edited = new Set(edits.map(({ path }) => path));
  const moved = new Set(moves.map(({ from }) => from));
  const affected = documents
    .filter(({ data }) => data.visibility === 'public')
    .map(({ relativePath }) => posix.join(docsRoot, relativePath))
    .filter((path) => edited.has(path) && !moved.has(path));
  return affected.length > 0
    ? [
        `Links change in public documents: ${affected.join(', ')}. Review each one and update its visibility_reviewed_at, or megamono-docs:validate will ask you to.`,
      ]
    : [];
}

/** Folders that hold nothing once the moved files have left them. */
function emptiedFolders(
  files: readonly string[],
  destinations: ReadonlyMap<string, string>,
): ReadonlySet<string> {
  const parents = (path: string): string[] => {
    const folder = posix.dirname(path);
    return folder === '.' ? [] : [folder, ...parents(folder)];
  };
  const kept = new Set(
    files.flatMap((file) => parents(destinations.get(file) ?? file)),
  );
  return new Set(
    [...destinations.keys()].flatMap(parents).filter((path) => !kept.has(path)),
  );
}

interface LinkPlanInput {
  readonly workspaceRoot: string;
  /** The workspace's folder inside the Git repository, with a last slash. */
  readonly prefix: string;
  readonly files: readonly string[];
  readonly docsRoot: string;
  readonly moves: readonly RelayoutMove[];
  readonly problems: string[];
  readonly notes: string[];
}

async function planLinkEdits({
  workspaceRoot,
  prefix,
  files,
  docsRoot,
  moves,
  problems,
  notes,
}: LinkPlanInput): Promise<{
  readonly edits: readonly RelayoutEdit[];
  readonly mentions: readonly string[];
}> {
  const destinations = new Map(
    moves.map(({ from, to }) => [`${prefix}${from}`, `${prefix}${to}`]),
  );
  const emptied = emptiedFolders(files, destinations);
  const folderLinks = new Set<string>();
  let current = '';
  const relocate = (path: string): string => {
    const destination = destinations.get(path);
    if (destination) return destination;
    if (emptied.has(path)) folderLinks.add(`${current} (to ${path}/)`);
    // Some sites link to a page without its extension.
    const page = destinations.get(`${path}.md`);
    return page ? page.slice(0, -'.md'.length) : path;
  };
  const upward = posix.relative(posix.join('/', prefix), '/');
  const absolute = (file: string) => join(workspaceRoot, upward, file);
  const docsPrefix = `${prefix}${docsRoot}/`;
  const indexes = new Set([
    `${docsPrefix}INDEX.md`,
    `${docsPrefix}archives/INDEX.md`,
  ]);
  const oldPaths = moves.map(({ from }) => from);
  const mentions: string[] = [];
  const collectMentions = (file: string, content: string) => {
    if (!content.includes(`${docsRoot}/`)) return;
    content.split('\n').forEach((line, index) => {
      if (oldPaths.some((path) => line.includes(path)))
        mentions.push(`${file}:${index + 1}`);
    });
  };

  const edits: RelayoutEdit[] = [];
  const markdown = files.filter(
    (file) =>
      /\.(?:md|mdx|markdown)$/i.test(file) &&
      // Indexes are regenerated, and .megamono holds records of past runs.
      !indexes.has(file) &&
      !file.startsWith(`${prefix}.megamono/`),
  );
  for (const file of markdown) {
    if (!(await isFile(absolute(file)))) continue;
    const bytes = await readFile(absolute(file));
    const source = bytes.toString('utf8');
    const to = destinations.get(file) ?? file;
    const path = posix.relative(posix.join('/', prefix), posix.join('/', to));
    if (
      to === file &&
      !file.startsWith(docsPrefix) &&
      !/specs|plans/i.test(source)
    )
      continue;
    current = path;
    try {
      const { content, changes } = await rewriteDocumentLinks({
        source,
        from: file,
        to,
        relocate,
      });
      collectMentions(path, content);
      if (changes.length === 0) continue;
      if (!Buffer.from(source, 'utf8').equals(bytes))
        throw new Error(
          `${file} isn't UTF-8, so its links can't be updated. Convert it first.`,
        );
      edits.push({ path, content, changes });
    } catch (error) {
      problems.push((error as Error).message);
    }
  }
  if (folderLinks.size > 0)
    notes.push(
      `These files link to a folder that goes away: ${[...folderLinks].sort(compareText).join(', ')}. Point them somewhere else, such as ${docsRoot}/INDEX.md.`,
    );
  const scanned = new Set(markdown);
  const candidates = await git(workspaceRoot, [
    'grep',
    '-l',
    '-z',
    '-I',
    '-F',
    '--full-name',
    '-e',
    `${docsRoot}/`,
    '--',
    ':/',
  ]).catch(() => '');
  for (const file of candidates.split('\0').filter(Boolean)) {
    if (
      scanned.has(file) ||
      indexes.has(file) ||
      file.startsWith(`${prefix}.megamono/`)
    )
      continue;
    collectMentions(
      posix.relative(posix.join('/', prefix), posix.join('/', file)),
      await readFile(absolute(file), 'utf8'),
    );
  }
  return {
    edits: edits.sort((left, right) => compareText(left.path, right.path)),
    mentions: mentions.sort(compareText),
  };
}

export function relayoutIsEmpty(plan: RelayoutPlan): boolean {
  return plan.moves.length === 0 && !plan.config;
}

/** Uncommitted and untracked files, as Git's short status lists them. */
export async function uncommittedChanges(
  workspaceRoot: string,
): Promise<readonly string[]> {
  return (
    await git(workspaceRoot, [
      'status',
      '--porcelain',
      '--untracked-files=all',
      '--',
      ':/',
    ])
  )
    .split('\n')
    .filter(Boolean);
}

/** Removes the folders a move emptied, up to `specs/` or `plans/`. */
async function removeEmptyFolders(
  workspaceRoot: string,
  moves: readonly RelayoutMove[],
): Promise<void> {
  const folders = new Set(moves.map(({ from }) => posix.dirname(from)));
  for (const folder of folders) {
    let current = folder;
    while (!['specs', 'plans', '.', '/'].includes(posix.basename(current))) {
      const path = join(workspaceRoot, current);
      const entries = await readdir(path).catch(() => ['missing']);
      if (entries.length > 0) break;
      await rmdir(path);
      current = posix.dirname(current);
    }
  }
}

/**
 * Applies a plan and stages the result, so one commit holds the whole move. If
 * a step fails, every file goes back to how it was committed.
 */
export async function applyDocsRelayout(
  workspaceRoot: string,
  config: MegamonoConfig,
  plan: RelayoutPlan,
): Promise<{ readonly renames: number }> {
  if (plan.problems.length > 0)
    throw new Error(
      `Nothing has moved. Fix these first:\n${plan.problems.map((problem) => `- ${problem}`).join('\n')}`,
    );
  let dirty: readonly string[];
  try {
    dirty = await uncommittedChanges(workspaceRoot);
  } catch {
    throw new Error(
      'Nothing has moved. The files move with git mv, so this needs a Git repository.',
    );
  }
  if (dirty.length > 0)
    throw new Error(
      `Nothing has moved, because these files have uncommitted changes:\n${dirty.slice(0, 20).join('\n')}${dirty.length > 20 ? `\nand ${dirty.length - 20} more` : ''}\nCommit them first, so the move is one change you can review or undo.`,
    );

  const root = await realpath(workspaceRoot);
  const docsRoot = posix.normalize(config.docs.root).replace(/\/$/, '');
  const generated = [
    `${docsRoot}/INDEX.md`,
    `${docsRoot}/archives/INDEX.md`,
    '.megamono/artifacts.json',
    AGENTS_PATH,
  ];
  const created = new Set(plan.moves.map(({ to }) => to));
  const edited = [
    ...plan.edits.map(({ path }) => path),
    ...(plan.config ? [plan.config.path] : []),
  ];
  try {
    for (const { from, to } of plan.moves) {
      await mkdir(dirname(join(root, to)), { recursive: true });
      // Without --force, git mv refuses to replace a file.
      await gitOnFiles(root, ['mv'], [from, to]);
    }
    for (const { path, content } of plan.edits)
      await writeFile(join(root, path), content, 'utf8');
    if (plan.config)
      await writeFile(
        join(root, plan.config.path),
        plan.config.content,
        'utf8',
      );
    await removeEmptyFolders(root, plan.moves);
    const next: MegamonoConfig = {
      ...config,
      docs: { ...config.docs, layout: plan.to },
    };
    const validation = await validateRepositoryDocs(root, next);
    if (hasErrors(validation.diagnostics))
      throw new Error(
        validation.diagnostics
          .filter(({ severity }) => severity === 'error')
          .map(({ path, message }) => `${path ?? ''}: ${message}`)
          .join('\n'),
      );
    await generateDocsIndexes(root, next, validation.documents);
    // The rules name the layout's paths.
    refreshAgentsRules(root);
    const changed = [];
    for (const path of [...edited, ...generated])
      if (await pathExists(join(root, path))) changed.push(path);
    await gitOnFiles(root, ['add'], changed);
  } catch (error) {
    await restoreCommitted(root, plan.moves, created, [
      ...edited,
      ...generated,
    ]);
    throw new Error(
      `The move failed, so everything is back as it was: ${(error as Error).message}`,
      { cause: error },
    );
  }
  const status = await git(root, [
    'diff',
    '--cached',
    '--find-renames',
    '-l0',
    '--diff-filter=R',
    '--name-only',
    '-z',
  ]);
  return { renames: status.split('\0').filter(Boolean).length };
}

/** Puts back only the files this run touched. The tree was clean before it. */
async function restoreCommitted(
  root: string,
  moves: readonly RelayoutMove[],
  created: ReadonlySet<string>,
  touched: readonly string[],
): Promise<void> {
  const committed = new Set(
    (await git(root, ['ls-tree', '-r', '-z', '--name-only', 'HEAD']))
      .split('\0')
      .filter(Boolean),
  );
  for (const { from, to } of moves) {
    // A move that never happened leaves its file where it was.
    if (await pathExists(join(root, from))) continue;
    await mkdir(dirname(join(root, from)), { recursive: true });
    await gitOnFiles(root, ['mv'], [to, from]);
  }
  const paths = [
    ...moves.map(({ from }) => from),
    ...touched.filter((path) => !created.has(path)),
  ];
  const restore = paths.filter((path) => committed.has(path));
  if (restore.length > 0)
    await gitOnFiles(
      root,
      ['restore', '--source=HEAD', '--staged', '--worktree'],
      restore,
    );
  for (const path of paths)
    if (!committed.has(path) && !created.has(path)) {
      await rm(join(root, path), { force: true });
      await gitOnFiles(
        root,
        ['rm', '--cached', '--ignore-unmatch', '-q'],
        [path],
      );
    }
  await removeEmptyFolders(
    root,
    moves.map(({ id, from, to }) => ({ id, from: to, to: from })),
  );
}

export interface DocsLayoutDecision {
  readonly code: 'docs-layout-mismatch' | 'docs-layout-nested-suggested';
  readonly summary: string;
  readonly files: readonly string[];
  /** The Nx target and options that preview the change. */
  readonly target: string;
}

/**
 * What `megamono tidy` should ask about the layout. These are decisions for a
 * person, never safe fixes, and an empty list means there is nothing to ask.
 */
export function docsLayoutDecisions(
  documents: readonly RepositoryDocument[],
  config: MegamonoConfig,
): readonly DocsLayoutDecision[] {
  const layout = resolveDocsLayout(config);
  const misplaced = planDocumentMoves(documents, layout, config.docs.root);
  if (misplaced.length > 0) {
    const other = layout === 'nested' ? 'flat' : 'nested';
    // When nothing fits the setting but everything fits the other layout, the
    // setting is probably what's wrong.
    const suggested =
      planDocumentMoves(documents, other, config.docs.root).length === 0
        ? other
        : layout;
    return [
      {
        code: 'docs-layout-mismatch',
        summary: `${misplaced.length} ${misplaced.length === 1 ? "spec or plan isn't" : "specs and plans aren't"} where ${layout} docs put them`,
        files: misplaced.map(({ from }) => from),
        target: `megamono-docs:relayout --to=${suggested}`,
      },
    ];
  }
  const withSpecs = documentProjects(
    documents.filter(({ data }) => data.type === 'spec'),
  );
  return layout === 'flat' && withSpecs.size >= 3
    ? [
        {
          code: 'docs-layout-nested-suggested',
          summary: `${withSpecs.size} projects have specs, so a folder for each may be easier to read`,
          files: [],
          target: 'megamono-docs:relayout --to=nested',
        },
      ]
    : [];
}
