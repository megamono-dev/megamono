/*
 * What a platform plugin needs to add checks to `megamono doctor`. The plugins
 * are published on their own and can't depend on @megamono/plugin, so each ships
 * this file. Edit it only in packages/plugin/src/lib/doctor-types.ts, then run
 * `node tools/sync-shared-files.mjs`.
 */

/**
 * - `ok`: nothing to do.
 * - `missing`: a tool, a service or a name that isn't there.
 * - `wrong-version`: found, but not the version the repository needs.
 * - `warning`: worth knowing, and never a reason to exit 1.
 */
export type DoctorStatus = 'ok' | 'missing' | 'wrong-version' | 'warning';

export type DoctorCategory =
  | 'node'
  | 'package-manager'
  | 'dependencies'
  | 'graph'
  | 'package'
  | 'toolchain'
  | 'service'
  | 'env'
  | 'port'
  /** Worktrees and the cache that they share. */
  | 'cache';

export interface DoctorFix {
  /** Shell commands to run in order, from the workspace root. */
  readonly commands: readonly string[];
  /** Another way to get the same result, for people who don't use the first. */
  readonly alternative?: string;
  /** What to do when there's no command for it, or what to know about them. */
  readonly note?: string;
}

export interface DoctorResult {
  /** Stable across runs, such as `rustc`, `env:apps/api` or `port:web`. */
  readonly id: string;
  readonly category: DoctorCategory;
  readonly status: DoctorStatus;
  /** One line that says what was found. It never contains an env value. */
  readonly message: string;
  /** The version that was found. */
  readonly found?: string;
  /** The version or range the repository needs. */
  readonly needed?: string;
  /** The projects that need it. Empty when the whole repository does. */
  readonly neededBy: readonly string[];
  /** Env names that are missing, for `env` results. Never their values. */
  readonly names?: readonly string[];
  readonly fix?: DoctorFix;
  /** Something here could not be checked, so the report isn't complete. */
  readonly unchecked?: true;
}

/** Something to know that isn't a result, such as a check this system can't run. */
export interface DoctorNote {
  readonly id: string;
  readonly message: string;
  readonly neededBy: readonly string[];
}

export interface DoctorProject {
  readonly name: string;
  /** From the workspace root, with forward slashes. */
  readonly root: string;
  readonly projectType?: string;
  readonly tags: readonly string[];
  readonly targets: Readonly<
    Record<string, { readonly options?: Readonly<Record<string, unknown>> }>
  >;
}

export type ToolOutput =
  /** The program ran and exited 0. */
  | { readonly status: 'ok'; readonly output: string }
  /** It ran and exited with an error. Never print the output. */
  | { readonly status: 'failed'; readonly output: string }
  /** It isn't on PATH. */
  | { readonly status: 'missing' }
  /** It didn't answer in time, and was stopped. */
  | { readonly status: 'timeout'; readonly seconds: number };

/** Everything a check may do. All of it only reads. */
export interface DoctorContext {
  readonly root: string;
  readonly platform: NodeJS.Platform;
  /** A file in the workspace, or undefined. */
  read(path: string): string | undefined;
  /**
   * Run a program with a time limit and without a shell. Tools are told not to
   * download anything. `cwd` is a project's root, for tools that pick their
   * version by folder.
   */
  run(
    command: string,
    args: readonly string[],
    options?: {
      readonly cwd?: string;
      readonly env?: Readonly<Record<string, string>>;
    },
  ): Promise<ToolOutput>;
  /** Where a program really is, with links resolved. */
  which(command: string): string | undefined;
  /** Whether a version is in an npm range. */
  satisfies(version: string, range: string): boolean;
  /** Below zero when `left` is older. Missing parts count as zero. */
  compareVersions(left: string, right: string): number;
}

export type DoctorFinding = DoctorResult | DoctorNote;

export interface DoctorCheck {
  readonly id: string;
  /** Runs for projects with this `platform:` tag. */
  readonly platform: string;
  /** Limits it further, for example to Laravel apps. */
  readonly applies?: (
    project: DoctorProject,
    context: Pick<DoctorContext, 'read'>,
  ) => boolean;
  /**
   * File names that mark a project of this platform. Without the tool, Nx can't
   * list the project, so doctor looks for these instead.
   */
  readonly manifests: readonly string[];
  /** Whether a manifest is broken, so that Nx left its project out. */
  readonly broken?: (source: string) => boolean;
  run(
    context: DoctorContext,
    projects: readonly DoctorProject[],
  ): Promise<readonly DoctorFinding[]>;
}

/** The version in a tool's output, after any warnings it prints first. */
export function versionIn(output: string, pattern: RegExp): string | undefined {
  // eslint-disable-next-line no-control-regex
  const plain = output.replace(/\u001b\[[0-9;]*m/g, '');
  return pattern.exec(plain)?.[1];
}

/** The strictest minimum, with the projects that ask for it. */
export function highestNeed<T extends { readonly version: string }>(
  needs: readonly T[],
  compare: DoctorContext['compareVersions'],
): T | undefined {
  return [...needs].sort((left, right) =>
    compare(right.version, left.version),
  )[0];
}

/** A tool that hangs or fails is reported, but nobody can say what fixes it. */
export function brokenTool(
  command: string,
  outcome: ToolOutput,
  neededBy: readonly string[],
): DoctorResult {
  return {
    id: command,
    category: 'toolchain',
    status: 'warning',
    message:
      outcome.status === 'timeout'
        ? `${command} didn't answer within ${outcome.seconds} seconds, so its version isn't known`
        : `${command} is installed, but its version can't be read`,
    neededBy,
    fix: { commands: [`${command} --version`], note: 'Run it to see why.' },
  };
}

/** One TOML string, such as `rust-version` in `[package]`. Enough for manifests. */
export function tomlString(
  source: string,
  table: string,
  key: string,
): string | undefined {
  let current = '';
  for (const line of source.split(/\r?\n/)) {
    const header = /^\s*\[\s*([^[\]]+?)\s*\]\s*(?:#.*)?$/.exec(line)?.[1];
    if (header !== undefined) {
      current = header.replace(/["'\s]/g, '');
      continue;
    }
    if (/^\s*\[\[/.test(line)) current = '[[';
    const entry =
      /^\s*["']?([\w-]+(?:\.[\w-]+)*)["']?\s*=\s*(?:"([^"]*)"|'([^']*)'|(true)\b)/.exec(
        line,
      );
    if (!entry) continue;
    if ([current, entry[1]].filter(Boolean).join('.') === `${table}.${key}`)
      return entry[2] ?? entry[3] ?? entry[4];
  }
  return undefined;
}

/** A version or range that's safe to print inside a command. */
export function plainVersion(value: string | undefined): string | undefined {
  return value !== undefined && /^[\w.+-]{1,64}$/.test(value.trim())
    ? value.trim()
    : undefined;
}

/**
 * Quotes text for a command a person will paste. On Windows that can be cmd or
 * PowerShell, which only share double quotes, and both expand some characters
 * inside them. Text with one of those gives undefined.
 */
export function shellText(
  text: string,
  platform: NodeJS.Platform,
): string | undefined {
  if (/^[\w@./-]+$/.test(text)) return text;
  if (platform !== 'win32') return `'${text.replaceAll("'", `'\\''`)}'`;
  return /[$`%"]/.test(text) ? undefined : `"${text}"`;
}

/** A path for a command a person will paste. */
export function shellPath(
  path: string,
  platform: NodeJS.Platform,
): string | undefined {
  return shellText(path.startsWith('-') ? `./${path}` : path, platform);
}
