import { isUtf8 } from 'node:buffer';
import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';
import type { Tree } from '@nx/devkit';
import {
  extractManagedSection,
  hashArtifactBytes,
  hashArtifactFileSet,
  hashManagedSection,
  readArtifactRegistry,
  readArtifactRegistryFromDisk,
  type ManagedArtifactEntry,
} from '../managed-artifacts';
import { isIgnored } from './git';
import type { TidyContext, TidyOwnership, TidySafeFix } from './types';

/** Installed, generated or another tool's. Registered artifacts are ours. */
const OTHER_TOOLS =
  /(?:^|\/)(?:\.git|\.nx|\.yalc|node_modules|vendor|\.claude|\.codex|\.cursor|\.gemini|\.grok|\.idea|\.opencode|\.vscode)(?:\/|$)/;
const SOURCE =
  /\.(?:[cm]?[jt]sx?|astro|cs|css|dart|go|gradle|html|java|kts?|less|m|mm|php|prisma|py|rb|rs|s[ac]ss|sql|svelte|swift|vue)$/i;

function covers(artifact: ManagedArtifactEntry, path: string): boolean {
  return artifact.files
    ? artifact.files.some((file) => `${artifact.target}/${file}` === path)
    : artifact.target === path;
}

/** The artifact's hash in a tree, or undefined when part of it is missing. */
function artifactHash(
  read: (path: string) => Buffer | null,
  artifact: ManagedArtifactEntry,
): string | undefined {
  if (artifact.files) {
    const files: Record<string, Buffer> = {};
    for (const file of artifact.files) {
      const content = read(`${artifact.target}/${file}`);
      if (!content) return undefined;
      files[file] = content;
    }
    return hashArtifactFileSet(files);
  }
  const content = read(artifact.target);
  if (!content) return undefined;
  if (artifact.mode !== 'managed-section') return hashArtifactBytes(content);
  const section = extractManagedSection(
    content.toString('utf8'),
    artifact.startDelimiter ?? '',
    artifact.endDelimiter ?? '',
  );
  return section === undefined ? undefined : hashManagedSection(section);
}

function readFrom(root: string) {
  return (path: string): Buffer | null => {
    const file = join(root, path);
    return existsSync(file) && lstatSync(file).isFile()
      ? readFileSync(file)
      : null;
  };
}

/** Who owns a file, judged from the workspace as it is on disk. */
export function fileOwnership(root: string, path: string): TidyOwnership {
  const artifacts = readArtifactRegistryFromDisk(root).artifacts.filter(
    (artifact) => covers(artifact, path) && artifact.mode !== 'seeded',
  );
  if (artifacts.some(({ state }) => state === 'ejected')) return 'ejected';
  const owned = artifacts.filter(({ mode }) => mode !== 'managed-section');
  if (owned.length === 0) return 'repository';
  if (owned.every(({ mode }) => mode === 'derived')) return 'derived';
  return owned.every(
    (artifact) =>
      artifactHash(readFrom(root), artifact) === artifact.installedHash,
  )
    ? 'managed'
    : 'edited';
}

/** Why tidy may not change a path, or undefined when it may. */
function pathProblem(
  context: TidyContext,
  path: string,
  registered: boolean,
): string | undefined {
  const root = realpathSync(context.root);
  const file = resolve(root, path);
  if (!file.startsWith(`${root}${sep}`)) return 'is outside the repository';
  if (isBehindSymlink(root, path)) return 'is behind a symbolic link';
  if (registered) return undefined;
  if (OTHER_TOOLS.test(path)) return 'belongs to another tool';
  if (SOURCE.test(path)) return 'is source code';
  return undefined;
}

function isBehindSymlink(workspaceRoot: string, path: string): boolean {
  const root = realpathSync(workspaceRoot);
  let existing = resolve(root, path);
  // A link to something that doesn't exist is still a link.
  while (!lstatSync(existing, { throwIfNoEntry: false }))
    existing = dirname(existing);
  return (
    lstatSync(existing).isSymbolicLink() || realpathSync(existing) !== existing
  );
}

/** Whether tidy has to leave a file alone, whatever a fix would do to it. */
export function isOffLimits(context: TidyContext, path: string): boolean {
  return (
    context.ownership(path) !== 'repository' ||
    pathProblem(context, path, false) !== undefined
  );
}

export interface StagedChange {
  readonly path: string;
  readonly type: 'CREATE' | 'UPDATE' | 'DELETE';
}

/**
 * Why a fix has to wait for a person, from what it staged. This is one rule for
 * every fix: tidy only rewrites, moves or deletes a file that Git tracks, and
 * that has no changes since the last commit. New files are fine.
 */
export function reasonToAsk(
  { moves = [] }: Pick<TidySafeFix, 'moves'>,
  changes: readonly StagedChange[],
  context: TidyContext,
): string | undefined {
  for (const { path, type } of changes) {
    if (!resolve(context.root, path).startsWith(`${context.root}${sep}`))
      continue;
    if (isBehindSymlink(context.root, path))
      return `${path} is a symbolic link or is behind one, so tidy leaves it alone. Change the file it points to yourself.`;
    if (type === 'CREATE') {
      if (moves.some(({ to }) => to === path) && isIgnored(context.root, path))
        return `Git ignores ${path}, so the file would drop out of Git. Change .gitignore, or move it yourself.`;
      continue;
    }
    const problem = context.restoreProblem(path);
    if (problem) return problem;
    if (
      (type === 'UPDATE' || moves.some(({ from }) => from === path)) &&
      !isUtf8(readFileSync(join(context.root, path)))
    )
      return `${path} isn't UTF-8, so tidy can't change it safely. Convert it first, or make the change yourself.`;
  }
  return undefined;
}

/**
 * The promises tidy makes about other people's files, checked on what a fix
 * staged. A failure here is a bug in the fix, so it stops the run before
 * anything is written.
 */
export function assertAllowed(
  fix: string,
  proposal: Pick<TidySafeFix, 'deletes' | 'moves'>,
  changes: readonly StagedChange[],
  context: TidyContext,
): void {
  const refuse = (path: string, reason: string): never => {
    throw new Error(`${fix} tried to change ${path}, which ${reason}.`);
  };
  // The staged registry has the files that a new template version adds.
  const artifacts = [
    ...readArtifactRegistryFromDisk(context.root).artifacts,
    ...readArtifactRegistry(context.tree).artifacts,
  ];
  for (const { path, type } of changes) {
    const registered = artifacts.some(
      (artifact) => artifact.mode !== 'seeded' && covers(artifact, path),
    );
    const problem = pathProblem(context, path, registered);
    if (problem) refuse(path, problem);
    if (['edited', 'ejected'].includes(context.ownership(path)))
      refuse(path, 'someone has edited or ejected');
    if (type !== 'DELETE') continue;
    const moved = proposal.moves?.find(({ from }) => from === path);
    // Megamono wrote it and nobody has edited it, so it can be written again.
    const registeredFile = context.ownership(path) === 'managed';
    if (
      !registeredFile &&
      !(moved && context.tree.exists(moved.to)) &&
      !proposal.deletes?.includes(path)
    )
      refuse(path, "its plan doesn't delete");
  }
}

/** Checks on the finished change set, against the workspace on disk. */
export function assertUntouched(
  context: TidyContext,
  original: TidyContext['documents'],
  tree: Tree,
): void {
  const changed = new Set(tree.listChanges().map(({ path }) => path));
  for (const document of original) {
    const path = `${context.docsRoot}/${document.relativePath}`;
    if (
      changed.has(path) &&
      ['spec', 'decision'].includes(document.data.type) &&
      document.data.status === 'accepted'
    )
      throw new Error(`${path} is accepted, so tidy can't change it.`);
  }
  const after = new Map(
    readArtifactRegistry(tree).artifacts.map((entry) => [entry.id, entry]),
  );
  for (const before of readArtifactRegistryFromDisk(context.root).artifacts) {
    if (before.mode === 'seeded' || before.mode === 'derived') continue;
    const onDisk = artifactHash(readFrom(context.root), before);
    const entry = after.get(before.id);
    const staged = entry && artifactHash((path) => tree.read(path), entry);
    const pristine =
      before.state !== 'ejected' && onDisk === before.installedHash;
    if (pristine ? staged !== entry?.installedHash : staged !== onDisk)
      throw new Error(
        pristine
          ? `The change to ${before.target} wasn't recorded in the artifact registry.`
          : `${before.target} has been edited or ejected, so tidy can't change it.`,
      );
  }
}
