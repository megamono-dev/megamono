import { dirname, isAbsolute, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

/** An argument of `NODE_OPTIONS`, with the text it came from. */
interface Argument {
  readonly text: string;
  readonly value: string;
}

/** Split it like Node does: at spaces, with `"` around a value that has some. */
function split(options: string): Argument[] {
  return [...options.matchAll(/(?:[^\s"]|"(?:\\.|[^"\\])*"?)+/g)].map(
    ([text]) => ({
      text,
      value: text.replace(/"((?:\\.|[^"\\])*)"?/g, (_, quoted: string) =>
        quoted.replace(/\\(.)/g, '$1'),
      ),
    }),
  );
}

/** The options that Yarn uses, and the files it gives them. */
const FLAG =
  /^(?:-r|--require|--import|--loader|--experimental-loader|--experimental-package-map)$/;
const FILE = /(?:^|[\\/])\.(?:pnp\.c?js|pnp\.loader\.mjs|package-map\.json)$/;

function yarnFile(flag: string, value: string | undefined): string | undefined {
  if (value === undefined || !FLAG.test(flag) || !FILE.test(value))
    return undefined;
  if (!value.startsWith('file:')) return value;
  try {
    return fileURLToPath(value);
  } catch {
    return value;
  }
}

/**
 * `NODE_OPTIONS` without the loader that `yarn dlx` adds for its own temporary
 * folder. In another folder it stops Node from finding any package. The loader
 * of the repo that `cwd` is in stays, and so does everything else. Without a
 * `cwd`, no loader stays.
 */
export function withoutYarnLoader(options: string, cwd?: string): string {
  const inside = (file: string) => {
    if (cwd === undefined) return false;
    const path = relative(dirname(file), cwd);
    return !isAbsolute(path) && path !== '..' && !path.startsWith(`..${sep}`);
  };
  const input = split(options);
  const kept: string[] = [];
  for (let index = 0; index < input.length; index += 1) {
    const { text, value } = input[index];
    const equals = value.indexOf('=');
    const joined = value.startsWith('-') && equals > 0;
    const file = joined
      ? yarnFile(value.slice(0, equals), value.slice(equals + 1))
      : yarnFile(value, input[index + 1]?.value);
    const drop = file !== undefined && !inside(file);
    if (!drop) kept.push(text);
    if (file !== undefined && !joined) {
      index += 1;
      if (!drop) kept.push(input[index].text);
    }
  }
  return kept.join(' ');
}

/** Do that for this process, so that no command it starts gets the loader. */
export function dropYarnLoader(
  env: NodeJS.ProcessEnv = process.env,
  cwd?: string,
): void {
  if (!env.NODE_OPTIONS) return;
  const kept = withoutYarnLoader(env.NODE_OPTIONS, cwd);
  if (kept) env.NODE_OPTIONS = kept;
  else delete env.NODE_OPTIONS;
}
