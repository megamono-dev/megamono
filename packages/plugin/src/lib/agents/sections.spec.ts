import {
  hashArtifactBytes,
  type ManagedArtifactEntry,
} from '../managed-artifacts';
import {
  AGENTS_SECTIONS,
  applyAgentsSections,
  type AgentsSection,
} from './sections';

const AFFECTED_CI =
  '## Affected CI\n\nCI checks out full history and runs `nrwl/nx-set-shas@v5` before `nx affected`. Preserve that base/head convention when changing workflows so pull requests, merge queues, and default-branch runs compute the correct project set.\n';
const [rulesSection, mapSection]: AgentsSection[] = AGENTS_SECTIONS.map(
  ({ id, startDelimiter, endDelimiter }) => ({
    id,
    startDelimiter,
    endDelimiter,
    body: `\nnew ${id}\n`,
  }),
);
const sections = [rulesSection, mapSection];
const text = ({ startDelimiter, body, endDelimiter }: AgentsSection) =>
  `${startDelimiter}${body}${endDelimiter}`;
const both = `${text(rulesSection)}\n\n${text(mapSection)}`;

function entry(
  section: AgentsSection,
  body: string,
  state: ManagedArtifactEntry['state'] = 'managed',
): ManagedArtifactEntry {
  return {
    id: section.id,
    module: 'agents',
    mode: 'managed-section',
    target: 'AGENTS.md',
    sourceVersion: '0.1.0',
    templateHash: hashArtifactBytes(body),
    installedHash: hashArtifactBytes(body),
    state,
    ejectable: true,
    startDelimiter: section.startDelimiter,
    endDelimiter: section.endDelimiter,
  };
}
const installed = sections.map((section) => entry(section, section.body));

describe('writing the AGENTS.md sections', () => {
  it('starts a new file with guidance for the team to replace', () => {
    const { source, written } = applyAgentsSections(null, sections, []);
    expect(source).toMatch(/^# Repository instructions\n\nReplace this/);
    expect(source.endsWith(`\n\n${both}\n`)).toBe(true);
    expect([...written]).toEqual(['agents.instructions', 'agents.map']);
  });

  it.each([
    ['a final newline', '# Ours\n', '# Ours\n\n'],
    ['no final newline', '# Ours', '# Ours\n\n'],
    ['a blank last line', '# Ours\n\n', '# Ours\n\n'],
    ['nothing in it', '', ''],
  ])('adds both sections to a file with %s', (_, original, before) => {
    expect(applyAgentsSections(original, sections, []).source).toBe(
      `${before}${both}\n`,
    );
  });

  it('changes nothing the second time', () => {
    const { source } = applyAgentsSections('# Ours\n', sections, []);
    const again = applyAgentsSections(source, sections, installed);
    expect(again.source).toBe(source);
    expect(again.warnings).toEqual([]);
  });

  it('upgrades the Affected CI-only section and keeps the text around it', () => {
    const old = `\n${AFFECTED_CI}`;
    const before = '# Ours\n\n*  odd   spacing\n\n';
    const after = '\nMore of ours\n';
    const { source, written } = applyAgentsSections(
      `${before}${rulesSection.startDelimiter}${old}${rulesSection.endDelimiter}\n${after}`,
      sections,
      [entry(rulesSection, old)],
    );
    expect(source).toBe(`${before}${both}\n${after}`);
    expect(written.size).toBe(2);
  });

  it('keeps an edited section, reports it, and still adds the map after it', () => {
    const edited = '\nour own rules\n';
    const kept = `${rulesSection.startDelimiter}${edited}${rulesSection.endDelimiter}`;
    const { source, written, warnings } = applyAgentsSections(
      `${kept}\n\nOurs\n`,
      sections,
      [entry(rulesSection, `\n${AFFECTED_CI}`)],
    );
    expect(source).toBe(`${kept}\n\n${text(mapSection)}\n\nOurs\n`);
    expect([...written]).toEqual(['agents.map']);
    expect(warnings).toEqual([
      expect.stringContaining('workspace-eject --artifact=agents.instructions'),
    ]);
  });

  it.each(sections)('never touches $id once it is ejected', (section) => {
    const others = sections.filter(({ id }) => id !== section.id);
    const { source, written, warnings } = applyAgentsSections(
      `Ejected text\n\n${others.map(text).join('')}\n`,
      sections,
      sections.map(({ id }, index) =>
        id === section.id
          ? { ...installed[index], state: 'ejected' as const }
          : installed[index],
      ),
    );
    expect(source).toBe(`Ejected text\n\n${others.map(text).join('')}\n`);
    expect([...written]).toEqual(others.map(({ id }) => id));
    expect(warnings).toEqual([]);
  });

  it('updates a CRLF checkout, and keeps its line endings', () => {
    const old = `\n${AFFECTED_CI}`;
    const lines = (value: string) => value.replaceAll('\n', '\r\n');
    const checkout = lines(
      `# Ours\n\n${rulesSection.startDelimiter}${old}${rulesSection.endDelimiter}\n\nMore\n`,
    );
    const first = applyAgentsSections(checkout, sections, [
      entry(rulesSection, old),
    ]);
    expect(first.warnings).toEqual([]);
    expect(first.source).toBe(lines(`# Ours\n\n${both}\n\nMore\n`));

    const again = applyAgentsSections(first.source, sections, installed);
    expect(again.source).toBe(first.source);
    expect(again.warnings).toEqual([]);

    const edited = first.source.replace('new agents.map', 'our map');
    const kept = applyAgentsSections(edited, sections, installed);
    expect(kept.source).toBe(edited);
    expect(kept.warnings).toHaveLength(1);
  });

  it('leaves the line endings around a section alone when a file mixes them', () => {
    const mixed = `Ours\r\n\n${both}\nMore\r\n`;
    const { source, warnings } = applyAgentsSections(
      mixed,
      sections,
      installed,
    );
    expect(source).toBe(mixed);
    expect(warnings).toEqual([]);
  });

  it('leaves unregistered or removed delimiters alone', () => {
    const { source, warnings } = applyAgentsSections(both, sections, []);
    expect(source).toBe(both);
    expect(warnings).toHaveLength(2);

    const removed = applyAgentsSections('# Ours\n', sections, installed);
    expect(removed.source).toBe('# Ours\n');
    expect(removed.warnings).toHaveLength(2);
  });

  it('replaces the old marker and its text, and keeps what follows', () => {
    const { source } = applyAgentsSections(
      `# Ours\n\n<!-- megamono affected CI -->\n\n${AFFECTED_CI}\n## Ours too\n`,
      sections,
      [],
    );
    expect(source).toBe(`# Ours\n\n${both}\n\n## Ours too\n`);
    expect(
      applyAgentsSections(
        `# Ours\n\n<!-- megamono affected CI -->\n\n${AFFECTED_CI}`,
        sections,
        [],
      ).source,
    ).toBe(`# Ours\n\n${both}\n`);
  });

  it('keeps edited text after the old marker as repository guidance', () => {
    const { source, warnings } = applyAgentsSections(
      '# Ours\n\n<!-- megamono affected CI -->\n\n## Affected CI\n\nOur own words.\n',
      sections,
      [],
    );
    expect(source).toBe(
      `# Ours\n\n## Affected CI\n\nOur own words.\n\n${both}\n`,
    );
    expect(warnings).toEqual([expect.stringContaining('was edited')]);
  });

  it('gives back repository text an earlier marker migration took in', () => {
    const swallowed = `\n\n${AFFECTED_CI}\n## Ours too\n\nKeep me.\n`;
    const { source } = applyAgentsSections(
      `${rulesSection.startDelimiter}${swallowed}${rulesSection.endDelimiter}\n`,
      sections,
      [entry(rulesSection, swallowed)],
    );
    expect(source).toBe(`${both}\n\n## Ours too\n\nKeep me.\n`);
  });
});
