import { DEFAULT_ARTIFACT_MANIFEST } from './artifact-alignment.js';
import { DIAGNOSTICS_COMMANDS } from './artifact-diagnostics.js';
import { CACHE_COMMANDS } from './cache.js';
import { WORKTREE_COMMANDS } from './worktree-help.js';
import type {
  ArgumentDefinition,
  CommandDefinition,
  OptionDefinition,
  OptionEntry,
} from './command-help.js';
import { DOCTOR_COMMAND } from './doctor.js';
import { EXPLAIN_COMMAND } from './explain.js';
import { FEEDBACK_COMMAND } from './feedback.js';

export interface AppTypeChoice {
  readonly name: string;
  readonly message: string;
}

export interface WebStylingChoice {
  readonly name: string;
  readonly message: string;
}

export interface DatabaseAdapterChoice {
  readonly name: string;
  readonly message: string;
}

export const APP_TYPE_CHOICES: readonly AppTypeChoice[] = [
  { name: 'web', message: 'Web — Next.js with selectable router and styling' },
  { name: 'site', message: 'Site — Next marketing surface' },
  { name: 'api', message: 'API — Nest composition root and feature library' },
  { name: 'worker', message: 'Worker — Cloudflare Worker' },
  { name: 'mobile', message: 'Mobile — Expo application' },
  { name: 'desktop', message: 'Desktop — Tauri application' },
  { name: 'apple', message: 'Apple — native SwiftUI application' },
  { name: 'android', message: 'Android — native Kotlin/Compose application' },
  { name: 'extension', message: 'Extension — WXT browser extension' },
];

export const WEB_STYLING_CHOICES: readonly WebStylingChoice[] = [
  { name: 'chakra', message: 'Chakra UI (suggested)' },
  { name: 'emotion', message: 'Emotion' },
  { name: 'tailwind', message: 'Tailwind CSS (also suits shadcn/ui)' },
  { name: 'panda', message: 'Panda CSS (also suits Park UI)' },
  { name: 'stylex', message: 'StyleX' },
  { name: 'css-modules', message: 'CSS Modules' },
  { name: 'inline', message: 'Inline styles (dependency-free fallback)' },
];

export const DATABASE_ADAPTER_CHOICES: readonly DatabaseAdapterChoice[] = [
  { name: 'prisma', message: 'Prisma (recommended)' },
  { name: 'drizzle', message: 'Drizzle' },
];

export const ADD_MODULES = [
  'docs',
  'agents',
  'ci',
  'release',
  'lint',
  'skills',
  'health',
  'inference',
] as const;

export const choiceNames = (choices: readonly { readonly name: string }[]) =>
  choices.map(({ name }) => name);

const PLATFORMS = ['neutral', 'web', 'node', 'mobile', 'worker'];
export const CHECK_PROFILES = ['development', 'migration', 'ci', 'release'];

const DRY_RUN = {
  name: '--dry-run',
  type: 'boolean',
  description: 'Show the plan without writing anything',
} as const satisfies OptionDefinition;

const YES = {
  name: '--yes',
  type: 'boolean',
  description: 'Apply the plan without asking',
} as const satisfies OptionDefinition;

const INTERACTIVE = {
  name: '--interactive',
  type: 'boolean',
  default: true,
  description:
    "Ask about anything that's still open. --interactive=false disables prompts for automation",
} as const satisfies OptionDefinition;

const SERVICE_URL = {
  name: '--service-url',
  type: 'string',
  default: 'https://app.megamono.com',
  value: '<url>',
  description:
    'Select the hosted service. MEGAMONO_SERVICE_URL changes the default',
} as const satisfies OptionDefinition;

const BASELINE = {
  name: '--artifact-manifest',
  type: 'string',
  default: DEFAULT_ARTIFACT_MANIFEST,
  value: '<file>',
  description: 'Baseline to compare with',
} as const satisfies OptionDefinition;

const ARTIFACT_MANIFEST = {
  ...BASELINE,
  description:
    "Stop when installed packages don't match this baseline. Without a default file, nothing is compared",
} as const satisfies OptionDefinition;

const LOCAL_PACKAGES = {
  name: '--local-packages',
  type: 'string',
  default: 'registry',
  choices: ['registry', 'yalc'],
  description: 'Package source for missing local packages',
} as const satisfies OptionDefinition;

const nameArgument = (description: string) =>
  ({
    name: 'name',
    type: 'string',
    required: true,
    description: `${description}. --name can give it instead`,
  }) as const satisfies ArgumentDefinition;

/** For a command that also takes its name as the first argument. */
const NAME = {
  name: '--name',
  type: 'string',
  value: '<name>',
  description: 'Another way to give the name',
} as const satisfies OptionDefinition;

/** The options that only `init` has. The rest go to the plugin's generator. */
export const INIT_ONLY_OPTIONS: readonly OptionEntry[] = [
  {
    name: '--springbar',
    type: 'boolean',
    description: 'Configure Springbar after successful initialization',
  },
  {
    name: '--springbar-candidates',
    type: 'array',
    value: '<names>',
    description: 'Select exact inspected Springbar candidate names',
  },
  {
    name: '--playstack',
    type: 'boolean',
    description: 'Run package-owned Playstack setup after Megamono',
  },
  {
    name: '--playstack-packages',
    type: 'array',
    value: '[<names>]',
    description: 'Select capabilities, or pass capabilities/package names',
  },
  {
    syntax: '--playstack-web=<path|false>\n--playstack-api=<path|false>',
    description: 'Select or suppress adopted application surface paths',
    options: [
      { name: '--playstack-web', type: 'string', value: '<path|false>' },
      { name: '--playstack-api', type: 'string', value: '<path|false>' },
    ],
  },
  LOCAL_PACKAGES,
];

const SURVEY: OptionDefinition = {
  name: '--survey',
  type: 'boolean',
  description: 'Report on the workspace without changing it',
};

const ONLY_MODULES: OptionDefinition = {
  name: '--only',
  type: 'array',
  choices: ADD_MODULES,
  value: '<modules>',
  description: 'Adopt only these modules',
};

/** What `init` and `adopt` both take. */
const ADOPTION_OPTIONS: readonly OptionEntry[] = [
  SURVEY,
  {
    name: '--format',
    type: 'string',
    default: 'markdown',
    choices: ['markdown', 'json'],
    description: 'How to print the survey or the plan',
  },
  {
    name: '--profile',
    type: 'string',
    choices: ['minimal', 'pilot', 'platform', 'full'],
    description: 'Adopt a named set of modules, instead of --only',
  },
  ONLY_MODULES,
  DRY_RUN,
  INTERACTIVE,
  YES,
  {
    name: '--ci',
    type: 'boolean',
    description:
      'Stop when the running Node is vulnerable or past its end of life, instead of warning',
  },
  ...INIT_ONLY_OPTIONS,
];

export const SPRINGBAR_USAGE =
  'megamono add springbar [--springbar-candidates=<names>] [--dry-run|--yes]';

const FEATURE_EXAMPLE = 'megamono add feature billing --app=acme-api';
const APP_EXAMPLES = [
  'megamono add app web',
  'megamono add app api --name=admin-api --interactive=false --yes',
  'megamono add app web --dry-run',
  'megamono add app android --application-id=com.example.app --yes',
];
const PASSES_ON = (what: string) =>
  `${what} failed or refused an option. If it returns another code, you get that one`;
const REFUSED = 'the CLI refused an argument or option before it ran anything';
const COULD_NOT_START =
  "It couldn't start, for example because of uncommitted changes or because the workspace isn't initialized";
const COULD_NOT_START_OR_INSTALL =
  "It couldn't start, for example because of uncommitted changes, or couldn't install the Nx plugins it needs";
const VERIFY_COULD_NOT_START =
  "It couldn't start, for example because installed packages don't match the baseline";
const SERVICE_FAILED =
  "The hosted service refused, or couldn't be reached, or @playstack/client-auth isn't installed";

const LIBRARY_EXAMPLES = [
  'megamono add library browser-auth --platform=web --yes',
  'megamono add library client --publishable --access=public --skip-install --yes',
];
const DATABASE_EXAMPLES = [
  'megamono add database events --adapter=drizzle',
  'megamono add database primary --adapter=prisma --interactive=false --yes',
];
const INTEGRATION_EXAMPLES = [
  'megamono add integration --packages=@playstack/rate-limit --api=apps/api --dry-run',
];
const MODULE_EXAMPLES = ['megamono add docs', 'megamono add ci --dry-run'];
const SPRINGBAR_EXAMPLES = ['megamono add springbar --dry-run'];

const VERIFY_EXAMPLES = {
  runtime: ['megamono verify runtime api --output-path=dist/apps/api'],
  dependencies: ['megamono verify dependencies --check-active-toolchain=false'],
  container: [
    'megamono verify container --dockerfile=apps/api/Dockerfile',
    'megamono verify container --dockerfile=apps/api/Dockerfile --smoke',
  ],
};
const VERIFY_USAGE = {
  runtime: 'megamono verify runtime <project> [options]',
  artifacts: 'megamono verify artifacts [--artifact-manifest=<file>] [--json]',
  dependencies: 'megamono verify dependencies [options]',
  container: 'megamono verify container [options]',
};

const ACCOUNT_USAGE = {
  list: 'megamono account list [--service-url=<url>]',
  use: 'megamono account use [account] [--service-url=<url>]',
};

const definitions = {
  '': {
    summary: 'Organized Nx monorepos for people and agents',
    usage: 'megamono <command> [options]',
    options: [
      {
        name: '--version',
        type: 'boolean',
        description: 'Print the installed CLI version',
      },
      {
        name: '--json',
        type: 'boolean',
        after: '--version',
        description: 'Print version, revision, and build identity',
      },
      { name: '--help', type: 'boolean', description: 'Show this help' },
      {
        name: '--json',
        type: 'boolean',
        after: '--help',
        description: "Print any command's help as JSON",
      },
    ],
  },
  init: {
    summary: 'Adopt Megamono in an existing Nx workspace',
    usage: 'megamono init [generator options]',
    options: ADOPTION_OPTIONS,
    examples: [
      'megamono init --survey',
      'megamono init --profile=pilot --dry-run',
      'megamono init --only=docs,agents --interactive=false --yes',
      'megamono init --playstack --playstack-packages=auth',
      'megamono init --playstack-packages=auth --playstack-web=apps/storefront --playstack-api=apps/gateway',
      'megamono init --playstack --local-packages=yalc',
      'megamono init --springbar --springbar-candidates=api,site --dry-run',
      'megamono init --only=health --ci --yes',
    ],
    exitCodes: [
      {
        code: 0,
        description:
          'It printed the survey or the plan, or adopted what you chose',
      },
      { code: 1, description: PASSES_ON('Nx, a generator or Playstack') },
      {
        code: 2,
        description:
          'The CLI refused an argument or option before it ran anything',
      },
      {
        code: 3,
        description:
          "It couldn't start or finish a step, for example because there's no Nx workspace or @megamono/plugin isn't installed",
      },
      {
        code: 4,
        description:
          'You need to choose a Springbar candidate or a Playstack surface first',
      },
    ],
  },
  adopt: {
    summary: 'Survey first, then selectively adopt with --write',
    usage: 'megamono adopt [generator options]',
    options: [
      ...ADOPTION_OPTIONS,
      {
        name: '--write',
        type: 'boolean',
        description: 'Apply an accepted plan',
      },
      {
        ...ARTIFACT_MANIFEST,
        description:
          "With --write, stop when installed packages don't match this baseline. Without a default file, nothing is compared",
      },
    ],
    examples: [
      'megamono adopt',
      'megamono adopt --survey --format=json',
      'megamono adopt --only=health,inference,lint --dry-run',
      'megamono adopt --only=health,inference,lint --write --yes',
    ],
    exitCodes: [
      {
        code: 0,
        description:
          'It printed the survey or the plan, or adopted what you chose',
      },
      { code: 1, description: PASSES_ON('Nx, a generator or Playstack') },
      {
        code: 2,
        description:
          'The CLI refused an argument or option before it ran anything',
      },
      {
        code: 3,
        description:
          "It couldn't start or finish a step, for example because there's no Nx workspace or installed packages don't match the baseline",
      },
      {
        code: 4,
        description:
          'You need to choose a Springbar candidate or a Playstack surface first',
      },
    ],
  },
  add: {
    summary: 'Add an application, a library, a feature, a database or a module',
    usage: [
      'megamono add app [type] [options]',
      `megamono add library <name> [--platform=${PLATFORMS.join('|')}] [--publishable] [--access=restricted|public] [--skip-install] [--dry-run|--yes]`,
      'megamono add feature <name> [--app=<project>] [--scope=<scope>] [--with=ui,data] [--no-docs] [--dry-run]',
      'megamono add database [name] [options]',
      'megamono add integration --packages=<names> [options]',
      SPRINGBAR_USAGE,
      'megamono add <module> [options]',
    ].join('\n'),
    examples: [
      ...APP_EXAMPLES,
      ...LIBRARY_EXAMPLES,
      FEATURE_EXAMPLE,
      ...DATABASE_EXAMPLES,
      ...INTEGRATION_EXAMPLES,
      ...MODULE_EXAMPLES,
      ...SPRINGBAR_EXAMPLES,
    ],
  },
  'add app': {
    summary: 'Add a convention-aligned application',
    usage: 'megamono add app [type] [options]',
    arguments: [
      {
        name: 'type',
        type: 'string',
        choices: choiceNames(APP_TYPE_CHOICES),
        description:
          "Kind of application. Without it, you're asked to choose one",
      },
    ],
    options: [
      {
        name: '--name',
        type: 'string',
        value: '<name>',
        description: 'Name the application. Defaults to its type',
      },
      {
        name: '--styling',
        type: 'string',
        choices: ['auto', ...choiceNames(WEB_STYLING_CHOICES)],
        description: 'Style a web or site application with this',
      },
      {
        name: '--router',
        type: 'string',
        default: 'pages',
        choices: ['pages', 'app'],
        description: 'Next.js router, for web and site applications',
      },
      {
        name: '--display-name',
        type: 'string',
        value: '<product-name>',
        description: 'Product name of an Android application or an extension',
      },
      {
        name: '--application-id',
        type: 'string',
        value: '<reverse-DNS-id>',
        description: 'Reverse-DNS ID of an Android application',
      },
      {
        name: '--apple-platforms',
        type: 'array',
        default: 'macos',
        choices: ['ios', 'ipados', 'macos', 'watchos', 'tvos', 'visionos'],
        value: '<platforms>',
        description: 'Platforms of an Apple application',
      },
      {
        name: '--apple-target-layout',
        type: 'string',
        choices: ['multiplatform', 'separate'],
        description:
          'Share one Apple target between platforms, or give each its own. watchOS always has its own',
      },
      {
        name: '--apple-project-name',
        type: 'string',
        value: '<name>',
        description: 'Name of the native Apple project, targets and schemes',
      },
      {
        name: '--apple-device-family',
        type: 'string',
        choices: ['universal', 'iphone', 'ipad'],
        description: 'iOS devices an Apple application runs on',
      },
      {
        name: '--manifest-version',
        type: 'number',
        choices: [2, 3],
        description: 'Manifest version of an extension',
      },
      {
        name: '--content-script-matches',
        type: 'array',
        value: '<patterns>',
        description:
          'Pages where an extension runs a script. Without it, the extension only runs in the background',
      },
      LOCAL_PACKAGES,
      {
        name: '--skip-install',
        type: 'boolean',
        description:
          "Don't install anything. The plugins that the application needs have to be there",
      },
      DRY_RUN,
      INTERACTIVE,
      YES,
    ],
    examples: APP_EXAMPLES,
    exitCodes: [
      {
        code: 0,
        description:
          'It showed the plan or added the application, or you said no',
      },
      { code: 1, description: PASSES_ON('Nx or the generator') },
      { code: 2, description: `The type isn't valid, or ${REFUSED}` },
      {
        code: 3,
        description:
          "It couldn't start, for example because of uncommitted changes, or couldn't install what the application needs",
      },
      {
        code: 4,
        description: 'It needs a type, or a yes, and has nobody to ask',
      },
    ],
  },
  'add library': {
    summary: 'Add a shared library',
    usage: 'megamono add library <name> [options]',
    arguments: [nameArgument('Name of the library')],
    options: [
      NAME,
      {
        name: '--platform',
        type: 'string',
        default: 'neutral',
        choices: PLATFORMS,
        description: 'Where the library runs. neutral means anywhere',
      },
      {
        name: '--publishable',
        type: 'boolean',
        description:
          'Create a package to publish in packages/, instead of an internal library in libs/',
      },
      {
        name: '--access',
        type: 'string',
        choices: ['restricted', 'public'],
        description:
          'Registry access of a publishable library. It gets restricted without this',
      },
      {
        name: '--skip-install',
        type: 'boolean',
        description: "Don't install any packages, before or afterwards",
      },
      DRY_RUN,
      {
        ...YES,
        description:
          'Apply the plan, and first install the Nx plugins it lists. Without it, the plan is only shown',
      },
    ],
    examples: LIBRARY_EXAMPLES,
    exitCodes: [
      { code: 0, description: 'It showed the plan or added the library' },
      { code: 1, description: PASSES_ON('Nx or the generator') },
      { code: 2, description: `The name is missing, or ${REFUSED}` },
      { code: 3, description: COULD_NOT_START_OR_INSTALL },
    ],
  },
  'add feature': {
    summary: 'Add a library with its spec and plan, already linked',
    usage: 'megamono add feature <name> [--app=<project>] [options]',
    arguments: [nameArgument('Name of the feature')],
    options: [
      NAME,
      {
        name: '--app',
        type: 'string',
        value: '<project>',
        description:
          "The app that will use it. Sets the scope, the platform and the spec's projects",
      },
      {
        name: '--scope',
        type: 'string',
        value: '<scope>',
        description: "Use this scope instead of the app's",
      },
      {
        name: '--platform',
        type: 'string',
        choices: PLATFORMS,
        description: "Use this platform instead of the app's",
      },
      {
        name: '--with',
        type: 'array',
        choices: ['ui', 'data'],
        value: 'ui,data',
        description: 'Also create a ui library, a data library or both',
      },
      {
        name: '--no-docs',
        type: 'boolean',
        description: 'Create only the libraries',
      },
      {
        name: '--title',
        type: 'string',
        value: '<title>',
        description: "The spec's title. Defaults to the name in sentence case",
      },
      {
        name: '--skip-install',
        type: 'boolean',
        description: "Don't install any packages, before or afterwards",
      },
      {
        name: '--dry-run',
        type: 'boolean',
        description:
          'List every file, or the packages to install first, without writing anything',
      },
    ],
    examples: [
      `${FEATURE_EXAMPLE} --dry-run`,
      FEATURE_EXAMPLE,
      'megamono add feature checkout --app=acme-web --with=ui,data --title="Checkout and refunds"',
      'megamono add feature search --scope=shared --platform=neutral',
    ],
    exitCodes: [
      { code: 0, description: 'It showed the plan or added the feature' },
      { code: 1, description: PASSES_ON('Nx or the generator') },
      { code: 2, description: `The name is missing, or ${REFUSED}` },
      { code: 3, description: COULD_NOT_START_OR_INSTALL },
    ],
  },
  'add database': {
    summary: 'Add a named Prisma or Drizzle database project',
    usage: 'megamono add database [name] [options]',
    arguments: [
      {
        name: 'name',
        type: 'string',
        description: "Name of the database. Without it, you're asked for one",
      },
    ],
    options: [
      {
        name: '--buildable',
        type: 'boolean',
        description:
          'Fresh Prisma 7 ESM client library: generate then compile. Existing client configurations are never converted',
      },
      {
        name: '--adapter',
        type: 'string',
        choices: choiceNames(DATABASE_ADAPTER_CHOICES),
        description: 'Select the database toolkit',
      },
      {
        name: '--directory',
        type: 'string',
        value: '<path>',
        description: 'Select the Nx project root',
      },
      {
        name: '--project',
        type: 'string',
        value: '<name>',
        description: 'Select the Nx project name',
      },
      {
        name: '--schema',
        type: 'string',
        value: '<path>',
        description: 'Adopt an existing Prisma schema entry',
      },
      {
        name: '--relocate',
        type: 'boolean',
        description: 'Move the existing Prisma schema into the context project',
      },
      {
        name: '--client-output',
        type: 'string',
        value: '<path>',
        description: 'Explicitly relocate generated client output too',
      },
      {
        name: '--target',
        type: 'string',
        value: '<path>',
        description: 'Select the complete Playstack artifact target',
      },
      {
        name: '--scope',
        type: 'string',
        value: '<scope>',
        description: 'Select the package and tag scope',
      },
      {
        name: '--dry-run',
        type: 'boolean',
        description: 'Preview without mutation',
      },
      INTERACTIVE,
      {
        name: '--yes',
        type: 'boolean',
        description: 'Confirm a fully resolved non-interactive plan',
      },
    ],
    examples: DATABASE_EXAMPLES,
    exitCodes: [
      { code: 0, description: 'It showed the plan or added the database' },
      { code: 1, description: PASSES_ON('Nx or the generator') },
      { code: 2, description: `The name isn't valid, or ${REFUSED}` },
      { code: 3, description: COULD_NOT_START },
      {
        code: 4,
        description: 'It needs a name or an adapter, and has nobody to ask',
      },
    ],
  },
  'add integration': {
    summary: 'Materialize package-authored Playstack wiring',
    usage: 'megamono add integration --packages=<names> [options]',
    options: [
      {
        name: '--packages',
        type: 'array',
        required: true,
        value: '<names>',
        description: 'Installed @playstack packages to connect',
      },
      {
        syntax: '--web|--api|--worker|--portable=<root>',
        description: 'Map package-authored surfaces to reviewed Nx roots',
        options: [
          { name: '--web', type: 'string', value: '<root>' },
          { name: '--api', type: 'string', value: '<root>' },
          { name: '--worker', type: 'string', value: '<root>' },
          { name: '--portable', type: 'string', value: '<root>' },
        ],
      },
      {
        name: '--adapters',
        type: 'array',
        value: '<names>',
        description: 'Resolve adapter:<name> conditions',
      },
      {
        name: '--persistence',
        type: 'string',
        choices: ['package', 'application'],
        description: 'Select database artifact ownership',
      },
      {
        name: '--adoption-mode',
        type: 'string',
        choices: ['fresh', 'compare', 'shadow', 'cutover'],
        description: 'Record the migration phase',
      },
      {
        name: '--conditions',
        type: 'string',
        value: '<json>',
        description: 'Resolve package-authored contextual conditions',
      },
      {
        name: '--decisions',
        type: 'string',
        value: '<json>',
        description: 'Resolve required package-authored decisions',
      },
      {
        name: '--equivalences',
        type: 'string',
        value: '<json>',
        description:
          'Map requirements and templates to reviewed existing wiring',
      },
      {
        syntax: "--verification='<json>' --verification-project=<Nx name>",
        description: 'Map required test IDs to existing Nx targets',
        options: [
          { name: '--verification', type: 'string', value: '<json>' },
          {
            name: '--verification-project',
            type: 'string',
            value: '<Nx name>',
          },
        ],
      },
      {
        syntax: '--ci-workflow=<path> --ci-job=<name>',
        description:
          'Append verification to an explicitly selected existing job',
        options: [
          { name: '--ci-workflow', type: 'string', value: '<path>' },
          { name: '--ci-job', type: 'string', value: '<name>' },
        ],
      },
      {
        name: '--migration-stages',
        type: 'string',
        value: '<json>',
        description:
          'Record verified compare/shadow/cutover/rollback transitions',
      },
      {
        name: '--composition',
        type: 'string',
        value: '<json>',
        description:
          'Generate a shared Nest library module and optional AppModule connection',
      },
      {
        name: '--dry-run',
        type: 'boolean',
        description: 'Report templates, overlap, and unresolved choices',
      },
      {
        name: '--yes',
        type: 'boolean',
        description: 'Materialize verified templates after review',
      },
      {
        ...ARTIFACT_MANIFEST,
        description:
          "With --yes, stop when installed packages don't match this baseline. Without a default file, nothing is compared",
      },
    ],
    examples: INTEGRATION_EXAMPLES,
    exitCodes: [
      { code: 0, description: 'It showed the plan or added the wiring' },
      { code: 1, description: PASSES_ON('Nx or the generator') },
      {
        code: 2,
        description:
          'The CLI refused an argument or option before it ran anything',
      },
      {
        code: 3,
        description:
          "It couldn't start, for example because of uncommitted changes or installed packages that don't match the baseline",
      },
    ],
  },
  'add springbar': {
    summary: 'Preview or add optional local development configuration',
    usage: SPRINGBAR_USAGE,
    options: [
      {
        name: '--springbar-candidates',
        type: 'array',
        value: '<names>',
        description: 'Select exact inspected Springbar candidate names',
      },
      {
        ...DRY_RUN,
        description: 'Only inspect, which is also what it does without --yes',
      },
      {
        name: '--yes',
        type: 'boolean',
        description:
          'Apply Springbar-owned configuration without starting services',
      },
    ],
    examples: SPRINGBAR_EXAMPLES,
    exitCodes: [
      {
        code: 0,
        description:
          'It showed the plan or wrote the configuration, or springbar.toml already exists',
      },
      { code: 2, description: "An argument or option isn't valid" },
      {
        code: 3,
        description: "It couldn't start, or Springbar couldn't be reached",
      },
      { code: 4, description: 'You need to choose a candidate first' },
    ],
  },
  'add <module>': {
    summary: 'Add one Megamono module, such as docs or ci',
    usage: 'megamono add <module> [options]',
    arguments: [
      {
        name: 'module',
        type: 'string',
        required: true,
        choices: ADD_MODULES,
        description: 'Module to add',
      },
    ],
    options: [
      {
        ...LOCAL_PACKAGES,
        description:
          'Where to get the packages that inference needs. No other module takes it',
      },
      DRY_RUN,
      INTERACTIVE,
      YES,
    ],
    examples: MODULE_EXAMPLES,
    exitCodes: [
      { code: 0, description: 'It showed the plan or added the module' },
      { code: 1, description: PASSES_ON('Nx or the generator') },
      {
        code: 2,
        description:
          'The CLI refused an argument or option before it ran anything',
      },
      {
        code: 3,
        description:
          "It couldn't start, for example because the workspace isn't initialized",
      },
    ],
  },
  auth: {
    summary: 'Manage optional hosted-service authentication',
    usage: 'megamono auth <login|status|logout> [options]',
  },
  'auth login': {
    summary: 'Sign in to the hosted service in your browser',
    usage: 'megamono auth login [options]',
    options: [
      SERVICE_URL,
      {
        name: '--account',
        type: 'string',
        value: '<id|slug>',
        description: 'Select an account immediately after login',
      },
    ],
    exitCodes: [
      { code: 0, description: "You're signed in" },
      { code: 1, description: SERVICE_FAILED },
      { code: 2, description: "An argument or option isn't valid" },
      {
        code: 4,
        description: 'No account, or more than one, matches --account',
      },
    ],
  },
  'auth status': {
    summary: "Show who's signed in, and the active account",
    usage: 'megamono auth status [options]',
    options: [SERVICE_URL],
    exitCodes: [
      {
        code: 0,
        description: "It printed the status, even if you're not signed in",
      },
      { code: 1, description: SERVICE_FAILED },
      { code: 2, description: "An argument or option isn't valid" },
    ],
  },
  'auth logout': {
    summary: 'Sign out of the hosted service',
    usage: 'megamono auth logout [options]',
    options: [SERVICE_URL],
    exitCodes: [
      { code: 0, description: "You're signed out" },
      { code: 1, description: SERVICE_FAILED },
      { code: 2, description: "An argument or option isn't valid" },
    ],
  },
  account: {
    summary: 'List or switch personal and organization accounts',
    usage: [ACCOUNT_USAGE.list, ACCOUNT_USAGE.use].join('\n'),
  },
  'account list': {
    summary: 'List your accounts, with a star next to the active one',
    usage: ACCOUNT_USAGE.list,
    options: [SERVICE_URL],
    exitCodes: [
      { code: 0, description: 'It printed your accounts' },
      { code: 1, description: SERVICE_FAILED },
      { code: 2, description: "An argument or option isn't valid" },
      { code: 3, description: "You're not signed in" },
    ],
  },
  'account use': {
    summary: 'Switch to another account',
    usage: ACCOUNT_USAGE.use,
    arguments: [
      {
        name: 'account',
        type: 'string',
        description:
          "ID, slug or name of the account. Without it, you're asked to choose one",
      },
    ],
    options: [SERVICE_URL],
    exitCodes: [
      { code: 0, description: 'It switched to the account' },
      { code: 1, description: SERVICE_FAILED },
      { code: 2, description: "An argument or option isn't valid" },
      { code: 3, description: "You're not signed in" },
      {
        code: 4,
        description:
          'No account, or more than one, matches. Without a name, there was nobody to ask',
      },
    ],
  },
  health: {
    summary: 'Run megamono:check, then the five health checks',
    usage: `megamono health [--profile=${CHECK_PROFILES.join('|')}]`,
    options: [
      {
        name: '--profile',
        type: 'string',
        choices: CHECK_PROFILES,
        description:
          'Check package sources with this profile. CI=true selects ci when this is absent',
      },
      {
        name: '--ci',
        type: 'boolean',
        description: 'The same as --profile=ci',
      },
      {
        name: '--json',
        type: 'boolean',
        description:
          "Print only megamono:check's report, as JSON. Everything else goes to stderr",
      },
    ],
    exitCodes: [
      {
        code: 0,
        description:
          'megamono:check passed. The health checks can still have advice',
      },
      { code: 1, description: PASSES_ON('A check') },
      {
        code: 2,
        description: 'It takes no arguments, and --profile needs a value',
      },
      {
        code: 3,
        description:
          "It couldn't start, for example because @megamono/plugin isn't installed or is too old for --json",
      },
    ],
  },
  tidy: {
    summary: 'Show how to fix what health finds; --yes applies safe fixes',
    usage: 'megamono tidy [options]',
    options: [
      {
        name: '--yes',
        type: 'boolean',
        description: 'Apply the safe fixes, then run the checks again',
      },
      {
        name: '--only',
        type: 'array',
        choices: [
          'agents',
          'cache',
          'docs',
          'managed',
          'reports',
          'tags',
          'worktrees',
        ],
        value: '<groups>',
        description:
          'Limit it to agents, cache, docs, managed, reports, tags, or worktrees',
      },
      {
        name: '--allow-dirty',
        type: 'boolean',
        description:
          'Apply the fixes even with uncommitted changes. They end up in the same diff as your own work, so undoing them takes more care. Files with changes of their own are left alone',
      },
      {
        name: '--dry-run',
        type: 'boolean',
        description: 'With --yes, list the file changes without writing them',
      },
      {
        name: '--profile',
        type: 'string',
        choices: CHECK_PROFILES,
        description: 'Use this profile. migration leaves every tag to you',
      },
      {
        name: '--json',
        type: 'boolean',
        description: 'Print only the plan, as JSON',
      },
    ],
    exitCodes: [
      {
        code: 0,
        description: 'The plan is complete, or every safe fix was applied',
      },
      {
        code: 1,
        description:
          'A check, a fix, or the second run of the checks failed. If Nx returns another code, you get that one',
      },
      { code: 2, description: "An argument or option isn't valid" },
      {
        code: 3,
        description:
          "Tidy didn't start or didn't apply anything, for example because of uncommitted changes",
      },
    ],
    examples: ['megamono tidy', 'megamono tidy --yes --only=docs,tags'],
  },
  doctor: DOCTOR_COMMAND,
  explain: EXPLAIN_COMMAND,
  ...WORKTREE_COMMANDS,
  ...CACHE_COMMANDS,
  verify: {
    summary: 'Verify runtime, dependency, or container portability',
    usage: Object.values(VERIFY_USAGE).join('\n'),
    examples: Object.values(VERIFY_EXAMPLES).flat(),
  },
  'verify runtime': {
    summary: 'Check that a built project declares the packages it needs to run',
    usage: VERIFY_USAGE.runtime,
    examples: VERIFY_EXAMPLES.runtime,
    arguments: [
      {
        name: 'project',
        type: 'string',
        required: true,
        description: 'Project to check',
      },
    ],
    options: [
      {
        name: '--output-path',
        type: 'string',
        value: '<path>',
        description:
          'Folder with the built output. Defaults to the output of the build target',
      },
      {
        name: '--webpack-evidence',
        type: 'string',
        value: '<file>',
        description: 'File with the Webpack chunk evidence from the build',
      },
      ARTIFACT_MANIFEST,
    ],
    exitCodes: [
      { code: 0, description: 'The project declares what it uses' },
      { code: 1, description: PASSES_ON('The check') },
      {
        code: 2,
        description:
          "You didn't name a project, you added another word before the options, or --artifact-manifest has no value",
      },
      { code: 3, description: VERIFY_COULD_NOT_START },
    ],
  },
  'verify artifacts': {
    summary: 'Compare installed packages with a reviewed baseline',
    usage: VERIFY_USAGE.artifacts,
    options: [
      BASELINE,
      {
        name: '--json',
        type: 'boolean',
        description: 'Print the result as JSON',
      },
    ],
    exitCodes: [
      { code: 0, description: 'Every package matches' },
      {
        code: 1,
        description:
          "A package doesn't match or couldn't be verified, or there's no baseline",
      },
      { code: 2, description: "An argument or option isn't valid" },
      { code: 3, description: "There's no Nx workspace here" },
    ],
  },
  'verify dependencies': {
    summary:
      'Check package-manager pins, workspace membership and the packages that scripts use',
    usage: VERIFY_USAGE.dependencies,
    options: [
      {
        name: '--check-active-toolchain',
        type: 'boolean',
        default: true,
        description:
          'Compare the running Node and package manager with what the repository requires. --check-active-toolchain=false skips it',
      },
      ARTIFACT_MANIFEST,
    ],
    examples: VERIFY_EXAMPLES.dependencies,
    exitCodes: [
      { code: 0, description: 'Nothing needs fixing' },
      { code: 1, description: PASSES_ON('The check') },
      {
        code: 2,
        description:
          'It takes no arguments, and --artifact-manifest needs a value',
      },
      { code: 3, description: VERIFY_COULD_NOT_START },
    ],
  },
  'verify container': {
    summary: "Check a Dockerfile's dependency inputs",
    usage: VERIFY_USAGE.container,
    options: [
      {
        name: '--dockerfile',
        type: 'string',
        default: 'Dockerfile',
        value: '<path>',
        description: 'Dockerfile to check',
      },
      {
        name: '--smoke',
        type: 'boolean',
        description: 'Also run docker build',
      },
      ARTIFACT_MANIFEST,
    ],
    examples: VERIFY_EXAMPLES.container,
    exitCodes: [
      { code: 0, description: 'Nothing needs fixing' },
      { code: 1, description: PASSES_ON('The check') },
      {
        code: 2,
        description:
          'It takes no arguments, and --artifact-manifest needs a value',
      },
      { code: 3, description: VERIFY_COULD_NOT_START },
    ],
  },
  ...DIAGNOSTICS_COMMANDS,
  feedback: FEEDBACK_COMMAND,
  generate: {
    summary: 'Run an available local Megamono generator',
    usage: 'megamono generate <name> [generator options]',
    arguments: [
      {
        name: 'name',
        type: 'string',
        required: true,
        description:
          'Generator to run. It gets everything that you type after its name',
      },
    ],
    exitCodes: [
      { code: 0, description: 'The generator finished' },
      { code: 1, description: PASSES_ON('Nx or the generator') },
      { code: 2, description: 'The name is missing' },
      {
        code: 3,
        description:
          "It couldn't start, for example because no generator has that name",
      },
    ],
  },
  help: {
    summary: 'Show help for a command',
    usage: 'megamono help [command] [--json]',
    arguments: [
      {
        name: 'command',
        type: 'string',
        description:
          'Command to show help for, such as tidy or add app. Without it, you get the overview',
      },
    ],
    options: [
      {
        name: '--json',
        type: 'boolean',
        description: 'Print the help as JSON',
      },
    ],
    exitCodes: [
      { code: 0, description: 'It printed the help' },
      { code: 2, description: "The command doesn't exist" },
    ],
  },
} as const satisfies Readonly<Record<string, CommandDefinition>>;

export type CommandPath = keyof typeof definitions;
type TopLevel<Path> = Path extends `${string} ${string}` | '' ? never : Path;
type Below<Path, Parent extends string> = Path extends `${Parent} ${infer Name}`
  ? Name
  : never;

export type CommandName = TopLevel<CommandPath>;
export type SubcommandName<Parent extends string> = Below<CommandPath, Parent>;

/** Every command that has help, by the words after `megamono`. */
export const COMMANDS: Readonly<Record<CommandPath, CommandDefinition>> =
  definitions;

const isPath = (path: string): path is CommandPath =>
  Object.hasOwn(definitions, path);

/**
 * The command that a word names. Dispatch on this and not on the word itself:
 * then a command without a definition above doesn't compile.
 */
export const commandName = (word: string): CommandName | undefined =>
  word && !word.includes(' ') && isPath(word)
    ? (word as CommandName)
    : undefined;

/** The same, for a word after a command such as `auth`. */
export const subcommandName = <Parent extends CommandName>(
  parent: Parent,
  word: string | undefined,
): SubcommandName<Parent> | undefined =>
  word && isPath(`${parent} ${word}`)
    ? (word as SubcommandName<Parent>)
    : undefined;
