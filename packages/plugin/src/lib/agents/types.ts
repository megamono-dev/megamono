import type { DocsLayout } from '../docs-layout';
import type {
  ADOPTION_MODULES,
  DatabaseAdapter,
  ProjectNotesSetting,
} from '../config';
import type { ProjectNotesMetadata } from '../project-notes';

export type AdoptedModule = (typeof ADOPTION_MODULES)[number];

/**
 * The files a render reads. Both an Nx `Tree` and a workspace on disk fit, so
 * generators, executors and checks produce the same bytes.
 */
export interface WorkspaceFiles {
  read(path: string): string | null;
  /** The same as it's stored, to see whether it's UTF-8. */
  bytes(path: string): Buffer | null;
  children(path: string): readonly string[];
  /** The folder on disk, to see where symbolic links lead. */
  readonly root: string;
}

/** A resolved Nx project, reduced to what the sections show. */
export interface AgentProject {
  readonly name: string;
  readonly root: string;
  readonly projectType?: string;
  readonly tags: readonly string[];
  readonly targets: readonly string[];
  /** What targets say they do, by name. */
  readonly descriptions?: Readonly<Record<string, string>>;
  /** What the platform plugin that found it says about its folder. */
  readonly notes?: ProjectNotesMetadata;
  /** A planned PHP app that nobody has set up yet, so its folder is empty. */
  readonly awaitsSetup?: boolean;
}

export interface AgentGenerator {
  readonly name: string;
  readonly required: readonly string[];
  readonly options: Readonly<Record<string, { readonly enum?: unknown }>>;
}

export interface AgentSkill {
  readonly name: string;
  readonly description: string;
}

/** Everything a rule line or a map part may use. Built by `readAgentsContext`. */
export interface AgentsContext {
  /** How this workspace runs Nx, such as `npm exec -- nx`. */
  readonly nx: string;
  readonly modules: ReadonlySet<AdoptedModule>;
  readonly docsRoot: string;
  /** Where specs and plans go. A missing setting means nested. */
  readonly docsLayout: DocsLayout;
  readonly projects: readonly AgentProject[];
  /** Which projects get notes. A missing setting means platform. */
  readonly projectNotes: ProjectNotesSetting;
  /** The path of each project's note, by project name, for the map. */
  readonly notePaths?: ReadonlyMap<string, string>;
  readonly ports: Readonly<Record<string, number>>;
  readonly services: {
    readonly runner: string;
    readonly names: readonly string[];
    /** The runner's own file, when the workspace has one. */
    readonly runnerFile?: string;
  };
  readonly databases: Readonly<
    Record<
      string,
      { readonly adapter: DatabaseAdapter; readonly project: string }
    >
  >;
  /** Packages the root package.json declares. */
  readonly packages: ReadonlySet<string>;
  /** Generators that resolve in this workspace, by name. */
  readonly generators: ReadonlyMap<string, AgentGenerator>;
  readonly skills: readonly AgentSkill[];
  /** Accepted spec IDs by project; undefined when there is no docs index. */
  readonly specs?: ReadonlyMap<string, readonly string[]>;
}

export const AGENTS_PATH = 'AGENTS.md';
export const INSTRUCTIONS_START = '<!-- megamono instructions start -->';
export const INSTRUCTIONS_END = '<!-- megamono instructions end -->';
export const MAP_START = '<!-- megamono map start -->';
export const MAP_END = '<!-- megamono map end -->';

/** Compare by code unit, so the order never depends on the machine's locale. */
export function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

/**
 * Wrap a section's Markdown. Prettier leaves the body alone, whatever the
 * repository's configuration: a formatting run can't look like a hand edit, and
 * tables stay compact, which keeps the sections inside their size budgets.
 */
export function sectionBody(markdown: string): string {
  return `\n<!-- prettier-ignore-start -->\n\n${markdown}\n\n<!-- prettier-ignore-end -->\n`;
}

/** The size of a whole section, delimiters included. */
export function sectionBytes(
  body: string,
  startDelimiter: string,
  endDelimiter: string,
): number {
  return Buffer.byteLength(`${startDelimiter}${body}${endDelimiter}`, 'utf8');
}

/**
 * The command that brings both sections up to date. A workspace from before the
 * `agents` target runs workspace-init, which also adds the target.
 */
export function agentsCommand(nx: string, hasTarget: boolean): string {
  return hasTarget
    ? `${nx} run megamono:agents`
    : `${nx} g @megamono/plugin:workspace-init --only=agents --yes`;
}
