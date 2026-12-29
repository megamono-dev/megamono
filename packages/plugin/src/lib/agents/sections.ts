import {
  extractManagedSection,
  hashManagedText,
  usesCrlf,
  type ManagedArtifactEntry,
} from '../managed-artifacts';
import { renderMap } from './map';
import { renderRules } from './rules';
import {
  AGENTS_PATH,
  INSTRUCTIONS_END,
  INSTRUCTIONS_START,
  MAP_END,
  MAP_START,
  type AgentsContext,
} from './types';

export type AgentsSectionId = 'agents.instructions' | 'agents.map';

interface AgentsSectionDefinition {
  readonly id: AgentsSectionId;
  readonly startDelimiter: string;
  readonly endDelimiter: string;
  readonly render: (context: AgentsContext) => string;
}

export interface AgentsSection extends Omit<AgentsSectionDefinition, 'render'> {
  readonly body: string;
}

/** Megamono's sections of AGENTS.md. The map always follows the rules. */
export const AGENTS_SECTIONS: readonly AgentsSectionDefinition[] = [
  {
    id: 'agents.instructions',
    startDelimiter: INSTRUCTIONS_START,
    endDelimiter: INSTRUCTIONS_END,
    render: renderRules,
  },
  {
    id: 'agents.map',
    startDelimiter: MAP_START,
    endDelimiter: MAP_END,
    render: renderMap,
  },
];

export interface AgentsSectionsResult {
  readonly source: string;
  /** Sections that now hold their rendered body. */
  readonly written: ReadonlySet<AgentsSectionId>;
  /** Left alone because someone edited them. `editedSectionMessage` has the words. */
  readonly edited: readonly AgentsSectionId[];
  readonly warnings: readonly string[];
}

/**
 * The first prereleases wrote this marker with no end delimiter, followed by the
 * Affected CI text.
 */
const LEGACY_MARKER = '<!-- megamono affected CI -->';
const LEGACY_BODY =
  /^\s*## Affected CI\s+CI checks out full history and runs `nrwl\/nx-set-shas@v\d+` before `nx affected`\.\s+Preserve that base\/head convention when changing workflows so pull requests, merge queues, and default-branch runs compute the correct project set\.[ \t]*(?:\r?\n)*/;

/**
 * Earlier versions closed a marker at the end of the file, so a section could
 * take in repository text that followed it. Give that text back.
 */
function textAfterLegacyBody(installed: string): string {
  const legacy = LEGACY_BODY.exec(installed)?.[0];
  return legacy === undefined ? '' : installed.slice(legacy.length).trim();
}

/** A new AGENTS.md starts with guidance the team writes itself. */
const SEEDED_GUIDANCE = `# Repository instructions

Replace this paragraph with what someone new to this repository needs to know: what it's for, who to ask and what often goes wrong. Megamono only changes its own sections below.
`;

export function renderAgentsSections(
  context: AgentsContext,
): readonly AgentsSection[] {
  return AGENTS_SECTIONS.map(({ render, ...section }) => ({
    ...section,
    body: render(context),
  }));
}

export function sectionText({
  startDelimiter,
  body,
  endDelimiter,
}: Pick<AgentsSection, 'startDelimiter' | 'body' | 'endDelimiter'>): string {
  return `${startDelimiter}${body}${endDelimiter}`;
}

/** Join blocks with one blank line, without touching the text inside them. */
export function insertAt(source: string, index: number, text: string): string {
  const before = source.slice(0, index);
  const after = source.slice(index);
  const gapBefore =
    before === '' || before.endsWith('\n\n')
      ? ''
      : before.endsWith('\n')
        ? '\n'
        : '\n\n';
  const gapAfter =
    after === ''
      ? '\n'
      : after === '\n' || after.startsWith('\n\n')
        ? ''
        : after.startsWith('\n')
          ? '\n'
          : '\n\n';
  return `${before}${gapBefore}${text}${gapAfter}${after}`;
}

/**
 * Write rendered sections into the text of AGENTS.md. This follows the
 * `managed-section` contract: a section is rewritten only while it matches its
 * installed hash, an edited one is left alone and reported, and an ejected one
 * is skipped. Everything outside the delimiters stays as it is. Pass null when
 * there is no AGENTS.md: the result is then a new file.
 */
export function applyAgentsSections(
  original: string | null,
  sections: readonly AgentsSection[],
  entries: readonly ManagedArtifactEntry[],
): AgentsSectionsResult {
  // A CRLF checkout is handled as LF and turned back, which loses nothing. A
  // file that mixes the two keeps each of its own lines as they are.
  if (original === null || !usesCrlf(original))
    return writeSections(original, sections, entries);
  const result = writeSections(
    original.replaceAll('\r\n', '\n'),
    sections,
    entries,
  );
  return { ...result, source: result.source.replaceAll('\n', '\r\n') };
}

function writeSections(
  original: string | null,
  sections: readonly AgentsSection[],
  entries: readonly ManagedArtifactEntry[],
): AgentsSectionsResult {
  let source = original ?? SEEDED_GUIDANCE;
  const written = new Set<AgentsSectionId>();
  const warnings: string[] = [];
  const edited: AgentsSectionId[] = [];
  for (const section of sections) {
    const { id, startDelimiter, endDelimiter } = section;
    const entry = entries.find((candidate) => candidate.id === id);
    if (entry?.state === 'ejected') continue;
    const installed = extractManagedSection(
      source,
      startDelimiter,
      endDelimiter,
    );
    if (entry && original !== null) {
      if (
        installed === undefined ||
        hashManagedText(installed) !== entry.installedHash
      ) {
        edited.push(id);
        continue;
      }
      const start = source.indexOf(startDelimiter);
      const end =
        start + startDelimiter.length + installed.length + endDelimiter.length;
      source = `${source.slice(0, start)}${sectionText(section)}${source.slice(end)}`;
      const swallowed = textAfterLegacyBody(installed);
      if (swallowed)
        source = insertAt(
          source,
          start + sectionText(section).length,
          swallowed,
        );
    } else if (
      source.includes(startDelimiter) ||
      source.includes(endDelimiter)
    ) {
      warnings.push(
        `${AGENTS_PATH} contains Megamono delimiters for ${id} that aren't in the artifact registry; left them unchanged.`,
      );
      continue;
    } else if (id === 'agents.instructions' && source.includes(LEGACY_MARKER)) {
      const start = source.indexOf(LEGACY_MARKER);
      const rest = source.slice(start + LEGACY_MARKER.length);
      const legacy = LEGACY_BODY.exec(rest)?.[0];
      const before = source.slice(0, start);
      if (legacy === undefined) {
        // Without an end delimiter, nobody can tell whose this text is.
        warnings.push(
          `The text after the old Megamono marker in ${AGENTS_PATH} was edited, so it stays as repository guidance. Delete any part the new Megamono section now covers.`,
        );
        source = `${before}${rest.replace(/^(?:[ \t]*\r?\n)+/, '')}`;
        source = insertAt(source, source.length, sectionText(section));
      } else {
        const after = rest.slice(legacy.length);
        source = insertAt(`${before}${after}`, start, sectionText(section));
      }
    } else {
      const previous =
        id === 'agents.map' &&
        extractManagedSection(source, INSTRUCTIONS_START, INSTRUCTIONS_END) !==
          undefined
          ? source.indexOf(INSTRUCTIONS_END) + INSTRUCTIONS_END.length
          : source.length;
      source = insertAt(source, previous, sectionText(section));
    }
    written.add(id);
  }
  return { source, written, edited, warnings };
}
