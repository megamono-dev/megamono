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
const YES_OPTION = {
  name: '--yes',
  type: 'boolean',
  description: 'Remove what the plan lists',
} as const;
const DELETE_BRANCH_OPTION = {
  name: '--delete-branch',
  type: 'boolean',
  description: 'Delete the branch too, but only when it is merged',
} as const;
const EXIT_INVALID = {
  code: 2,
  description: "An argument or option isn't valid",
} as const;
const EXIT_NO_REPOSITORY = {
  code: 3,
  description: "It couldn't start, for example outside a Git repository",
} as const;

const USAGE = {
  add: 'megamono worktree add <branch> [--from=<ref>] [--path=<folder>] [--json]',
  setup: 'megamono worktree setup [path] [--json]',
  list: 'megamono worktree list [--json]',
  remove:
    'megamono worktree remove <branch-or-path> [--delete-branch] [--yes] [--json]',
  prune:
    'megamono worktree prune [--merged] [--older-than=<number>] [--delete-branch] [--yes] [--json]',
};

export const WORKTREE_COMMANDS = {
  worktree: {
    summary: 'Add, prepare, list and remove Git worktrees',
    usage: Object.values(USAGE).join('\n'),
  },
  'worktree add': {
    summary: 'Make a worktree for a branch, ready to work in',
    usage: USAGE.add,
    arguments: [
      {
        name: 'branch',
        type: 'string',
        required: true,
        description:
          "The branch to check out. It's made when there isn't one with this name",
      },
    ],
    options: [
      {
        name: '--from',
        type: 'string',
        value: '<ref>',
        description:
          "Where a new branch starts, as Git reads it in this checkout. Without it, that's the default branch on the remote",
      },
      {
        name: '--path',
        type: 'string',
        value: '<folder>',
        description:
          'Where to put it. Without it, worktrees.directory in megamono.json decides',
      },
      JSON_OPTION,
    ],
    examples: [
      'megamono worktree add feat/search',
      'megamono worktree add fix/login --from=origin/release',
    ],
    exitCodes: [
      { code: 0, description: 'The worktree is ready' },
      {
        code: 1,
        description:
          "It's there but not ready: the install failed, or it doesn't share Nx's cache",
      },
      EXIT_INVALID,
      {
        code: 3,
        description:
          'Nothing was made, for example because the folder or the worktree exists',
      },
    ],
  },
  'worktree setup': {
    summary: 'Prepare a worktree that something else made',
    usage: USAGE.setup,
    arguments: [
      {
        name: 'path',
        type: 'string',
        description: "The worktree. Without it, that's the one you're in",
      },
    ],
    options: [JSON_OPTION],
    examples: ['megamono worktree setup'],
    exitCodes: [
      { code: 0, description: 'The worktree is ready' },
      {
        code: 1,
        description: "The install failed, or it doesn't share Nx's cache",
      },
      EXIT_INVALID,
      EXIT_NO_REPOSITORY,
    ],
  },
  'worktree list': {
    summary: 'Show every worktree, what state it is in and what it takes up',
    usage: USAGE.list,
    options: [JSON_OPTION],
    examples: ['megamono worktree list'],
    exitCodes: [
      { code: 0, description: 'The list is complete' },
      EXIT_INVALID,
      EXIT_NO_REPOSITORY,
    ],
  },
  'worktree remove': {
    summary: 'Show what removing a worktree deletes; --yes removes it',
    usage: USAGE.remove,
    arguments: [
      {
        name: 'branch-or-path',
        type: 'string',
        required: true,
        description: 'The branch it has checked out, or its folder',
      },
    ],
    options: [
      DELETE_BRANCH_OPTION,
      YES_OPTION,
      {
        ...JSON_OPTION,
        description: 'Print only the plan, or the result, as JSON',
      },
    ],
    examples: [
      'megamono worktree remove feat/search',
      'megamono worktree remove feat/search --delete-branch --yes',
    ],
    exitCodes: [
      {
        code: 0,
        description: 'The plan is complete, or the worktree was removed',
      },
      { code: 1, description: "Something in the plan couldn't be removed" },
      EXIT_INVALID,
      {
        code: 3,
        description:
          "It can't be removed, for example because of uncommitted changes or local settings that are only there",
      },
    ],
  },
  'worktree prune': {
    summary: 'Show which finished worktrees can go; --yes removes them',
    usage: USAGE.prune,
    options: [
      {
        name: '--merged',
        type: 'boolean',
        description: 'Worktrees whose every change is in the base branch',
      },
      {
        name: '--older-than',
        type: 'number',
        value: '<number>',
        description:
          'Worktrees that nobody has committed or switched branches in for this many days',
      },
      DELETE_BRANCH_OPTION,
      YES_OPTION,
      {
        ...JSON_OPTION,
        description: 'Print only the plan, or the result, as JSON',
      },
    ],
    examples: [
      'megamono worktree prune --merged',
      'megamono worktree prune --merged --older-than=14 --yes',
    ],
    exitCodes: [
      {
        code: 0,
        description: 'The plan is complete, or everything in it was removed',
      },
      { code: 1, description: "Something in the plan couldn't be removed" },
      EXIT_INVALID,
      EXIT_NO_REPOSITORY,
    ],
  },
} as const satisfies Commands;

const intro = ({ usage, summary }: CommandDefinition) =>
  `Usage: ${usage.replaceAll('\n', '\n       ')}\n\n${summary}.`;

const REFUSES = `It leaves a worktree alone when it has uncommitted changes, commits that aren't
on a remote, a lock, or an unfinished merge or rebase. The same goes for one with
another Git repository in it, with commits that no branch has any more, or with
an .env or .dev.vars file or a file from worktrees.copy that the main checkout
doesn't have like that. It never removes the main checkout or the worktree you're
in.

The plan names every ignored file and folder that nothing is known to make again,
and the commits that an amend or a rebase replaced. Stop dev servers and other
programs in the worktree first, because the command doesn't look for them.`;

/** The pages `megamono worktree --help` and its commands print. */
export const WORKTREE_HELP_PAGES = {
  worktree: `${intro(WORKTREE_COMMANDS.worktree)}

${commandsSection('worktree', WORKTREE_COMMANDS)}

A worktree is a second checkout of the same repository, with its own branch.

Each command has its own help, with its options and exit codes:
megamono worktree add --help`,
  'worktree add': `${intro(WORKTREE_COMMANDS['worktree add'])}

It fetches first, so a new branch starts from the remote's latest commit. Then
it does what megamono worktree setup does.

${helpSections(WORKTREE_COMMANDS['worktree add'])}`,
  'worktree setup': `${intro(WORKTREE_COMMANDS['worktree setup'])}

It copies the files that worktrees.copy lists in megamono.json, here or in the main
checkout. It installs what the lockfile says, and checks that the worktree shares
Nx's cache. It never overwrites a file, so you can run it again.

${helpSections(WORKTREE_COMMANDS['worktree setup'])}`,
  'worktree list': `${intro(WORKTREE_COMMANDS['worktree list'])}

It only reads.

${helpSections(WORKTREE_COMMANDS['worktree list'])}`,
  'worktree remove': `${intro(WORKTREE_COMMANDS['worktree remove'])}

It stops the worktree's Nx daemon, and deletes the worktree and what the daemon
left outside of it. Nothing changes without --yes.

${REFUSES}

${helpSections(WORKTREE_COMMANDS['worktree remove'])}`,
  'worktree prune': `${intro(WORKTREE_COMMANDS['worktree prune'])}

Give --merged, --older-than or both. With both, a worktree has to match both.
Nothing changes without --yes.

${REFUSES}

${helpSections(WORKTREE_COMMANDS['worktree prune'])}`,
} as const satisfies Record<keyof typeof WORKTREE_COMMANDS, string>;
