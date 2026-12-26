/**
 * Where JSON goes wrong, such as " at line 3, column 9". The parser's own
 * message quotes the text around it, and a file can hold anything.
 */
function jsonProblem(source: string): string {
  if (source.startsWith('\uFEFF'))
    return ": it starts with a byte order mark, which JSON can't have. Save the file as UTF-8 without one";
  try {
    // Only a broken file needs it, and it takes a while to load.
    const { parseJson } = require('@nx/devkit') as typeof import('@nx/devkit');
    parseJson(source, { disallowComments: true, allowTrailingComma: false });
    return '';
  } catch (error) {
    const [, line, column] =
      / in JSON at (\d+):(\d+)/.exec((error as Error).message) ?? [];
    return line ? ` at line ${line}, column ${column}` : '';
  }
}

/** JSON.parse, with an error that names the file and doesn't quote it. */
export function parseJsonSource<T = unknown>(source: string, path: string): T {
  try {
    return JSON.parse(source) as T;
  } catch {
    throw new Error(`Invalid JSON in ${path}${jsonProblem(source)}.`);
  }
}
