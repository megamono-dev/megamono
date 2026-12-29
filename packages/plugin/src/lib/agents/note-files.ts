import { lstatSync, realpathSync } from 'node:fs';
import { join, posix } from 'node:path';
import { isInside } from '../file-record';
import {
  extractManagedSection,
  hasMarkers,
  hashManagedText,
  usesCrlf,
  type ManagedArtifactEntry,
  type ManagedArtifactRegistry,
} from '../managed-artifacts';
import { readPluginVersion } from '../managed-skills';
import { linkOnPath, outsideLinkProblem } from '../workspace-links';
import {
  NOTE_ID_PREFIX,
  NOTE_MARKERS,
  NOTE_POINTER_ID_PREFIX,
  POINTER_CONTENT,
  noteFolder,
  notedProjects,
  renderNote,
  type NotedProject,
} from './notes';
import { insertAt, sectionText } from './sections';
import { AGENTS_PATH, type AgentsContext, type WorkspaceFiles } from './types';

const CLAUDE_PATH = 'CLAUDE.md';
const { startDelimiter, endDelimiter } = NOTE_MARKERS;

/**
 * - `current`, `stale`, `edited`, `missing` and `ejected`: as for the sections
 *   of the root file. A note that was never written is `stale` too.
 * - `leftover`: nobody edited it, and nothing should have it any more.
 * - `unlisted`: Nx doesn't list its project, but the folder still has files.
 * - `blocked`: Megamono never wrote one, and can't. `problem` says why.
 *
 * A `stale` note can have a `problem` too, that has to be fixed first.
 */
export type NoteState =
  | 'current'
  | 'stale'
  | 'edited'
  | 'missing'
  | 'ejected'
  | 'leftover'
  | 'unlisted'
  | 'blocked';

export interface NoteStatus {
  readonly id: string;
  /** The note itself, or the CLAUDE.md that points to it. */
  readonly kind: 'note' | 'pointer';
  readonly path: string;
  readonly state: NoteState;
  readonly problem?: string;
}

/** A file to write, or to delete when `source` is null. */
export interface NoteFile {
  readonly path: string;
  readonly source: string | null;
}

export interface NotesPlan {
  readonly statuses: readonly NoteStatus[];
  readonly files: readonly NoteFile[];
  /** Entries to add or replace, and the IDs of the ones to drop. */
  readonly entries: readonly ManagedArtifactEntry[];
  readonly dropped: ReadonlySet<string>;
  /** The path of each project's note, by project name, for the map. */
  readonly paths: ReadonlyMap<string, string>;
}

export interface NotesOptions {
  /**
   * Remove the notes of projects that shouldn't have one. Only for a graph that
   * Nx has resolved from what's on disk: any other can miss projects and tags.
   */
  readonly prune: boolean;
  /** Write a note again after someone deleted its file. */
  readonly restore?: boolean;
}

export function isNoteEntry({ id }: Pick<ManagedArtifactEntry, 'id'>): boolean {
  return id.startsWith(NOTE_ID_PREFIX) || id.startsWith(NOTE_POINTER_ID_PREFIX);
}

/**
 * Work out what every project's notes should be, and how the files and registry
 * entries have to change for it. It writes nothing. A note is only written or
 * removed while it matches its installed hash, and text around it always stays.
 */
export function planNotes(
  files: WorkspaceFiles,
  registry: ManagedArtifactRegistry,
  context: AgentsContext,
  options: NotesOptions,
): NotesPlan {
  const plan = new Planner(files, registry, context, options);
  for (const noted of notedProjects(context)) plan.note(noted);
  if (options.prune) plan.leftovers();
  return plan.result();
}

/** The registry with a plan's entries in it, or the same one without changes. */
export function withNoteEntries(
  registry: ManagedArtifactRegistry,
  { entries, dropped }: Pick<NotesPlan, 'entries' | 'dropped'>,
): ManagedArtifactRegistry {
  if (entries.length === 0 && dropped.size === 0) return registry;
  const replaced = new Set([...dropped, ...entries.map(({ id }) => id)]);
  return {
    ...registry,
    artifacts: [
      ...registry.artifacts.filter(({ id }) => !replaced.has(id)),
      ...entries,
    ],
  };
}

class Planner {
  private readonly statuses: NoteStatus[] = [];
  private readonly sources = new Map<string, string | null>();
  private readonly entries = new Map<string, ManagedArtifactEntry>();
  private readonly dropped = new Set<string>();
  private readonly paths = new Map<string, string>();
  /** Entries that belong to a project that should have a note. */
  private readonly matched = new Set<string>();
  private readonly registered: readonly ManagedArtifactEntry[];
  /** What Megamono last wrote in any note, to know a copied one. */
  private readonly installed: ReadonlySet<string>;
  private readonly wanted: ReadonlySet<string>;

  constructor(
    private readonly files: WorkspaceFiles,
    registry: ManagedArtifactRegistry,
    private readonly context: AgentsContext,
    private readonly options: NotesOptions,
  ) {
    this.registered = registry.artifacts.filter(isNoteEntry);
    this.installed = new Set(
      this.registered
        .filter(({ state }) => state !== 'ejected')
        .map(({ installedHash }) => installedHash),
    );
    this.wanted = new Set(notedProjects(context).map(({ root }) => root));
  }

  result(): NotesPlan {
    return {
      statuses: this.statuses,
      files: [...this.sources].map(([path, source]) => ({ path, source })),
      entries: [...this.entries.values()],
      dropped: this.dropped,
      paths: this.paths,
    };
  }

  /** Bring one project's note, and its pointer, up to date. */
  note(noted: NotedProject): void {
    const { project, slug, root } = noted;
    // Nx can still list a project for a moment after its folder is gone.
    if (this.files.children(root).length === 0) return;
    const id = `${NOTE_ID_PREFIX}${slug}`;
    const path = `${root}/${AGENTS_PATH}`;
    const entry = this.entryFor(NOTE_ID_PREFIX, id, path);
    const pointer = this.entryFor(
      NOTE_POINTER_ID_PREFIX,
      `${NOTE_POINTER_ID_PREFIX}${slug}`,
      `${root}/${CLAUDE_PATH}`,
    );
    const source = this.read(path);
    const add = (state: NoteState, problem?: string) =>
      this.statuses.push({
        id: entry?.id ?? id,
        kind: 'note',
        path,
        state,
        ...(problem ? { problem } : {}),
      });

    if (entry?.state === 'ejected') {
      if (source !== null) this.paths.set(project.name, path);
      add('ejected');
      if (pointer) this.pointer(noted, pointer);
      return;
    }
    const moved = entry !== undefined && entry.target !== path;
    // Only a whole graph shows that the project really moved.
    if (moved && !this.options.prune) {
      this.paths.set(project.name, path);
      return;
    }
    const problem = blockedBecause(this.files.root, root, path);
    const body = renderNote(this.context, noted);
    const hash = hashManagedText(body);
    const write = () => {
      const next = withSection(source, body);
      if (next !== source) this.write(path, next);
      this.register(entry, {
        id,
        module: 'agents',
        mode: 'managed-section',
        target: path,
        sourceVersion: readPluginVersion(),
        templateHash: hash,
        installedHash: hash,
        state: 'managed',
        ejectable: true,
        ...NOTE_MARKERS,
      });
      add('stale');
    };

    if (entry && !moved) {
      this.paths.set(project.name, path);
      if (source === null && !(this.options.restore && !problem))
        add('missing');
      else if (source !== null && !isUnedited(source, entry)) add('edited');
      else if (
        source !== null &&
        entry.installedHash === hash &&
        entry.id === id
      )
        add('current');
      else if (problem) add('stale', problem);
      else write();
      this.pointer(noted, pointer);
      return;
    }
    if (problem) {
      add('blocked', problem);
      return;
    }
    const marked =
      source !== null &&
      (source.includes(startDelimiter) || source.includes(endDelimiter));
    // When the folder was copied or moved, the note came along.
    const cameAlong =
      source !== null &&
      [hash, ...this.installed].some((installedHash) =>
        isUnedited(source, { installedHash }),
      );
    if (marked && !cameAlong) {
      if (entry) {
        // Someone edited it and then moved it. It's still their edit.
        this.paths.set(project.name, path);
        this.register(entry, { ...entry, target: path });
        add('stale');
        this.pointer(noted, pointer);
      } else
        add(
          'blocked',
          `${path} has markers of a Megamono section that isn't in .megamono/artifacts.json, so Megamono leaves the file alone. Delete everything from ${startDelimiter} to ${endDelimiter}`,
        );
      return;
    }
    if (entry) this.removeSection(entry);
    this.paths.set(project.name, path);
    write();
    this.pointer(noted, pointer);
  }

  /** CLAUDE.md, unless the project has its own. */
  private pointer(
    { slug, root }: NotedProject,
    entry: ManagedArtifactEntry | undefined,
  ): void {
    const id = `${NOTE_POINTER_ID_PREFIX}${slug}`;
    const path = `${root}/${CLAUDE_PATH}`;
    const add = (state: NoteState) =>
      this.statuses.push({ id: entry?.id ?? id, kind: 'pointer', path, state });
    if (entry?.state === 'ejected') return;
    const source = this.read(path);
    const hash = hashManagedText(POINTER_CONTENT);
    const register = () => {
      this.register(entry, {
        id,
        module: 'agents',
        mode: 'managed',
        target: path,
        sourceVersion: readPluginVersion(),
        templateHash: hash,
        installedHash: hash,
        state: 'managed',
        ejectable: true,
      });
      add('stale');
    };
    if (entry && entry.target !== path) {
      // The move took the file along, or left it behind.
      if (this.unedited(entry)) this.write(entry.target, null);
      if (source === null) this.write(path, POINTER_CONTENT);
      if (source === null || hashManagedText(source) === hash) register();
      else {
        this.dropped.add(entry.id);
        add('stale');
      }
    } else if (!entry) {
      // Someone's own file, or a link to one, already says what to read. A
      // note that Megamono can't write needs no pointer.
      if (
        source !== null ||
        blockedBecause(this.files.root, root, path) ||
        isLink(this.files.root, path) ||
        this.after(`${root}/${AGENTS_PATH}`) === null
      )
        return;
      this.write(path, POINTER_CONTENT);
      register();
    } else if (source === null) {
      if (this.options.restore) {
        this.write(path, POINTER_CONTENT);
        register();
      } else add('missing');
    } else if (hashManagedText(source) !== entry.installedHash) add('edited');
    else if (entry.id !== id) register();
  }

  /** Notes that no project should have: it's gone, or the setting changed. */
  leftovers(): void {
    const left = this.registered.filter(({ id }) => !this.matched.has(id));
    const folders = new Set(
      this.context.projects.map(({ root }) => noteFolder(root)),
    );
    // Notes come before their pointers, which look at what stays beside them.
    for (const entry of [
      ...left.filter(({ id }) => id.startsWith(NOTE_ID_PREFIX)),
      ...left.filter(({ id }) => !id.startsWith(NOTE_ID_PREFIX)),
    ]) {
      const { id, target } = entry;
      const kind = id.startsWith(NOTE_ID_PREFIX) ? 'note' : 'pointer';
      const folder = posix.dirname(target);
      const add = (state: NoteState) =>
        this.statuses.push({ id, kind, path: target, state });
      if (this.read(target) === null) {
        this.dropped.add(id);
        if (entry.state !== 'ejected') add('leftover');
      } else if (entry.state === 'ejected') continue;
      else if (
        // A machine without Cargo or Swift, for example, doesn't see its crates
        // or packages. That's no reason to delete what's written about them.
        this.context.projectNotes !== 'none' &&
        !folders.has(folder) &&
        this.files
          .children(folder)
          .some((name) => name !== AGENTS_PATH && name !== CLAUDE_PATH)
      )
        add('unlisted');
      else if (!this.unedited(entry)) add('edited');
      else if (blockedBecause(this.files.root, folder, target)) {
        // Whatever the link points to isn't this project's to change.
        this.dropped.add(id);
        add('leftover');
      } else {
        if (kind === 'note') this.removeSection(entry);
        // With text left in AGENTS.md, the pointer still helps. It's theirs now.
        else if (this.after(`${folder}/${AGENTS_PATH}`) === null)
          this.write(target, null);
        this.dropped.add(id);
        add('leftover');
      }
    }
  }

  private entryFor(
    prefix: string,
    id: string,
    path: string,
  ): ManagedArtifactEntry | undefined {
    const entries = this.registered.filter((entry) =>
      entry.id.startsWith(prefix),
    );
    const entry =
      // A renamed project keeps its folder, and a moved one keeps its name.
      entries.find(({ target }) => target === path) ??
      entries.find(
        (candidate) =>
          candidate.id === id &&
          !this.wanted.has(posix.dirname(candidate.target)),
      );
    if (entry) this.matched.add(entry.id);
    return entry;
  }

  private register(
    previous: ManagedArtifactEntry | undefined,
    entry: ManagedArtifactEntry,
  ): void {
    if (previous && previous.id !== entry.id) this.dropped.add(previous.id);
    this.entries.set(entry.id, entry);
  }

  /** Take a note out of its file, and the file away if nothing else is in it. */
  private removeSection(entry: ManagedArtifactEntry): void {
    const source = this.read(entry.target);
    if (source === null || !isUnedited(source, entry)) return;
    if (
      blockedBecause(this.files.root, posix.dirname(entry.target), entry.target)
    )
      return;
    const rest = withoutSection(source);
    this.write(
      entry.target,
      // Deleting a link would leave the note in the file it points to.
      rest.trim() === '' && !isLink(this.files.root, entry.target)
        ? null
        : rest,
    );
  }

  private unedited(entry: ManagedArtifactEntry): boolean {
    const source = this.read(entry.target);
    if (source === null) return false;
    return entry.mode === 'managed-section'
      ? isUnedited(source, entry)
      : hashManagedText(source) === entry.installedHash;
  }

  private read(path: string): string | null {
    // A folder can have the name of a file.
    if (kindOnDisk(this.files.root, path) === 'folder') return null;
    return this.files.read(path);
  }

  /** What a file will hold once the plan is written. */
  private after(path: string): string | null {
    const planned = this.sources.get(path);
    return planned === undefined ? this.read(path) : planned;
  }

  private write(path: string, source: string | null): void {
    this.sources.set(path, source);
  }
}

function isUnedited(
  source: string,
  { installedHash }: Pick<ManagedArtifactEntry, 'installedHash'>,
): boolean {
  const body = extractManagedSection(source, startDelimiter, endDelimiter);
  return body !== undefined && hashManagedText(body) === installedHash;
}

/** The text with this body in its section, added at the end if it has none. */
function withSection(source: string | null, body: string): string {
  const text = sectionText({ ...NOTE_MARKERS, body });
  if (source === null) return `${text}\n`;
  return inLf(source, (lf) => {
    if (!hasMarkers(lf, NOTE_MARKERS)) return insertAt(lf, lf.length, text);
    const start = lf.indexOf(startDelimiter);
    const end = lf.indexOf(endDelimiter, start) + endDelimiter.length;
    return `${lf.slice(0, start)}${text}${lf.slice(end)}`;
  });
}

/** Undo `insertAt`: the section goes, and so does the blank line it came with. */
function withoutSection(source: string): string {
  return inLf(source, (lf) => {
    const start = lf.indexOf(startDelimiter);
    const end = lf.indexOf(endDelimiter, start) + endDelimiter.length;
    const before = lf.slice(0, start);
    const after = lf.slice(end).replace(start === 0 ? /^\n+/ : /^\n/, '');
    return after === '' || after.startsWith('\n')
      ? `${before.replace(/\n\n$/, '\n')}${after}`
      : `${before}${after}`;
  });
}

/** Work on a CRLF file as LF, and turn it back, which loses nothing. */
function inLf(source: string, change: (lf: string) => string): string {
  if (!usesCrlf(source)) return change(source);
  return change(source.replaceAll('\r\n', '\n')).replaceAll('\n', '\r\n');
}

function kindOnDisk(root: string, path: string): 'folder' | 'other' {
  // The tree of a unit test has no folder.
  return lstatSync(join(root, path), { throwIfNoEntry: false })?.isDirectory()
    ? 'folder'
    : 'other';
}

function isLink(root: string, path: string): boolean {
  return Boolean(
    lstatSync(join(root, path), { throwIfNoEntry: false })?.isSymbolicLink(),
  );
}

/**
 * Why Megamono doesn't write a file of a project, and what to do first. A link
 * to another file in the same folder is fine: people link AGENTS.md to
 * CLAUDE.md. Any other would put one project's note in someone else's file.
 */
function blockedBecause(
  root: string,
  folder: string,
  path: string,
): string | undefined {
  if (kindOnDisk(root, path) === 'folder')
    return `${path} is a folder, so Megamono can't write a file there. Move it`;
  const outside = outsideLinkProblem(root, path);
  if (outside) return outside;
  if (linkOnPath(root, path) !== path) return undefined;
  return isInside(
    realpathSync(join(root, folder)),
    realpathSync(join(root, path)),
  )
    ? undefined
    : `${path} is a symbolic link to a file outside ${folder}, so Megamono doesn't write to it. Replace the link with a copy of what it points to`;
}
