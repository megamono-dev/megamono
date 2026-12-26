import { posix } from 'node:path';

/**
 * Reads an env contract (spec 0028) and the names in local env files. Values
 * are only tested for being empty. Nothing here returns or logs one.
 */
export const ENV_CONTRACT = 'env.contract.json';

const NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

export interface EnvContract {
  /** Local env files, in the order that the project reads them. */
  readonly files: readonly string[];
  readonly required: readonly string[];
}

/** Undefined when it isn't a contract. The reason isn't kept. */
export function parseEnvContract(
  source: string,
  platforms: readonly string[],
): EnvContract | undefined {
  let value: { files?: unknown; variables?: unknown } | null;
  try {
    value = JSON.parse(source) as typeof value;
  } catch {
    // A parser's message can quote the file.
    return undefined;
  }
  const variables = value?.variables;
  if (
    typeof variables !== 'object' ||
    variables === null ||
    Array.isArray(variables)
  )
    return undefined;
  const files = Array.isArray(value?.files)
    ? value.files.filter(
        (file): file is string =>
          typeof file === 'string' &&
          file.length > 0 &&
          !posix.isAbsolute(file) &&
          !file.split(/[\\/]/).includes('..'),
      )
    : [];
  return {
    files:
      files.length > 0
        ? files
        : ['php', 'rust', 'go', 'python'].some((name) =>
              platforms.includes(name),
            )
          ? ['.env']
          : ['.env.local', '.env'],
    required: Object.entries(variables as Record<string, unknown>)
      .filter(
        ([name, entry]) =>
          NAME.test(name) &&
          (entry as { required?: unknown } | null)?.required === true,
      )
      .map(([name]) => name),
  };
}

/** Each name in an env file, and whether it has a value. */
export function envFileNames(source: string): Map<string, boolean> {
  const names = new Map<string, boolean>();
  const pattern =
    /^[ \t]*(?:export[ \t]+)?([A-Za-z_][A-Za-z0-9_]*)[ \t]*=[ \t]*("(?:\\[\s\S]|[^"\\])*"|'[^']*'|`[^`]*`|[^\r\n]*)/gm;
  for (const [, name, raw] of source.matchAll(pattern)) {
    const quoted = /^(["'`])([\s\S]*)\1$/.exec(raw.trim());
    const filled = quoted
      ? quoted[2].trim() !== ''
      : raw.replace(/(?:^|\s)#.*$/, '').trim() !== '';
    names.set(name, filled);
  }
  return names;
}

/** Required names that are absent or empty. The first file with a name wins. */
export function missingEnvNames(
  contract: EnvContract,
  read: (file: string) => string | undefined,
): string[] {
  const found = new Map<string, boolean>();
  for (const file of contract.files)
    for (const [name, filled] of envFileNames(read(file) ?? ''))
      if (!found.has(name)) found.set(name, filled);
  return contract.required.filter((name) => !found.get(name));
}
