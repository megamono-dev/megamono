/*
 * How a platform plugin tells @megamono/plugin what to write in the AGENTS.md of
 * its projects. It's plain data in the metadata of a project in Nx's graph, so
 * neither package loads the other, and each works without the other. Each
 * platform package ships this file. Edit it only in
 * packages/plugin/src/lib/project-notes.ts, then run
 * `node tools/sync-shared-files.mjs`.
 */
export const PROJECT_NOTES_METADATA_KEY = 'megamono:notes';

/** Paths start at the project's own folder, and end in `/` for a folder. */
export interface ProjectNotesFile {
  readonly path: string;
  /** Plain text, without a period at the end. */
  readonly why: string;
}

/**
 * Build a new one for each project. When two plugins find the same project, Nx
 * adds the second one's lists to the first one's, in place.
 */
export interface ProjectNotesMetadata {
  /** Another number means a shape that the reader doesn't know, so it's ignored. */
  readonly schemaVersion: 1;
  /**
   * What the project is, such as `Xcode app`, and the file that says so. It's a
   * list because several plugins can find one project.
   */
  readonly found: readonly { readonly what: string; readonly from: string }[];
  /** Commands that its targets run, so nobody has to. */
  readonly tools: readonly string[];
  /** Files that a tool writes, so an edit gets lost or breaks something. */
  readonly generated: readonly ProjectNotesFile[];
  /** Files that change the project graph, and what in them does. */
  readonly graph: readonly ProjectNotesFile[];
}
