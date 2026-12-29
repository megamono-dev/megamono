import { logger, type Tree } from '@nx/devkit';
import { initializeWorkspace } from '../generators/workspace-init/workspace-init';
import { isNoteEntry } from './agents/note-files';
import { workspaceFilesInTree } from './agents/tree';
import { isReadable } from './readable-text';
import { AGENTS_SECTIONS } from './agents/sections';
import { AGENTS_PATH } from './agents/types';
import { editedSectionMessage } from './agents/freshness';
import {
  assertSupportedMegamonoConfigVersion,
  megamonoConfigSchema,
  type MegamonoConfig,
} from './config';
import { updateMegamonoRanges } from './dependency-compatibility';
import {
  ARTIFACT_REGISTRY_PATH,
  extractManagedSection,
  hasMarkers,
  installedArtifactHash,
  keepLineEndings,
  ejectCommand,
  lostMarkersMessage,
  readArtifactRegistry,
  replaceManagedSection,
  upsertArtifactEntry,
  writeArtifactRegistry,
  type ManagedArtifactEntry,
  type ManagedArtifactRegistry,
} from './managed-artifacts';
import {
  applyManagedSkillTemplates,
  loadManagedSkillTemplates,
  skillArtifactId,
  skillDirectory,
  skillFilesInTheWay,
} from './managed-skills';
import { packageManagerAdapter } from './package-manager';
import { nodePinFix } from './runtime-policy';
import { SKILLS_PROJECTION_ARTIFACT_ID } from './skills-projection';
import { runOnCopy } from './tree-copy';
import type { WorkspaceInitModule } from './workspace-init-plan';
import { leaveLinked } from './workspace-links';
import { RUNTIME_POLICY, treeNodeDeclarations } from './workspace-runtime';

const REUSABLE_CI = '.github/workflows/megamono-ci-reusable.yml';

/**
 * Bring the files Megamono manages up to the installed version. For the
 * migrations in `migrations.json`.
 *
 * `workspace-init` renders every file, on a copy of the tree, one adopted
 * module at a time. Only registered files and sections that nobody has edited
 * come back from the copy. So a person's own files, settings, tags and packages
 * stay as they are, and nothing appears for a module that was never adopted.
 * Nothing is written through a symbolic link.
 */
export async function refreshManagedFiles(tree: Tree): Promise<void> {
  if (!tree.exists('megamono.json')) return;
  let config: MegamonoConfig;
  let artifacts: readonly ManagedArtifactEntry[];
  try {
    const source: unknown = JSON.parse(
      tree.read('megamono.json', 'utf8') ?? '',
    );
    assertSupportedMegamonoConfigVersion(source, 'megamono.json');
    config = megamonoConfigSchema.parse(source);
    artifacts = readArtifactRegistry(tree).artifacts;
  } catch {
    logger.warn(
      "Megamono couldn't read megamono.json or .megamono/artifacts.json, so it didn't update its files. Run the megamono:check target to see what's wrong. After fixing it, run the migrations again.",
    );
    return;
  }
  // Without the registry, nobody could tell what's Megamono's the next time.
  if (leaveLinked(tree, ARTIFACT_REGISTRY_PATH)) return;
  const nx = packageManagerAdapter(config.conventions.packageManager).agentNx;
  const owned = artifacts.filter(
    ({ state, mode }) =>
      state !== 'ejected' && (mode === 'managed' || mode === 'managed-section'),
  );
  const deleted: ManagedArtifactEntry[] = [];
  for (const artifact of owned) {
    if (isLinked(tree, artifact)) continue;
    if (deletedPaths(tree, artifact).length > 0) deleted.push(artifact);
    else if (isEdited(tree, artifact))
      logger.warn(editedMessage(tree, artifact, nx));
  }
  if (deleted.length > 0) logger.warn(deletedMessage(tree, deleted, nx));

  updateMegamonoRanges(tree, new Set(config.adoption.modules));
  if (config.adoption.modules.includes('skills')) refreshSkills(tree);
  for (const module of modulesToRender(config, owned)) {
    try {
      const copy = await runOnCopy(tree, (copy) => {
        keepNodeVersion(copy, owned);
        return initializeWorkspace(
          copy,
          {
            only: module,
            yes: true,
            interactive: false,
            platforms: config.platforms.join(',') || undefined,
            // Only for a tag that the copy may need, which isn't kept.
            ...(module === 'lint' ? { defaultPlatform: 'node' as const } : {}),
            ...(module === 'ci' ? { ciMode: ciMode(owned) } : {}),
          },
          true,
          false,
        );
      });
      takeManagedFiles(tree, copy, module);
    } catch (error) {
      logger.warn(
        `Megamono couldn't update its ${module} files: ${(error as Error).message} After fixing that, run the migrations again.`,
      );
    }
  }
}

/** The ones with files to update. `agents` is last, as its map shows the rest. */
function modulesToRender(
  config: MegamonoConfig,
  owned: readonly ManagedArtifactEntry[],
): readonly WorkspaceInitModule[] {
  const { modules } = config.adoption;
  const withFiles = modules.filter(
    (module) =>
      module !== 'skills' &&
      module !== 'agents' &&
      owned.some((artifact) => artifact.module === module),
  );
  const agents = modules.filter((module) => module === 'agents');
  const selected = [...withFiles, ...agents];
  // Any module renders the files that every repository has.
  return selected.length > 0 ? selected : modules.slice(0, 1);
}

function ciMode(owned: readonly ManagedArtifactEntry[]) {
  return owned.some(
    ({ id, target }) => id === 'ci.affected' && target === REUSABLE_CI,
  )
    ? ('reusable' as const)
    : ('standalone' as const);
}

/**
 * Without a pin, the workflows name the Node version Megamono recommended when
 * it wrote them. Another major is the owner's decision, so keep that one while
 * it still gets security fixes.
 */
function keepNodeVersion(
  copy: Tree,
  owned: readonly ManagedArtifactEntry[],
): void {
  const { pins, range } = treeNodeDeclarations(copy);
  if (pins.length > 0 || range !== undefined) return;
  for (const { mode, target } of owned) {
    if (mode !== 'managed' || !target.startsWith('.github/workflows/'))
      continue;
    const version = /^\s*node-version: '?([\d.]+)'?\s*$/m.exec(
      copy.read(target, 'utf8') ?? '',
    )?.[1];
    if (!version || nodePinFix(version, RUNTIME_POLICY)) continue;
    copy.write('.node-version', `${version}\n`);
    return;
  }
}

/** Also when the link is a parent folder, or one file of a skill. */
function isLinked(
  tree: Tree,
  { id, target, files = [] }: ManagedArtifactEntry,
): boolean {
  // This one is meant to be a link, and only workspace-init makes it.
  if (id === SKILLS_PROJECTION_ARTIFACT_ID) return false;
  return [target, ...files.map((file) => `${target}/${file}`)].some((path) =>
    leaveLinked(tree, path),
  );
}

/** What is gone: the file, the folder of a skill, or some of its files. */
function deletedPaths(
  tree: Tree,
  { id, target, files }: ManagedArtifactEntry,
): readonly string[] {
  if (id === SKILLS_PROJECTION_ARTIFACT_ID) return [];
  if (!files) return tree.exists(target) ? [] : [target];
  const paths = files.map((file) => `${target}/${file}`);
  const gone = paths.filter((path) => !tree.exists(path));
  return gone.length === paths.length ? [target] : gone;
}

function deletedMessage(
  tree: Tree,
  deleted: readonly ManagedArtifactEntry[],
  nx: string,
): string {
  // Ejecting a section needs the markers in its file.
  const canEject = ({ mode, ejectable }: ManagedArtifactEntry) =>
    ejectable && mode !== 'managed-section';
  const names = new Set(
    deleted.flatMap((artifact) =>
      deletedPaths(tree, artifact).map((path) =>
        canEject(artifact) ? `${path} (${artifact.id})` : path,
      ),
    ),
  );
  const keep = deleted.some(canEject)
    ? ` To keep one deleted, run ${nx} g @megamono/plugin:workspace-eject --artifact= with the ID in brackets.`
    : '';
  return `Someone deleted files that Megamono manages, so they stay deleted: ${[...names].join(', ')}. To get one back, restore it from Git, then run the migrations again.${keep}`;
}

function isEdited(tree: Tree, artifact: ManagedArtifactEntry): boolean {
  const { id, mode, target } = artifact;
  if (id === SKILLS_PROJECTION_ARTIFACT_ID) return false;
  if (!(artifact.files ? tree.children(target).length : tree.exists(target)))
    return false;
  const hash = installedArtifactHash(artifact, (path) => tree.read(path));
  return mode === 'managed-section' || hash !== undefined
    ? hash !== artifact.installedHash
    : false;
}

function editedMessage(
  tree: Tree,
  artifact: ManagedArtifactEntry,
  nx: string,
): string {
  const { id, mode, target, ejectable } = artifact;
  const source = tree.read(target, 'utf8');
  const section = AGENTS_SECTIONS.find((candidate) => candidate.id === id);
  if (section) return editedSectionMessage(section.id, nx, source);
  const { startDelimiter, endDelimiter } = artifact;
  if (startDelimiter && endDelimiter) {
    const markers = { id, target, startDelimiter, endDelimiter, ejectable };
    if (!hasMarkers(source, markers)) return lostMarkersMessage(markers, nx);
  }
  const what =
    mode === 'managed-section' ? `Megamono's section in ${target}` : target;
  const eject = ejectCommand(artifact, nx);
  return `Someone edited ${what} by hand, so Megamono leaves it alone.${eject ? ` To make it yours, run ${eject}.` : ''} To get Megamono's new version, restore it from Git, then run the migrations again.`;
}

function refreshSkills(tree: Tree): void {
  const { artifacts } = readArtifactRegistry(tree);
  const templates = loadManagedSkillTemplates().filter((template) => {
    const artifact = artifacts.find(
      ({ id }) => id === skillArtifactId(template.name),
    );
    if (artifact?.state === 'ejected') return true;
    // A skill can be new here, or get new files in a folder that is a link.
    const paths = Object.keys(template.files).map(
      (file) => `${skillDirectory(template.name)}/${file}`,
    );
    if (
      (artifact && isLinked(tree, artifact)) ||
      paths.some((path) => leaveLinked(tree, path))
    )
      return false;
    const [blocker] =
      artifact && !isEdited(tree, artifact)
        ? skillFilesInTheWay(tree, template, artifact)
        : [];
    if (blocker)
      logger.warn(
        `Megamono left the ${template.name} skill as it is, because its new version would overwrite your ${blocker}. Move or delete that file, then run the migrations again.`,
      );
    return !blocker;
  });
  applyManagedSkillTemplates(tree, templates);
}

function takeManagedFiles(
  tree: Tree,
  copy: Tree,
  module: WorkspaceInitModule,
): void {
  const before = readArtifactRegistry(tree);
  let registry = before;
  for (const rendered of readArtifactRegistry(copy).artifacts) {
    const { id, target, startDelimiter, endDelimiter } = rendered;
    if (AGENTS_SECTIONS.some((section) => section.id === id)) {
      // Both sections come together: the map is new, and has no entry yet.
      if (
        module !== 'agents' ||
        !tree.exists(AGENTS_PATH) ||
        leaveLinked(tree, AGENTS_PATH) ||
        !isReadable(workspaceFilesInTree(tree), AGENTS_PATH)
      )
        continue;
      tree.write(AGENTS_PATH, copy.read(AGENTS_PATH) ?? '');
      registry = upsertArtifactEntry(registry, rendered);
      continue;
    }
    const current = before.artifacts.find((artifact) => artifact.id === id);
    if (isNoteEntry(rendered)) {
      // Like the map, a note can be new here. A deleted one stays deleted.
      if (
        module !== 'agents' ||
        (current && !tree.exists(current.target)) ||
        leaveLinked(tree, target)
      )
        continue;
      const content = copy.read(target);
      if (content === null) continue;
      if (!tree.read(target)?.equals(content)) tree.write(target, content);
      registry = upsertArtifactEntry(registry, rendered);
      continue;
    }
    if (
      !current ||
      current.state === 'ejected' ||
      current.files ||
      !['managed', 'managed-section'].includes(current.mode) ||
      current.target !== target ||
      current.installedHash === rendered.installedHash ||
      !tree.exists(target) ||
      isLinked(tree, current) ||
      isEdited(tree, current)
    )
      continue;
    const source = tree.read(target, 'utf8') ?? '';
    // Formatting the copy turned a CRLF checkout into LF.
    const content = keepLineEndings(source, copy.read(target, 'utf8') ?? '');
    if (startDelimiter && endDelimiter) {
      const body = extractManagedSection(content, startDelimiter, endDelimiter);
      if (body === undefined) continue;
      tree.write(
        target,
        replaceManagedSection(source, startDelimiter, endDelimiter, body),
      );
    } else tree.write(target, content);
    registry = upsertArtifactEntry(registry, rendered);
  }
  if (module === 'agents') registry = withoutRenamedNotes(registry, copy);
  if (registry !== before) writeArtifactRegistry(tree, registry);
}

/** The note of a renamed project has a new ID, so the old one goes. */
function withoutRenamedNotes(
  registry: ManagedArtifactRegistry,
  copy: Tree,
): ManagedArtifactRegistry {
  const rendered = readArtifactRegistry(copy).artifacts.filter(isNoteEntry);
  const artifacts = registry.artifacts.filter(
    (artifact) =>
      !isNoteEntry(artifact) ||
      rendered.some(({ id }) => id === artifact.id) ||
      !rendered.some(({ target }) => target === artifact.target),
  );
  return artifacts.length === registry.artifacts.length
    ? registry
    : { ...registry, artifacts };
}
