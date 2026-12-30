import { ARTIFACT_HELP, DIAGNOSTICS_HELP } from './artifact-diagnostics.js';
import { CACHE_HELP_PAGES } from './cache.js';
import { WORKTREE_HELP_PAGES } from './worktree-help.js';
import {
  commandRow,
  commandsSection,
  exampleRows,
  helpRows,
  helpSections,
  optionRows,
  paragraph,
  pathsBelow,
  type CommandDefinition,
} from './command-help.js';
import {
  ADD_MODULES,
  APP_TYPE_CHOICES,
  choiceNames,
  COMMANDS,
  DATABASE_ADAPTER_CHOICES,
  INIT_ONLY_OPTIONS,
  WEB_STYLING_CHOICES,
  type CommandPath,
} from './commands.js';
import { DOCTOR_HELP } from './doctor.js';
import { EXPLAIN_HELP } from './explain.js';
import { FEEDBACK_HELP } from './feedback.js';

const GENERATOR_HELP = (name: string) =>
  `For everything the generator takes, run this in the repository:
nx generate @megamono/plugin:${name} --help`;
const TARGET_HELP = (name: string) =>
  `For everything megamono:${name} takes, run this in the repository:
nx run megamono:${name} --help`;

/** Later lines of a usage line up under the first. */
const usage = ({ usage }: CommandDefinition) =>
  `Usage: ${usage.replaceAll('\n', '\n       ')}`;

const intro = (command: CommandDefinition) =>
  `${usage(command)}\n\n${paragraph(`${command.summary}.`)}`;

/** Help for a command that has no more to say than its facts. */
const page = (command: CommandDefinition, notes?: string) =>
  [intro(command), ...(notes ? [notes] : []), helpSections(command)].join(
    '\n\n',
  );

const {
  '': root,
  init,
  adopt,
  add,
  'add app': app,
  'add <module>': addModule,
  'add feature': feature,
  'add database': database,
  'add integration': integration,
  'add springbar': springbar,
  auth,
  'auth login': login,
  account,
  health,
  tidy,
  verify,
} = COMMANDS;

/** `add` has the most to find, so its commands are on the first page too. */
const overview = pathsBelow('', COMMANDS).flatMap((path) => {
  const below = pathsBelow(path, COMMANDS);
  if (path === 'add')
    return [path, ...below].map((command) => commandRow(command, COMMANDS));
  const [left, summary] = commandRow(path, COMMANDS);
  const names = below.map((command) => command.slice(path.length + 1));
  return [[`${left} ${names.join('|')}`.trimEnd(), summary] as const];
});

export const HELP = `${intro(root)}

Commands:
${helpRows(overview, undefined, Infinity)}

Global options:
${optionRows(root.options)}

Init-only options:
${optionRows(INIT_ONLY_OPTIONS, { facts: false })}

All other init options are forwarded to @megamono/plugin:workspace-init.`;

export const AUTH_HELP = `${intro(auth)}

${commandsSection('auth', COMMANDS)}

Options of auth login:
${optionRows(login.options)}

Login opens a browser, uses S256 PKCE with a loopback callback, and stores
rotating credentials in the user configuration directory. Repository commands
continue to work without a hosted login.

Each command has its own help, with its options and exit codes:
megamono auth login --help`;

export const ACCOUNT_HELP = `${intro(account)}

${commandsSection('account', COMMANDS)}

Account membership is user-scoped. Switching replaces the current bearer
session so later hosted operations are isolated to the selected personal or
organization account.

Each command has its own help, with its options and exit codes:
megamono account list --help`;

export const ADD_HELP = `${intro(add)}

${commandsSection('add', COMMANDS)}

Examples:
${exampleRows(add.examples)}

Application types: ${choiceNames(APP_TYPE_CHOICES).join(', ')}
Web styling: ${choiceNames(WEB_STYLING_CHOICES).join(', ')}
Next.js router: --router=pages|app (web/site only; default pages)
Android options: --display-name=<product-name> --application-id=<reverse-DNS-id>
  Defaults to apps/android; --name selects apps/<name>. JDK 17 and Android SDK 36 required to build.
Apple options: --apple-platforms=ios,macos --apple-target-layout=multiplatform|separate
  --apple-project-name=Indie (native project, targets and schemes)
  --apple-device-family=universal|iphone|ipad (apple only)
Extension options: --display-name=<product-name> --manifest-version=2|3
  --content-script-matches=<patterns> explicitly opts into page access.
  Omit for a background-only extension with no permissions.
Database adapters: ${choiceNames(DATABASE_ADAPTER_CHOICES).join(', ')}
Modules: ${ADD_MODULES.join(', ')}

Integration options:
${optionRows(
  // --packages is in the usage above.
  integration.options?.filter(
    (entry) => !('name' in entry && entry.name === '--packages'),
  ),
)}

Add commands require an initialized workspace with local nx and @megamono/plugin.

Each command has its own help, with its options and exit codes:
megamono add app --help`;

export const DATABASE_HELP = `${intro(database)}

${helpSections({ ...database, exitCodes: undefined, examples: undefined })}

Fresh projects default to libs/<adapter>/<name>. Existing Prisma layouts are adopted in place unless an explicit relocation operation is requested.

${helpSections({ ...database, arguments: undefined, options: undefined })}`;

export const FEATURE_HELP = `${intro(feature)}

The spec lists the library and the app, the plan points to the spec, and the
library's README points to both. It never edits the app: the plan names the
import to add.

${helpSections({ ...feature, exitCodes: undefined, examples: undefined })}

Without --app, pass both --scope and --platform. That's for a feature that
several apps will use, and its spec lists only the libraries.

If the repository doesn't have @nx/js or @nx/eslint, it installs them first, in
the version of your Nx. --dry-run lists them.

It writes without asking, so it needs a branch of your own with nothing
uncommitted. If a library, the spec or the plan already exists, or a file is in the
way, it says so and writes nothing.

${helpSections({ ...feature, arguments: undefined, options: undefined })}`;

export const SPRINGBAR_HELP = `${intro(springbar)}

Defaults to inspection only. --yes applies Springbar-owned configuration without starting services. Existing springbar.toml is preserved.

${helpSections(springbar)}`;

export const INIT_HELP = `${intro(init)}

Examples:
${exampleRows(init.examples)}

--ci stops when the running Node is vulnerable or past its end of life. Without
it, init warns.
The workspace must contain local Nx. A read-only survey uses the local plugin
when present, or stages a matching plugin in a disposable directory from the
selected registry/Yalc source. Mutation still requires a local plugin.
--springbar opts into Springbar-owned configuration after successful init.
--springbar-candidates selects exact names from Springbar inspection. Surveys
and dry runs inspect only; existing springbar.toml is never overwritten.
Springbar diagnostics go to stderr so survey JSON stdout remains pure.

${GENERATOR_HELP('workspace-init')}

${helpSections({ ...init, examples: undefined })}`;

export const ADOPT_HELP = `${intro(adopt)}

Examples:
${exampleRows(adopt.examples)}

Adopt is the mature-workspace entry point. It defaults to a read-only survey.
Pass --dry-run for an operation plan or --write to apply an accepted plan. All
workspace-init options are supported.

${GENERATOR_HELP('workspace-init')}

${helpSections({ ...adopt, examples: undefined })}`;

export const HEALTH_HELP = `${intro(health)}

The health checks are dependency alignment, spec drift, stale plans, orphaned
libraries, and integration template drift. They run even when megamono:check
fails, and the exit code is the worse of the two. Health findings are advice, so
they don't fail the command on their own.
CI=true selects the ci package-source profile when an explicit profile is absent.

To fix what they find, run megamono tidy.

${TARGET_HELP('check')}

${helpSections(health)}`;

export const TIDY_HELP = `${intro(tidy)}

The plan says what tidy can fix safely, and what needs you to decide. It changes
nothing without --yes.

${helpSections(tidy)}`;

export const VERIFY_HELP = `${intro(verify)}

${commandsSection('verify', COMMANDS)}

Examples:
${exampleRows(verify.examples)}

Qualification commands check .megamono/qualification-artifacts.json when present.
Use --artifact-manifest=<file> to select a different explicit baseline. Drift or
unverifiable selections stop verification; no dependencies are installed.

Verification is read-only unless container --smoke is explicitly requested.

Each command has its own help, with its options and exit codes:
megamono verify container --help`;

export function generateHelp(name = '<name>'): string {
  return page(
    COMMANDS.generate,
    GENERATOR_HELP(/^[a-z][\w-]*$/.test(name) ? name : '<name>'),
  );
}

/** What `megamono <command> --help` prints. */
export const HELP_PAGES: Readonly<Record<CommandPath, string>> = {
  '': HELP,
  init: INIT_HELP,
  adopt: ADOPT_HELP,
  add: ADD_HELP,
  'add app': page(
    app,
    `An Android application goes in apps/android, and --name selects apps/<name>. To
build it, you need JDK 17 and Android SDK 36.

Without --yes, it asks before it writes. It needs a branch of your own with
nothing uncommitted.

${GENERATOR_HELP('app')}`,
  ),
  'add library': page(COMMANDS['add library'], GENERATOR_HELP('library')),
  'add feature': FEATURE_HELP,
  'add database': DATABASE_HELP,
  'add integration': page(integration, GENERATOR_HELP('playstack-integrate')),
  'add springbar': SPRINGBAR_HELP,
  'add <module>': page(addModule, GENERATOR_HELP('workspace-init')),
  auth: AUTH_HELP,
  'auth login': page(login),
  'auth status': page(COMMANDS['auth status']),
  'auth logout': page(COMMANDS['auth logout']),
  account: ACCOUNT_HELP,
  'account list': page(COMMANDS['account list']),
  'account use': page(COMMANDS['account use']),
  health: HEALTH_HELP,
  tidy: TIDY_HELP,
  doctor: DOCTOR_HELP,
  explain: EXPLAIN_HELP,
  ...WORKTREE_HELP_PAGES,
  ...CACHE_HELP_PAGES,
  verify: VERIFY_HELP,
  'verify runtime': page(
    COMMANDS['verify runtime'],
    `It looks at what you've already built. It builds nothing.

${TARGET_HELP('verify-runtime')}`,
  ),
  'verify artifacts': page(COMMANDS['verify artifacts']),
  'verify dependencies': page(
    COMMANDS['verify dependencies'],
    TARGET_HELP('verify-dependencies'),
  ),
  'verify container': page(
    COMMANDS['verify container'],
    `It only reads, unless you pass --smoke.

${TARGET_HELP('verify-container')}`,
  ),
  diagnostics: DIAGNOSTICS_HELP,
  'diagnostics packages': ARTIFACT_HELP,
  feedback: FEEDBACK_HELP,
  generate: generateHelp(),
  help: page(
    COMMANDS.help,
    'Without a command, it prints the same as megamono --help.',
  ),
};
