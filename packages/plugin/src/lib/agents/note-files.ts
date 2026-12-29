import { lstatSync, realpathSync } from 'node:fs';
import { join, posix } from 'node:path';
import { isInside } from '../file-record';
import { encodingProblem, isReadable } from '../readable-text';
import {
  ARTIFACT_REGISTRY_PATH,
  extractManagedSection,
  hasMarkers,
  hashManagedText,
  isSafeArtifactPath,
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
  holdsNoteText,
  namesInNotes,
  noteFolder,
  noteSlugChoices,
  notedProjects,
  renderNote,
  unseenSource,
  type NotedProject,
} from './notes';
import { insertAt, sectionText } from './sections';
import {
  AGENTS_PATH,
  compareText,
  type AgentsContext,
  type WorkspaceFiles,
} from './types';

const CLAUDE_PATH = 'CLAUDE.md';
const { startDelimiter, endDelimiter } = NOTE_MARKERS;

/**
 * - `current`, `stale`, `edited`, `missing` and `ejected`: as for the sections
 *   of the root file. A note that was never written is `stale` too.
 * - `leftover`: nobody edited it, and nothing should have it any more.
 * - `unlisted`: Nx doesn't list its project, or the plugin behind it says nothing
 *   on this machine, but the files are still there.
 * - `blocked`: Megamono can't write it, or can't tell whose the file is. `problem`
 *   says why.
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

/** What the AGENTS.md of a project holds, whatever the registry says. */
type Holds =
  /** There's no file. */
  | 'nothing'
  /** A section exactly as Megamono wrote it, for this project or another. */
  | 'section'
  /** Megamono's markers, around or beside something else. */
  | 'edited section'
  /** The text of a note without its markers, as after ejecting. */
  | 'note text'
  /** Only the repository's own text. */
  | 'own text';

/** One project folder, and the entries that belong to its files. */
interface Place {
  readonly root: string;
  /** The names of the projects here. */
  readonly names: readonly string[];
  readonly path: string;
  readonly source: string | null;
  readonly holds: Holds;
  note?: ManagedArtifactEntry;
  pointer?: ManagedArtifactEntry;
}

class Planner {
  private readonly statuses: NoteStatus[] = [];
  private readonly sources = new Map<string, string | null>();
  private readonly entries = new Map<string, ManagedArtifactEntry>();
  private readonly dropped = new Set<string>();
  private readonly paths = new Map<string, string>();
  private readonly registered: readonly ManagedArtifactEntry[];
  /** What Megamono last wrote in any note, to know it in another folder. */
  private readonly installed: ReadonlySet<string>;
  private readonly places: ReadonlyMap<string, Place>;
  /** Places whose note is already planned. */
  private readonly planned = new Set<string>();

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
    this.places = this.findPlaces();
    this.matchNotes();
    this.matchPointers();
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

  private findPlaces(): ReadonlyMap<string, Place> {
    const names = new Map<string, string[]>();
    for (const { name, root } of this.context.projects) {
      const folder = noteFolder(root);
      if (folder === '.' || !isSafeArtifactPath(`${folder}/${AGENTS_PATH}`))
        continue;
      names.set(folder, [...(names.get(folder) ?? []), name]);
    }
    return new Map(
      [...names]
        // Nx can still list a project for a moment after its folder is gone.
        .filter(([root]) => this.files.children(root).length > 0)
        .sort(([left], [right]) => compareText(left, right))
        .map(([root, inFolder]) => {
          const path = `${root}/${AGENTS_PATH}`;
          const source = this.read(path);
          const holds = this.whatItHolds(source);
          return [root, { root, names: inFolder, path, source, holds }];
        }),
    );
  }

  private whatItHolds(source: string | null): Holds {
    if (source === null) return 'nothing';
    const body = extractManagedSection(source, startDelimiter, endDelimiter);
    if (body !== undefined && this.installed.has(hashManagedText(body)))
      return 'section';
    if (hasAnyMarker(source)) return 'edited section';
    return holdsNoteText(source) ? 'note text' : 'own text';
  }

  /**
   * Find the entry of each project's note. People rename and move projects, and
   * give old names to new ones, so neither the path nor the ID is enough. What a
   * file holds decides whether Megamono may write to it. The entry only follows.
   */
  private matchNotes(): void {
    const free = new Set(
      this.registered.filter(({ id }) => id.startsWith(NOTE_ID_PREFIX)),
    );
    const take = (place: Place, entry: ManagedArtifactEntry | undefined) => {
      if (!entry) return;
      place.note = entry;
      free.delete(entry);
    };
    const places = [...this.places.values()];
    const at = ({ path }: Place) =>
      [...free].find(({ target }) => target === path);
    for (const place of places) {
      const entry = at(place);
      // An ejected note has no markers, so this is another project's file.
      const replaced = entry?.state === 'ejected' && hasSection(place.holds);
      if (place.holds !== 'nothing' && !replaced) take(place, entry);
    }
    for (const place of places)
      if (!place.note && place.holds !== 'nothing')
        take(
          place,
          this.followed(
            place,
            [...free].filter((entry) => this.isAway(entry)),
          ),
        );
    for (const place of places) if (!place.note) take(place, at(place));
    for (const place of places)
      if (!place.note && place.holds === 'nothing')
        take(
          place,
          [...free].find(
            (entry) =>
              this.isNamedLike(entry, place.names) &&
              !this.places.has(posix.dirname(entry.target)) &&
              (this.read(entry.target) === null || this.unedited(entry)),
          ),
        );
  }

  /** Whether the file that an entry is about isn't where the entry says. */
  private isAway({ state, target }: ManagedArtifactEntry): boolean {
    const source = this.read(target);
    return (
      source === null ||
      (state === 'ejected' && hasSection(this.whatItHolds(source)))
    );
  }

  /** The entry whose file moved here, out of the ones whose file is away. */
  private followed(
    { names, source, holds }: Place,
    away: readonly ManagedArtifactEntry[],
  ): ManagedArtifactEntry | undefined {
    const managed = away.filter(({ state }) => state !== 'ejected');
    const ejected = away.filter(({ state }) => state === 'ejected');
    const named = (entries: readonly ManagedArtifactEntry[]) =>
      entries.find((entry) => this.isNamedLike(entry, namesInNotes(source))) ??
      entries.find((entry) => this.isNamedLike(entry, names));
    switch (holds) {
      case 'section': {
        const same = managed.filter((entry) => isUnedited(source ?? '', entry));
        return named(same) ?? same[0];
      }
      case 'edited section':
        return named(managed) ?? managed[0];
      case 'note text':
        return named([...ejected, ...managed]) ?? ejected[0] ?? managed[0];
      default:
        return ejected.find((entry) => this.isNamedLike(entry, names));
    }
  }

  /** The CLAUDE.md of a note goes where the note goes. */
  private matchPointers(): void {
    const free = new Set(
      this.registered.filter(({ id }) => id.startsWith(NOTE_POINTER_ID_PREFIX)),
    );
    const find = (
      place: Place,
      matches: (entry: ManagedArtifactEntry) => boolean,
    ) => {
      const entry = place.pointer ? undefined : [...free].find(matches);
      if (!entry) return;
      place.pointer = entry;
      free.delete(entry);
    };
    const places = [...this.places.values()];
    const isHere = ({ root }: Place, { target }: ManagedArtifactEntry) =>
      target === `${root}/${CLAUDE_PATH}`;
    for (const place of places)
      find(
        place,
        (entry) => isHere(place, entry) && this.read(entry.target) !== null,
      );
    for (const place of places)
      find(
        place,
        ({ target }) =>
          place.note !== undefined &&
          posix.dirname(target) === posix.dirname(place.note.target),
      );
    for (const place of places) find(place, (entry) => isHere(place, entry));
  }

  /** Whether an entry's ID is one that a project with such a name can have. */
  private isNamedLike(
    { id }: ManagedArtifactEntry,
    names: readonly string[],
  ): boolean {
    return names.some((name) =>
      noteSlugChoices(name, '').some(
        (slug) => id === `${NOTE_ID_PREFIX}${slug}`,
      ),
    );
  }

  /** The entry's own ID while it fits the project, or else one nobody has. */
  private idFor(
    prefix: string,
    { project, slug, root }: NotedProject,
    entry: ManagedArtifactEntry | undefined,
  ): string {
    const choices = [
      ...new Set([slug, ...noteSlugChoices(project.name, root)]),
    ].map((choice) => `${prefix}${choice}`);
    if (entry && choices.includes(entry.id)) return entry.id;
    return (
      choices.find(
        (id) =>
          !this.entries.has(id) &&
          (this.dropped.has(id) ||
            !this.registered.some((registered) => registered.id === id)),
      ) ?? choices[choices.length - 1]
    );
  }

  /** Bring one project's note, and its pointer, up to date. */
  note(noted: NotedProject): void {
    const { project, root } = noted;
    const place = this.places.get(root);
    if (!place || this.planned.has(root)) return;
    this.planned.add(root);
    const { path, source, holds, note: entry, pointer } = place;
    const moved = entry !== undefined && entry.target !== path;
    const id = this.idFor(NOTE_ID_PREFIX, noted, entry);
    const link = () => this.paths.set(project.name, path);
    const add = (state: NoteState, problem?: string, at = entry?.id ?? id) =>
      this.statuses.push({
        id: at,
        kind: 'note',
        path,
        state,
        ...(problem ? { problem } : {}),
      });

    if (entry?.state === 'ejected' || (!entry && holds === 'note text')) {
      if (source !== null) {
        link();
        // Without an entry, the next edit could make it look like a new file.
        if (!entry) this.register(undefined, ejectedEntry(id, path));
        else if (moved && this.options.prune) this.follow(entry, path);
      }
      add('ejected');
      if (pointer) this.pointer(noted, pointer);
      return;
    }
    // Only a whole graph shows that the project really moved.
    if (moved && !this.options.prune) {
      if (source !== null) link();
      return;
    }
    if (entry && source !== null && holds !== 'section') {
      link();
      if (moved) this.follow(entry, path);
      add(moved ? 'stale' : 'edited');
      this.pointer(noted, pointer);
      return;
    }
    if (entry && !moved && source === null && !this.options.restore) {
      link();
      add('missing');
      this.pointer(noted, pointer);
      return;
    }
    const body = renderNote(this.context, noted);
    const hash = hashManagedText(body);
    const written =
      source === null ? undefined : hashManagedText(noteBody(source));
    const problem = this.whyBlocked(root, path);
    const blocked =
      problem ?? (written === hash ? undefined : this.whyUnclear(place));
    if (!entry && blocked) {
      add('blocked', blocked);
      return;
    }
    const unseen =
      entry && source !== null
        ? unseenSource(this.files, noteBody(source), project)
        : undefined;
    if (entry && unseen) {
      link();
      if (moved) {
        this.follow(entry, path);
        add('stale');
      } else add('unlisted', unseen);
      this.pointer(noted, pointer);
      return;
    }
    link();
    if (
      entry &&
      !moved &&
      entry.id === id &&
      entry.installedHash === hash &&
      written === hash
    )
      add('current');
    else if (problem) add('stale', problem);
    else {
      if (moved && entry) this.removeSection(entry);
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
      add('stale', undefined, id);
    }
    this.pointer(noted, pointer);
  }

  /** Why nobody can tell whose a file without an entry is. */
  private whyUnclear({ path, holds }: Place): string | undefined {
    if (holds === 'edited section')
      return `${path} has markers of a Megamono section that isn't in ${ARTIFACT_REGISTRY_PATH}, so Megamono leaves the file alone. To keep all of its text as your own, delete only the lines ${startDelimiter} and ${endDelimiter}`;
    if (holds !== 'own text') return undefined;
    const matched = new Set([...this.places.values()].map(({ note }) => note));
    const away = this.registered.find(
      (entry) =>
        entry.id.startsWith(NOTE_ID_PREFIX) &&
        entry.state === 'ejected' &&
        !matched.has(entry) &&
        this.isAway(entry),
    );
    return away
      ? `${path} may be the ejected file that was at ${away.target}, so Megamono leaves it alone. If it is, change the target of ${away.id} to ${path} in ${ARTIFACT_REGISTRY_PATH}. If it isn't, delete that entry`
      : undefined;
  }

  /** CLAUDE.md, unless the project has its own. */
  private pointer(
    noted: NotedProject,
    entry: ManagedArtifactEntry | undefined,
  ): void {
    const { root } = noted;
    const id = this.idFor(NOTE_POINTER_ID_PREFIX, noted, entry);
    const path = `${root}/${CLAUDE_PATH}`;
    const add = (state: NoteState) =>
      this.statuses.push({ id: entry?.id ?? id, kind: 'pointer', path, state });
    const source = this.read(path);
    if (entry?.state === 'ejected') {
      if (entry.target !== path && source !== null && this.options.prune)
        this.follow(entry, path);
      return;
    }
    if (entry && entry.target !== path && !this.options.prune) return;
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
        this.whyBlocked(root, path) ||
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
    const places = [...this.places.values()];
    const left = this.registered
      .map((entry) => ({
        entry,
        place: places.find(
          ({ note, pointer }) => note === entry || pointer === entry,
        ),
      }))
      .filter(({ place }) => !place || !this.planned.has(place.root));
    // Notes come before their pointers, which look at what stays beside them.
    for (const { entry, place } of left)
      if (entry.id.startsWith(NOTE_ID_PREFIX)) this.leftover(entry, place);
    for (const { entry, place } of left)
      if (!entry.id.startsWith(NOTE_ID_PREFIX)) this.leftover(entry, place);
  }

  private leftover(entry: ManagedArtifactEntry, place?: Place): void {
    const { id } = entry;
    const kind = id.startsWith(NOTE_ID_PREFIX) ? 'note' : 'pointer';
    const folder = place?.root ?? posix.dirname(entry.target);
    const path = `${folder}/${posix.basename(entry.target)}`;
    const moved = path !== entry.target;
    const here = { ...entry, target: path };
    const add = (state: NoteState, problem?: string) =>
      this.statuses.push({
        id,
        kind,
        path,
        state,
        ...(problem ? { problem } : {}),
      });
    if (entry.state === 'ejected') {
      // It's theirs. The entry stays, also without its file, to know the file
      // when it turns up somewhere else.
      if (moved && this.read(path) !== null) this.follow(entry, path);
      return;
    }
    const source = this.read(path);
    if (source === null) {
      this.dropped.add(id);
      add('leftover');
      return;
    }
    const wanted = this.context.projectNotes !== 'none';
    if (
      // A machine without Cargo or Swift, for example, doesn't see its crates or
      // packages. That's no reason to delete what's written about them.
      wanted &&
      !place &&
      this.files
        .children(folder)
        .some((name) => name !== AGENTS_PATH && name !== CLAUDE_PATH)
    ) {
      add('unlisted');
      return;
    }
    if (!this.unedited(here)) {
      if (moved) this.follow(entry, path);
      add(moved ? 'stale' : 'edited');
      return;
    }
    const project = this.context.projects.find(
      ({ root }) => noteFolder(root) === folder,
    );
    const note = place?.source ?? null;
    const unseen =
      wanted && project && note !== null && place?.holds === 'section'
        ? unseenSource(this.files, noteBody(note), project)
        : undefined;
    if (unseen) {
      if (moved) {
        this.follow(entry, path);
        add('stale');
      } else if (kind === 'note') add('unlisted', unseen);
      if (project && kind === 'note') this.paths.set(project.name, path);
      return;
    }
    const problem = this.whyBlocked(folder, path);
    if (problem && !isReadable(this.files, path)) {
      add('blocked', problem);
      return;
    }
    // Whatever a link points to isn't this project's to change.
    if (!problem) {
      if (kind === 'note') this.removeSection(here);
      // With text left in AGENTS.md, the pointer still helps. It's theirs now.
      else if (this.after(`${folder}/${AGENTS_PATH}`) === null)
        this.write(path, null);
    }
    this.dropped.add(id);
    add('leftover');
  }

  /** Keep an entry as it is, and only say where its file went. */
  private follow(entry: ManagedArtifactEntry, target: string): void {
    this.entries.set(entry.id, { ...entry, target });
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
    const { target } = entry;
    const source = this.read(target);
    if (source === null || !this.unedited(entry)) return;
    if (this.whyBlocked(posix.dirname(target), target)) return;
    const rest = withoutSection(source);
    this.write(
      target,
      // Deleting a link would leave the note in the file it points to.
      rest.trim() === '' && !isLink(this.files.root, target) ? null : rest,
    );
  }

  private unedited(entry: ManagedArtifactEntry): boolean {
    const source = this.read(entry.target);
    if (source === null) return false;
    return entry.mode === 'managed-section'
      ? this.whatItHolds(source) === 'section'
      : hashManagedText(source) === entry.installedHash;
  }

  private whyBlocked(folder: string, path: string): string | undefined {
    return (
      blockedBecause(this.files.root, folder, path) ??
      (isReadable(this.files, path) ? undefined : encodingProblem(path))
    );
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

function hasSection(holds: Holds): boolean {
  return holds === 'section' || holds === 'edited section';
}

function hasAnyMarker(source: string): boolean {
  return source.includes(startDelimiter) || source.includes(endDelimiter);
}

function noteBody(source: string): string {
  return extractManagedSection(source, startDelimiter, endDelimiter) ?? '';
}

function ejectedEntry(id: string, target: string): ManagedArtifactEntry {
  const hash = hashManagedText('');
  return {
    id,
    module: 'agents',
    mode: 'managed-section',
    target,
    sourceVersion: readPluginVersion(),
    templateHash: hash,
    installedHash: hash,
    state: 'ejected',
    ejectable: true,
    ...NOTE_MARKERS,
  };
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
