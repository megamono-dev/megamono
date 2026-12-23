import { isUtf8 } from 'node:buffer';
import { lstatSync } from 'node:fs';
import { join, posix } from 'node:path';
import { rewriteDocumentLinks } from '../docs-links';
import { documentPath, indexPaths, isSettled } from './documents';
import { markdownInGit } from './git';
import { isOffLimits } from './guard';
import type { TidyContext } from './types';

export interface LinkEdit {
  readonly path: string;
  /** Undefined when the file isn't UTF-8, so nobody can edit it as text. */
  readonly content?: string;
}

/** An accent can be stored as one character or two, and still be one name. */
const isSame = (left: string, right: string) =>
  left.normalize('NFC') === right.normalize('NFC');

/** Where links go when one file moves. Some sites leave out the extension. */
function relocation(from: string, to: string): (path: string) => string {
  return (path) =>
    isSame(path, from)
      ? to
      : isSame(`${path}.md`, from)
        ? to.replace(/\.md$/, '')
        : path;
}

/**
 * Whether it's worth parsing a file for links to a name. A link can hold the
 * name with percent codes, escapes or decomposed accents. Any other character
 * code is for the parser to read.
 */
function mayName(source: string, name: string): boolean {
  if (/&(?!amp;)(?:#|[a-z])[a-z\d]*;?/i.test(source)) return true;
  const plain = source
    .replace(/(?:%[0-9a-f]{2})+/gi, (codes) => {
      try {
        return decodeURIComponent(codes);
      } catch {
        return codes;
      }
    })
    .replace(/\\([!-/:-@[-`{-~])/g, '$1')
    .replaceAll('&amp;', '&');
  return plain.normalize('NFC').includes(name.normalize('NFC'));
}

/** macOS can list one file under two spellings of an accent. */
function fileKey(root: string, path: string): string {
  const file = lstatSync(join(root, path), { throwIfNoEntry: false });
  return file ? `${file.dev}:${file.ino}` : path;
}

const ENCODINGS = ['utf-8', 'latin1', 'utf-16le', 'utf-16be'];

const tracked = new WeakMap<TidyContext, readonly string[]>();

/** Every document, and any other Markdown in the repository, such as a README. */
function markdownFiles(context: TidyContext): readonly string[] {
  let others = tracked.get(context);
  if (!others) {
    others = markdownInGit(context.root);
    tracked.set(context, others);
  }
  const { hot, archive } = indexPaths(context);
  const files = [
    ...context.documents.map((document) => documentPath(context, document)),
    ...others,
  ].map((path) => [fileKey(context.root, path), path] as const);
  return [...new Map(files.reverse()).values()].filter(
    (path) =>
      // The indexes are rendered again, and .megamono holds past records.
      path !== hot &&
      path !== archive &&
      !path.startsWith('.megamono/') &&
      context.tree.isFile(path),
  );
}

/** Every other file that links to `from`, with its links pointing at `to`. */
export async function linkEdits(
  context: TidyContext,
  from: string,
  to: string,
): Promise<readonly LinkEdit[]> {
  const name = posix.basename(from, '.md');
  const edits: LinkEdit[] = [];
  for (const path of markdownFiles(context)) {
    if (isSame(path, from)) continue;
    const bytes = context.tree.read(path) ?? Buffer.alloc(0);
    const readable = isUtf8(bytes);
    // Any reading of the bytes that shows a link means that there may be one.
    for (const encoding of readable ? ['utf-8'] : ENCODINGS) {
      const source = readable
        ? bytes.toString('utf8')
        : new TextDecoder(encoding).decode(bytes);
      if (!mayName(source, name)) continue;
      const { content, changes } = await rewriteDocumentLinks({
        source,
        from: path,
        to: path,
        relocate: relocation(from, to),
      });
      if (changes.length === 0) continue;
      edits.push(readable ? { path, content } : { path });
      break;
    }
  }
  return edits;
}

/** The files that link to a path. */
export async function linkingFiles(
  context: TidyContext,
  target: string,
): Promise<readonly string[]> {
  return (await linkEdits(context, target, `${target}.moved.md`)).map(
    ({ path }) => path,
  );
}

/** One file's own links, once it has moved. */
export async function movedLinks(
  source: string,
  from: string,
  to: string,
): Promise<string> {
  return (
    await rewriteDocumentLinks({
      source,
      from,
      to,
      relocate: relocation(from, to),
    })
  ).content;
}

/** Whether only a person may change a file, even to repair a link. */
export function isForPeople(context: TidyContext, path: string): boolean {
  const document = context.documents.find(
    (candidate) => documentPath(context, candidate) === path,
  );
  return document ? isSettled(context, document) : isOffLimits(context, path);
}
