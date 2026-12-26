import { readFileSync } from 'node:fs';

/** Variables from one file, as written: references aren't filled in yet. */
export type EnvFile = ReadonlyMap<string, string>;

// NAME=value, export NAME=value or NAME: value. The value is in quotes, perhaps
// over several lines, or it's the rest of the line up to a #.
const LINE =
  /^\s*(?:export\s+)?([\w.-]+)(?:\s*=|:\s+?)(?:\s*(['"`])((?:\\\2|(?!\2)[^])*)\2\s*(?:#.*)?$|([^#\n]*))/gm;

/** Reads a file the way Nx does. A file that isn't there has no variables. */
export function readEnvFile(
  path: string,
  nameOf: (name: string) => string = (name) => name,
): EnvFile {
  const variables = new Map<string, string>();
  let text: string;
  try {
    text = readFileSync(path, 'utf8').replace(/\r\n?/g, '\n');
  } catch {
    return variables; // Nx skips a file it can't read, so nothing came from it.
  }
  for (const [, name, quote, quoted, rest] of text.matchAll(LINE)) {
    const plain = (rest ?? '').trim();
    const value = quoted ?? plain.replace(/^(['"`])([^]*)\1$/, '$2');
    variables.set(
      nameOf(name),
      (quote ?? plain[0]) === '"'
        ? value.replace(/\\n/g, '\n').replace(/\\r/g, '\r')
        : value,
    );
  }
  return variables;
}

type Values = (name: string) => readonly string[];

interface Search {
  valuesOf: Values;
  /** False when text that starts like this can't become the value wanted. */
  possible: (start: string) => boolean;
  /** Counts the work, and stops a circle of references from running forever. */
  spend: (text: string) => void;
}

const LIMIT = 500_000;
class TooManyValues extends Error {}
const unescape = (text: string) => text.replace(/\\\$/g, '$');
const escape = (text: string) => text.replace(/\$/g, '\\$');

/**
 * Whether Nx could have made this value from a line in an env file.
 *
 * One line can give several values, because `${OTHER}` depends on what Nx had
 * read by then, and because Nx 22.7 changed what counts as a reference. When
 * there are too many to try, the answer is yes.
 */
export function couldMake(
  value: string,
  name: string,
  line: string,
  valuesOf: Values,
): boolean {
  if (line === value) return true;
  try {
    for (const made of possibleValues(name, line, valuesOf, value))
      if (made === value) return true;
    return false;
  } catch (error) {
    if (error instanceof TooManyValues) return true;
    throw error;
  }
}

/** The value Nx most likely makes from a line in an env file. */
export function likelyValue(
  name: string,
  line: string,
  valuesOf: Values,
): string {
  try {
    const [made = line] = possibleValues(name, line, valuesOf);
    return made;
  } catch (error) {
    if (error instanceof TooManyValues) return line;
    throw error;
  }
}

function* possibleValues(
  name: string,
  line: string,
  valuesOf: Values,
  wanted?: string,
): Generator<string> {
  let spent = 0;
  const search: Search = {
    // NAME=${NAME} is never its own answer: that value came from elsewhere.
    valuesOf: (other) =>
      other === name ? [] : valuesOf(other).filter(Boolean),
    possible: (start) =>
      wanted === undefined || wanted.startsWith(unescape(start)),
    spend: (text) => {
      spent += text.length + 1;
      if (spent > LIMIT) throw new TooManyValues();
    },
  };
  for (const text of expandCurrent(line, search)) yield unescape(text);
  // Before 22.7, NAME=a${NAME} became the line itself, inside the line.
  const older: Search = {
    ...search,
    valuesOf: (other) => (other === name ? [line] : search.valuesOf(other)),
  };
  for (const text of expandOlder(line, older)) yield unescape(text);
}

/** Nx 22.7 and newer: the first innermost reference, over and over. */
function* expandCurrent(line: string, search: Search): Generator<string> {
  const waiting = [line];
  const seen = new Set(waiting);
  while (waiting.length) {
    const text = waiting.pop() as string;
    search.spend(text);
    const match = /(?<!\\)\$(?:\{([^{}]+)\}|([A-Za-z_]\w*))/.exec(text);
    if (!match) {
      yield text;
      continue;
    }
    // Nothing replaces the text before the first $.
    const start = /^(?:\\\$|[^$])*/.exec(text) as RegExpExecArray;
    if (!search.possible(start[0])) continue;
    const [, name, operator = '', rest = ''] =
      /^([^]*?)(?:(:?[+-])([^]*))?$/.exec(match[1] ?? match[2]) ?? [];
    const values = search.valuesOf(name);
    const replacements = operator.endsWith('+')
      ? values.length
        ? [rest, '']
        : ['', rest]
      : // A $ inside a value may already be final, or may be expanded again.
        [...values.flatMap((value) => [escape(value), value]), rest, ''];
    for (const replacement of [...new Set(replacements)].reverse()) {
      // Not a function: Nx's replacement also treats `$$` as `$`.
      const next = text.replace(match[0], replacement);
      if (!seen.has(next)) waiting.push(next);
      seen.add(next);
    }
  }
}

const OLDER_REFERENCE =
  /(\\?)\$(?!\()\{?([\w.]+)(?::?-((?:\$\{(?:\$\{[^}]*\}|[^}])*\}|[^}])+))?\}?/;

/** Nx 22.0 to 22.6: every reference once, from left to right. */
function* expandOlder(line: string, search: Search): Generator<string> {
  search.spend(line);
  const match = OLDER_REFERENCE.exec(line);
  if (!match) return yield line;
  const [all, escaped, name, rest = ''] = match;
  const start = line.slice(0, match.index);
  if (!search.possible(start)) return;
  // Each name is followed once, so a circle of references ends.
  const inside: Search = {
    ...search,
    valuesOf: (other) => (other === name ? [] : search.valuesOf(other)),
    possible: () => true,
  };
  function* replacements(): Generator<string> {
    if (escaped) return yield all.slice(1);
    for (const value of search.valuesOf(name)) {
      yield value;
      if (value.includes('$')) yield* expandOlder(value, inside);
    }
    if (rest.startsWith('$')) yield* expandOlder(rest, inside);
    else yield rest;
    yield '';
  }
  const seen = new Set<string>();
  for (const replacement of replacements()) {
    const before = start + replacement;
    if (seen.has(replacement) || !search.possible(before)) continue;
    seen.add(replacement);
    for (const after of expandOlder(line.slice(match.index + all.length), {
      ...search,
      possible: (next) => search.possible(before + next),
    }))
      yield before + after;
  }
}
