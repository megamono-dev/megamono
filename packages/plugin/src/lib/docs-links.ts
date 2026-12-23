import { posix } from 'node:path';
import * as prettierMarkdown from 'prettier/plugins/markdown';

/**
 * Finds and rewrites the relative links in a Markdown file when it, or a file
 * it links to, moves. Only the destination of a link changes. Code blocks,
 * inline code, link text and every other byte stay as they were.
 */

interface MarkdownNode {
  readonly type: string;
  readonly url?: string;
  readonly value?: string;
  readonly children?: readonly MarkdownNode[];
  readonly position?: {
    readonly start: { readonly offset: number; readonly line: number };
    readonly end: { readonly offset: number };
  };
}

interface LinkDestination {
  /** Offsets of the destination as written, without angle brackets. */
  readonly start: number;
  readonly end: number;
  readonly line: number;
  readonly raw: string;
  readonly style: 'bare' | 'angle' | 'attribute' | 'front-matter';
}

export interface LinkChange {
  readonly line: number;
  readonly before: string;
  readonly after: string;
}

export interface LinkRewrite {
  readonly content: string;
  readonly changes: readonly LinkChange[];
}

export interface LinkRewriteOptions {
  readonly source: string;
  /** Where the file is now and where it will be, relative to the repository. */
  readonly from: string;
  readonly to: string;
  /** Where a file or folder will be. Return the same path when it stays. */
  readonly relocate: (path: string) => string;
}

const FRONT_MATTER =
  /^(\uFEFF?---[ \t]*\r?\n)([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/;
const EXTERNAL = /^(?:[a-z][a-z0-9+.-]*:|\/\/)/i;
const TEMPLATE = /\{\{|\$\{|<%/;
const CHARACTER_CODE = '&(?:#\\d+|#x[\\da-f]+|[a-z][a-z\\d]*);';
/** HTML also reads a numeric code without its semicolon. */
const ATTRIBUTE_CODE = `${CHARACTER_CODE}|&#(?:\\d+|x[\\da-f]+)`;

/** What each character code stands for, from the Markdown parser's own table. */
const characters = new Map<string, string>();

const terminated = (code: string) => (code.endsWith(';') ? code : `${code};`);

async function readCharacterCodes(source: string): Promise<void> {
  const codes = [
    ...new Set(
      [...source.matchAll(new RegExp(ATTRIBUTE_CODE, 'gi'))].map(([code]) =>
        terminated(code),
      ),
    ),
  ].filter((code) => !characters.has(code));
  if (codes.length === 0) return;
  // The letters around a code keep it from being trimmed or read as Markdown.
  const { children = [] } = await parseMarkdown(
    codes.map((code) => `x${code}x`).join('\n\n'),
    'codes.md',
  );
  for (const [index, code] of codes.entries()) {
    const text = children[index]?.children?.map(({ value }) => value).join('');
    characters.set(code, text?.slice(1, -1) ?? code);
  }
}

async function parseMarkdown(
  source: string,
  path: string,
): Promise<MarkdownNode> {
  const parser =
    prettierMarkdown.parsers[path.endsWith('.mdx') ? 'mdx' : 'markdown'];
  return (await parser.parse(source, {} as never)) as MarkdownNode;
}

/** The offset just past the `]` that closes the bracket opened at `start`. */
function closingBracket(source: string, start: number, end: number): number {
  let depth = 0;
  for (let index = start; index < end; index += 1) {
    const character = source[index];
    if (character === '\\') index += 1;
    else if (character === '[') depth += 1;
    else if (character === ']') {
      depth -= 1;
      if (depth === 0) return index + 1;
    }
  }
  return -1;
}

/** Skips spaces, one line break and any blockquote markers after it. */
function skipSpace(source: string, start: number): number {
  const match = /^[ \t]*(?:\r?\n[ \t>]*)?/.exec(
    source.slice(start, start + 512),
  );
  return start + (match?.[0].length ?? 0);
}

function destinationAt(
  source: string,
  start: number,
  end: number,
): Pick<LinkDestination, 'start' | 'end' | 'style'> | undefined {
  if (source[start] === '<') {
    for (let index = start + 1; index < end; index += 1) {
      if (source[index] === '\\') index += 1;
      else if (source[index] === '>')
        return { start: start + 1, end: index, style: 'angle' };
    }
    return undefined;
  }
  let depth = 0;
  let index = start;
  for (; index < end; index += 1) {
    const character = source[index];
    if (character === '\\') index += 1;
    else if (/\s/.test(character)) break;
    else if (character === '(') depth += 1;
    else if (character === ')') {
      if (depth === 0) break;
      depth -= 1;
    }
  }
  return { start, end: Math.min(index, end), style: 'bare' };
}

/**
 * Offsets of link attributes without quotes. Each tag is read attribute by
 * attribute, so text and other attributes that look like a link don't count.
 */
function unquotedLinks(html: string): readonly (readonly [number, number])[] {
  const found: [number, number][] = [];
  const attribute =
    /[\s/]*([^\s/>=][^\s/>=]*)(?:\s*=\s*(?:"[^"]*"|'[^']*'|([^\s"'>][^\s>]*)))?/y;
  for (const tag of html.matchAll(/(?<!\\)<[a-z][^\s/>]*/gi)) {
    const links: [number, number][] = [];
    let end = tag.index + tag[0].length;
    attribute.lastIndex = end;
    for (
      let match = attribute.exec(html);
      match;
      match = attribute.exec(html)
    ) {
      const [, name, value] = match;
      end = attribute.lastIndex;
      // An MDX expression isn't a path.
      if (value && /^(?:href|src)$/i.test(name) && !value.startsWith('{'))
        links.push([end - value.length, end]);
    }
    if (/^[\s/]*>/.test(html.slice(end, end + 512))) found.push(...links);
  }
  return found;
}

function nodeDestinations(
  source: string,
  node: MarkdownNode,
): readonly LinkDestination[] {
  const position = node.position;
  if (!position) return [];
  const start = position.start.offset;
  const end = position.end.offset;
  const destination = (
    found: Pick<LinkDestination, 'start' | 'end' | 'style'>,
  ): LinkDestination => ({
    ...found,
    line: source.slice(0, found.start).split('\n').length,
    raw: source.slice(found.start, found.end),
  });
  const unquoted = (html: string) =>
    unquotedLinks(html).map(([from, to]) =>
      destination({ start: start + from, end: start + to, style: 'attribute' }),
    );
  // The parser reads a tag as text when a value without quotes has a slash.
  if (node.type === 'text') return unquoted(source.slice(start, end));
  if (node.type === 'html' || node.type === 'jsx') {
    const value = source.slice(start, end);
    // Comments keep their place in the string, so offsets still line up.
    const visible = value.replace(/<!--[\s\S]*?(?:-->|$)/g, (comment) =>
      ' '.repeat(comment.length),
    );
    return [
      ...visible.matchAll(/\s(?:href|src)\s*=\s*(?:"([^"]*)"|'([^']*)')/gi),
    ]
      .map((match) => {
        const raw = match[1] ?? match[2];
        const valueStart =
          start + match.index + match[0].length - 1 - raw.length;
        return destination({
          start: valueStart,
          end: valueStart + raw.length,
          style: 'attribute',
        });
      })
      .concat(unquoted(visible));
  }
  let open: number;
  if (node.type === 'definition') {
    const close = closingBracket(source, start, end);
    if (close < 0 || source[close] !== ':') return [];
    open = close + 1;
  } else if (node.type === 'link' || node.type === 'image') {
    const bracket = node.type === 'image' ? start + 1 : start;
    // Autolinks such as <https://example.com> have no brackets.
    if (source[bracket] !== '[') return [];
    const lastChild = node.children?.at(-1)?.position?.end.offset;
    const close =
      lastChild === undefined
        ? closingBracket(source, bracket, end)
        : source.indexOf(']', lastChild) + 1;
    if (close <= 0 || source[close] !== '(') return [];
    open = close + 1;
  } else return [];
  const found = destinationAt(source, skipSpace(source, open), end);
  return found ? [destination(found)] : [];
}

/** Whole values in front matter that are written as a path to a file. */
function frontMatterDestinations(source: string): readonly LinkDestination[] {
  const match = FRONT_MATTER.exec(source);
  if (!match) return [];
  const offset = match[1].length;
  const found: LinkDestination[] = [];
  const values =
    /"([^"\n]+)"|'([^'\n]+)'|(?<=[\s[,(])([^\s"'[\](),{}]+\.mdx?(?:#[^\s"'[\](),{}]*)?)/g;
  for (const value of match[2].matchAll(values)) {
    const raw = value[1] ?? value[2] ?? value[3];
    if (!/\.mdx?(?:#.*)?$/.test(raw)) continue;
    const start = offset + value.index + (value[3] === undefined ? 1 : 0);
    found.push({
      start,
      end: start + raw.length,
      line: source.slice(0, start).split('\n').length,
      raw,
      style: 'front-matter',
    });
  }
  return found;
}

async function linkDestinations(
  source: string,
  path: string,
): Promise<readonly LinkDestination[]> {
  const found: LinkDestination[] = [];
  const visit = (node: MarkdownNode) => {
    found.push(...nodeDestinations(source, node));
    for (const child of node.children ?? []) visit(child);
  };
  await readCharacterCodes(source);
  visit(await parseMarkdown(source, path));
  return [...frontMatterDestinations(source), ...found].sort(
    (left, right) => left.start - right.start,
  );
}

const decodeCharacter = (code: string) =>
  characters.get(terminated(code)) ?? code;

/** Undoes escapes and character codes, which leaves the URL itself. */
function toUrl(value: string, style: LinkDestination['style']): string {
  if (style === 'front-matter') return value;
  return style === 'attribute'
    ? value.replace(new RegExp(ATTRIBUTE_CODE, 'gi'), decodeCharacter)
    : value.replace(
        new RegExp(`\\\\([!-/:-@[-\`{-~])|${CHARACTER_CODE}`, 'gi'),
        (text, escaped?: string) => escaped ?? decodeCharacter(text),
      );
}

/** Where a link's path ends. The # in a character code is part of the code. */
function pathEnd(raw: string, style: LinkDestination['style']): number {
  if (style === 'front-matter') return raw.search(/[#?]/);
  const code = style === 'attribute' ? ATTRIBUTE_CODE : CHARACTER_CODE;
  for (const match of raw.matchAll(new RegExp(`${code}|[#?]`, 'gi')))
    if (/^[#?]$/.test(decodeCharacter(match[0]))) return match.index;
  return -1;
}

function decode(value: string, style: LinkDestination['style']): string {
  if (style === 'front-matter') return value;
  const plain = toUrl(value, style);
  try {
    return decodeURIComponent(plain);
  } catch {
    return plain;
  }
}

function encode(value: string, style: LinkDestination['style']): string {
  if (style === 'front-matter') return value;
  const escaped = value
    .replaceAll('%', '%25')
    .replace(/[#?]/g, encodeURIComponent);
  if (style === 'angle')
    return escaped
      .replace(/[<>\\]/g, encodeURIComponent)
      .replace(new RegExp(CHARACTER_CODE, 'gi'), (code) =>
        code.replace('&', '%26'),
      );
  return escaped.replace(
    /[\s()<>"'\\&]/g,
    (character) =>
      `%${character.charCodeAt(0).toString(16).toUpperCase().padStart(2, '0')}`,
  );
}

/** Keeps how each part of a path was written when only a prefix changed. */
function encodePath(
  path: string,
  original: string,
  style: LinkDestination['style'],
): string {
  const written = original.split('/').map((raw) => ({
    raw,
    text: decode(raw, style),
  }));
  return path
    .split('/')
    .map((segment) => {
      const same = written.find(({ text }) => text === segment);
      if (same) return same.raw;
      for (const { raw, text } of written) {
        if (!text.endsWith('.md')) continue;
        if (segment.endsWith(`-${text}`))
          return `${encode(segment.slice(0, -text.length), style)}${raw}`;
        const prefix = text.slice(0, -segment.length);
        if (text.endsWith(`-${segment}`) && raw.startsWith(prefix))
          return raw.slice(prefix.length);
      }
      return encode(segment, style);
    })
    .join('/');
}

interface ResolvedLink {
  readonly path: string;
  readonly suffix: string;
  /** The repository path the link points at. A folder keeps no last slash. */
  readonly target: string;
  readonly base: 'file' | 'root' | 'bare-root';
}

/** The repository path a link points at, or undefined when it isn't one. */
function resolveLink(
  link: LinkDestination,
  file: string,
  relocate: (path: string) => string,
): ResolvedLink | undefined {
  const { raw, style } = link;
  if (!raw || EXTERNAL.test(toUrl(raw, style)) || TEMPLATE.test(raw))
    return undefined;
  const cut = pathEnd(raw, style);
  const path = cut < 0 ? raw : raw.slice(0, cut);
  if (!path) return undefined;
  const suffix = cut < 0 ? '' : raw.slice(cut);
  const text = decode(path, style);
  const inRepository = (value: string) =>
    posix.normalize(value).replace(/(.)\/$/, '$1');
  if (style === 'front-matter' && relocate(text) !== text)
    return { path, suffix, target: text, base: 'bare-root' };
  if (text.startsWith('/'))
    return {
      path,
      suffix,
      target: inRepository(text.slice(1) || '.'),
      base: 'root',
    };
  const target = inRepository(posix.join(posix.dirname(file), text));
  // Front matter holds words as well as paths. Only a path that is clearly
  // relative, or that names a moving file, counts as a link.
  if (
    style === 'front-matter' &&
    !/^\.\.?\//.test(text) &&
    relocate(target) === target
  )
    return undefined;
  return { path, suffix, target, base: 'file' };
}

/** `path.relative` that never looks at the process's own folder. */
function relativePath(from: string, to: string): string {
  const root = `/${'_/'.repeat(32)}`;
  return posix.relative(posix.join(root, from), posix.join(root, to)) || '.';
}

function rewrittenLink(
  link: LinkDestination,
  resolved: ResolvedLink,
  { from, to, relocate }: LinkRewriteOptions,
): string {
  const { path, suffix, target, base } = resolved;
  const destination = relocate(target);
  const text = decode(path, link.style);
  const trailing = text.endsWith('/') ? '/' : '';
  if (base !== 'file') {
    if (destination === target) return link.raw;
    return `${base === 'root' ? '/' : ''}${encodePath(destination, path, link.style)}${trailing}${suffix}`;
  }
  const before = relativePath(posix.dirname(from), target);
  const after = relativePath(posix.dirname(to), destination);
  if (before === after) return link.raw;
  // A bare relative path keeps its leading ./ so moving back restores it.
  const dot = text.startsWith('./') ? './' : '';
  return `${dot}${encodePath(after, path, link.style)}${trailing}${suffix}`;
}

/**
 * Rewrites one file's links. It reads its own result back and throws if a link
 * would point anywhere other than where it did before the move.
 */
export async function rewriteDocumentLinks(
  options: LinkRewriteOptions,
): Promise<LinkRewrite> {
  const { source, from, to, relocate } = options;
  const links = await linkDestinations(source, from);
  const changes: LinkChange[] = [];
  const expected: string[] = [];
  let content = '';
  let position = 0;
  for (const link of links) {
    if (link.start < position) continue;
    const resolved = resolveLink(link, from, relocate);
    if (!resolved) continue;
    expected.push(relocate(resolved.target));
    const after = rewrittenLink(link, resolved, options);
    if (after === link.raw) continue;
    content += source.slice(position, link.start) + after;
    position = link.end;
    changes.push({ line: link.line, before: link.raw, after });
  }
  content += source.slice(position);
  if (changes.length === 0) return { content: source, changes };

  const moved = new Set(expected);
  const actual = (await linkDestinations(content, to)).flatMap((link) => {
    const resolved = resolveLink(link, to, (path) =>
      moved.has(path) ? `${path}\0` : path,
    );
    return resolved ? [resolved.target] : [];
  });
  if (JSON.stringify(actual) !== JSON.stringify(expected))
    throw new Error(
      `Couldn't work out the new links in ${from}. Check the links on lines ${changes.map(({ line }) => line).join(', ')}.`,
    );
  return { content, changes };
}
