import type { Tree } from '@nx/devkit';
import {
  extractManagedSection,
  hasMarkers,
  readArtifactRegistry,
  type ManagedArtifactRegistry,
} from './managed-artifacts';

/** The file without the lines that hold a marker. */
function withoutLines(source: string, markers: readonly string[]): string {
  const dropped = new Set(markers.map((marker) => marker.trim()));
  return source
    .split('\n')
    .filter((line) => !dropped.has(line.trim()))
    .join('\n');
}

/** Where `text` is, as whole lines, if it's there once. */
function lineIndex(source: string, text: string): number | undefined {
  const at = source.indexOf(text);
  const end = at + text.length;
  return at >= 0 &&
    source.indexOf(text, at + 1) < 0 &&
    (at === 0 || source[at - 1] === '\n') &&
    (end === source.length || source[end] === '\n')
    ? at
    : undefined;
}

/**
 * Nx can add to the root ESLint config when it generates a project, and writes
 * the file again without some of its comments. Megamono finds its sections by
 * two of those. Call this first, and the function it returns afterwards. It puts
 * back the markers that went missing around text that's still the same.
 */
export function keepSectionMarkers(tree: Tree): () => void {
  let registry: ManagedArtifactRegistry;
  try {
    registry = readArtifactRegistry(tree);
  } catch {
    // The generators and megamono:check report a registry they can't read.
    return () => undefined;
  }
  const sections = registry.artifacts.flatMap(
    ({ target, state, startDelimiter, endDelimiter }) => {
      const source = tree.read(target, 'utf8');
      if (state === 'ejected' || !source || !startDelimiter || !endDelimiter)
        return [];
      const body = extractManagedSection(source, startDelimiter, endDelimiter);
      return body?.trim()
        ? [{ target, startDelimiter, endDelimiter, body }]
        : [];
    },
  );
  return () => {
    for (const { target, body, ...markers } of sections) {
      const source = tree.read(target, 'utf8');
      if (!source || hasMarkers(source, markers)) continue;
      const { startDelimiter, endDelimiter } = markers;
      const bare = withoutLines(source, [startDelimiter, endDelimiter]);
      const text = body.replace(/^\n|\n$/g, '');
      const at = lineIndex(bare, text);
      if (at === undefined) continue;
      tree.write(
        target,
        `${bare.slice(0, at)}${startDelimiter}${body}${endDelimiter}${bare.slice(at + text.length)}`,
      );
    }
  };
}
