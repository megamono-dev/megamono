/**
 * How a feature library's README names its spec and plan. IDs survive a move or
 * a change of docs layout, and paths don't.
 */
const HEADING = '## Spec and plan';

export function featureDocsSection(ids: {
  readonly spec: string;
  readonly plan: string;
}): string {
  return `${HEADING}\n\n- Spec: \`${ids.spec}\`\n- Plan: \`${ids.plan}\`\n`;
}

/** The spec a README names, or undefined when it doesn't name one. */
export function featureSpecId(readme: string): string | undefined {
  const [, section] = readme.replaceAll('\r\n', '\n').split(`${HEADING}\n`);
  return /^[-*] Spec: `([^`]+)`/m.exec(section?.split(/^#/m)[0] ?? '')?.[1];
}
