/**
 * Everything the sections print from the workspace goes through `escapeText` or
 * `code`. Names, tags and descriptions can hold any text, and none of it may end
 * a section, start a heading or split a table row.
 */
function oneLine(value: string): string {
  return value.replace(/\s+/g, ' ').trim().replaceAll('<!--', '&lt;!--');
}

/** A value in running text or a table cell, with no live links or HTML. */
export function escapeText(value: string): string {
  return oneLine(value).replace(/[\\`|[<]/g, '\\$&');
}

/** A value as inline code, in running text. */
export function code(value: string): string {
  const text = oneLine(value);
  const runs = [...text.matchAll(/`+/g)].map(([run]) => run.length);
  if (runs.length === 0) return `\`${text}\``;
  const fence = '`'.repeat(Math.max(...runs) + 1);
  return `${fence} ${text} ${fence}`;
}
