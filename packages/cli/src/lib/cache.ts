import {
  commandsSection,
  helpSections,
  type CommandDefinition,
  type Commands,
} from './command-help.js';

const JSON_OPTION = {
  name: '--json',
  type: 'boolean',
  description: 'Print only the report, as JSON',
} as const;
const EXIT_INVALID = {
  code: 2,
  description: "An argument or option isn't valid",
} as const;
const EXIT_PREFLIGHT = {
  code: 3,
  description:
    "It couldn't start, for example because Nx or @megamono/plugin isn't installed",
} as const;

const USAGE = {
  status: 'megamono cache status [--json]',
  verify: 'megamono cache verify [--json]',
  prune:
    'megamono cache prune [--stale-outputs] [--fallbacks] [--orphans] [--yes] [--json]',
};

export const CACHE_COMMANDS = {
  cache: {
    summary: "See, check and clean up Nx's task cache",
    usage: Object.values(USAGE).join('\n'),
  },
  'cache status': {
    summary:
      'Show where the task cache is, and whether every checkout shares it',
    usage: USAGE.status,
    options: [JSON_OPTION],
    examples: ['megamono cache status'],
    exitCodes: [
      { code: 0, description: 'Every checkout of this repository shares it' },
      { code: 1, description: "They don't, and it says why" },
      EXIT_INVALID,
      EXIT_PREFLIGHT,
    ],
  },
  'cache verify': {
    summary: 'Check that every result in the task cache still has its files',
    usage: USAGE.verify,
    options: [JSON_OPTION],
    examples: ['megamono cache verify'],
    exitCodes: [
      {
        code: 0,
        description:
          'Every result has its files, or Nx runs its task again without them',
      },
      {
        code: 1,
        description:
          "An Nx before 23.3 can report a task as passed without its files, or one of Nx's databases couldn't be read",
      },
      EXIT_INVALID,
      EXIT_PREFLIGHT,
    ],
  },
  'cache prune': {
    summary: 'Show what can be deleted from the task cache; --yes deletes it',
    usage: USAGE.prune,
    options: [
      {
        name: '--stale-outputs',
        type: 'boolean',
        description:
          'Only results of Apple builds that hold the whole build folder. Megamono made those before 0.1.0',
      },
      {
        name: '--fallbacks',
        type: 'boolean',
        description:
          "Only caches in a checkout's own .nx folder, when that checkout uses the shared one now",
      },
      {
        name: '--orphans',
        type: 'boolean',
        description:
          'Only folders in ~/.nx for repositories that are no longer on this machine',
      },
      {
        name: '--yes',
        type: 'boolean',
        description: 'Delete what the plan lists',
      },
      {
        ...JSON_OPTION,
        description: 'Print only the plan, or the result, as JSON',
      },
    ],
    examples: [
      'megamono cache prune',
      'megamono cache prune --stale-outputs --yes',
    ],
    exitCodes: [
      {
        code: 0,
        description: 'The plan is complete, or everything in it was deleted',
      },
      { code: 1, description: "Something in the plan couldn't be deleted" },
      EXIT_INVALID,
      EXIT_PREFLIGHT,
    ],
  },
} as const satisfies Commands;

const intro = ({ usage, summary }: CommandDefinition) =>
  `Usage: ${usage.replaceAll('\n', '\n       ')}\n\n${summary}.`;

/** The pages `megamono cache --help` and its commands print. */
export const CACHE_HELP_PAGES = {
  cache: `${intro(CACHE_COMMANDS.cache)}

${commandsSection('cache', CACHE_COMMANDS)}

Nx keeps one task cache for each repository, in ~/.nx. Every checkout and
worktree uses it, so a task that passed in one is a hit in the others.

Each command has its own help, with its options and exit codes:
megamono cache prune --help`,
  'cache status': `${intro(CACHE_COMMANDS['cache status'])}

It also shows the size, the limit, and any result whose files are gone. For
each thing that gives a checkout its own cache, it says what to change.

It only reads.

${helpSections(CACHE_COMMANDS['cache status'])}`,
  'cache verify': `${intro(CACHE_COMMANDS['cache verify'])}

It compares Nx's databases with the folders, in both directions. Two versions of
Nx can each have a database for the same folders. It only reads.

${helpSections(CACHE_COMMANDS['cache verify'])}`,
  'cache prune': `${intro(CACHE_COMMANDS['cache prune'])}

Without an option, the plan has all three kinds. Nothing changes without --yes.
It leaves alone what something used in the past hour, and names every folder that
it can't be sure about.

${helpSections(CACHE_COMMANDS['cache prune'])}`,
} as const satisfies Record<keyof typeof CACHE_COMMANDS, string>;

/** Matches cache-report.schema.json in the plugin, which prints the rest. */
export function cacheFailure(
  command: string,
  code: 'invalid-options' | 'preflight',
  message: string,
): string {
  return JSON.stringify(
    {
      schemaVersion: 1,
      type: 'megamono.cache',
      command,
      status: 'failed',
      location: null,
      size: null,
      findings: [],
      check: null,
      plan: [],
      kept: [],
      deleted: [],
      error: { code, message },
    },
    null,
    2,
  );
}
