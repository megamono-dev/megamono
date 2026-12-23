import * as ts from 'typescript';

function propertyNamed(
  object: ts.ObjectLiteralExpression,
  name: string,
): ts.PropertyAssignment | undefined {
  return object.properties.find(
    (property): property is ts.PropertyAssignment =>
      ts.isPropertyAssignment(property) &&
      ts.isStringLiteral(property.name) &&
      property.name.text === name,
  );
}

/** The whitespace at the start of the line that holds `position`. */
function indentAt(source: string, position: number): string {
  const line = source.lastIndexOf('\n', position - 1) + 1;
  return /^[ \t]*/.exec(source.slice(line))?.[0] ?? '';
}

function insertIntoList(
  source: string,
  file: ts.SourceFile,
  node: ts.ObjectLiteralExpression | ts.ArrayLiteralExpression,
  text: string,
): string {
  const items: readonly ts.Node[] = ts.isObjectLiteralExpression(node)
    ? node.properties
    : node.elements;
  const newline = source.includes('\r\n') ? '\r\n' : '\n';
  const last = items.at(-1);
  if (last) {
    const start = last.getStart(file);
    const ownLine = source
      .slice(source.lastIndexOf('\n', start - 1) + 1, start)
      .trim();
    const separator =
      ownLine === '' && source.lastIndexOf('\n', start) > node.getStart(file)
        ? `,${newline}${indentAt(source, start)}`
        : ', ';
    return `${source.slice(0, last.end)}${separator}${text}${source.slice(last.end)}`;
  }
  const open = node.getStart(file) + 1;
  if (ts.isArrayLiteralExpression(node))
    return `${source.slice(0, open)}${text}${source.slice(node.end - 1)}`;
  const outer = indentAt(source, open);
  const inner = `${outer}${outer.includes('\t') ? '\t' : '  '}`;
  return `${source.slice(0, open)}${newline}${inner}${text}${newline}${outer}${source.slice(node.end - 1)}`;
}

/**
 * Add a string to a list in a JSON file, creating the list when it's missing.
 * Everything else keeps its bytes, comments and formatting, so the diff shows
 * only the addition. Returns undefined when the file doesn't have that shape.
 */
export function addToJsonList(
  source: string,
  path: readonly string[],
  value: string,
): string | undefined {
  const file = ts.parseJsonText('file.json', source);
  const problems = (
    file as unknown as { parseDiagnostics?: readonly unknown[] }
  ).parseDiagnostics;
  const root = file.statements[0]?.expression;
  if (problems?.length || !root || !ts.isObjectLiteralExpression(root))
    return undefined;
  let object = root;
  for (const [index, name] of path.entries()) {
    const property = propertyNamed(object, name);
    if (!property) {
      const rest = path
        .slice(index + 1)
        .reduceRight<unknown>((inner, key) => ({ [key]: inner }), [value]);
      const text = JSON.stringify(rest, null, 1).replace(/\n\s*/g, ' ');
      return insertIntoList(
        source,
        file,
        object,
        `${JSON.stringify(name)}: ${text.replace(/\[ /g, '[').replace(/ \]/g, ']')}`,
      );
    }
    const { initializer } = property;
    if (index === path.length - 1) {
      if (!ts.isArrayLiteralExpression(initializer)) return undefined;
      if (
        initializer.elements.some(
          (element) => ts.isStringLiteral(element) && element.text === value,
        )
      )
        return source;
      return insertIntoList(source, file, initializer, JSON.stringify(value));
    }
    if (!ts.isObjectLiteralExpression(initializer)) return undefined;
    object = initializer;
  }
  return undefined;
}
