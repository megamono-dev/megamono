import Ajv from 'ajv/dist/2020';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const compile = (schema: object) =>
  new Ajv({ allowUnionTypes: true, strictTypes: false }).compile(schema);

/** Every object in a report, at any depth. */
const objectsIn = (value: unknown): object[] =>
  typeof value !== 'object' || value === null
    ? []
    : [
        ...(Array.isArray(value) ? [] : [value]),
        ...Object.values(value).flatMap(objectsIn),
      ];

/**
 * Checks reports against a schema in `schemas/`, for a format that can gain
 * fields in the same version. The schema has to allow a field that it doesn't
 * describe, because someone can have an older copy of it. The reports can't have
 * one, and can't have a value that's missing from a list of `examples`. Returns
 * the published schema's check.
 */
export function expectReportsToMatch(
  file: string,
  reports: readonly unknown[],
): (report: unknown) => boolean {
  const text = readFileSync(join(__dirname, '../schemas', file), 'utf8');
  const published = compile(JSON.parse(text));
  const strict = compile(
    JSON.parse(text, (_key, value) => {
      if (value?.type && value.properties) value.additionalProperties = false;
      if (value?.type && value.examples) value.enum = value.examples;
      return value;
    }),
  );
  expect(reports).not.toHaveLength(0);
  for (const report of reports) {
    const printed = JSON.parse(JSON.stringify(report));
    expect(strict(printed), JSON.stringify(strict.errors)).toBe(true);
    for (const object of objectsIn(printed) as Record<string, unknown>[]) {
      object.addedLater = 1;
      expect(published(printed), JSON.stringify(published.errors)).toBe(true);
      expect(strict(printed)).toBe(false);
      delete object.addedLater;
    }
  }
  return (report) => published(report);
}
