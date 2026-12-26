/*
 * Doctor's PHP and Laravel checks. They ship with @megamono/nx-laravel, and
 * @megamono/plugin keeps them for repositories without that plugin. Edit them
 * only in packages/plugin/src/lib/doctor-check-php.ts, then run
 * `node tools/sync-shared-files.mjs`.
 */
import { posix } from 'node:path';
import {
  brokenTool,
  plainVersion,
  shellPath,
  versionIn,
  type DoctorCheck,
  type DoctorContext,
  type DoctorFinding,
  type DoctorFix,
  type DoctorProject,
  type DoctorResult,
} from './doctor-types.js';

/** The versions https://php.new installs, newest first. */
const PHP_VERSIONS = ['8.5', '8.4', '8.3', '8.2'];

/**
 * A Composer constraint as an npm range. They differ in two ways: Composer
 * separates alternatives with one or two bars and joins with a comma, and its
 * `~8.3` allows 8.4.
 */
export function composerRange(constraint: string): string {
  return constraint
    .split(/\|\|?/)
    .map((part) =>
      part
        .replace(/@\w+/g, '')
        .replace(/,/g, ' ')
        .trim()
        .replace(/~\s*(\d+\.\d+)(?![\d.])/g, '^$1'),
    )
    .join(' || ');
}

interface Need {
  readonly project: DoctorProject;
  readonly constraint: string;
  readonly range: string;
}

function readJson(
  context: Pick<DoctorContext, 'read'>,
  path: string,
): Record<string, unknown> {
  try {
    const value: unknown = JSON.parse(context.read(path) ?? '{}');
    return typeof value === 'object' && value !== null
      ? (value as Record<string, unknown>)
      : {};
  } catch {
    // Composer and Nx both report a broken file. This only reads versions.
    return {};
  }
}

function phpNeed(
  context: DoctorContext,
  project: DoctorProject,
): Need | undefined {
  const { require } = readJson(
    context,
    posix.join(project.root, 'composer.json'),
  ) as { require?: { php?: unknown } };
  const constraint = require?.php;
  // Only what a version constraint can contain, because it's printed.
  return typeof constraint === 'string' &&
    /^[\w.\s|,<>=!~^*@-]{1,100}$/.test(constraint)
    ? { project, constraint, range: composerRange(constraint) }
    : undefined;
}

/** From https://herd.laravel.com/docs/macos/technology/php-versions. */
function missingInHerd(version: string): string {
  return `If Herd doesn't have ${version} yet, run this first: herd php:install ${version}`;
}

function installPhp(context: DoctorContext, needs: readonly Need[]): DoctorFix {
  const version = PHP_VERSIONS.find((candidate) =>
    needs.every(({ range }) => context.satisfies(`${candidate}.99`, range)),
  );
  if (!version)
    return {
      commands: [],
      note: `No single PHP version fits every project: ${needs.map(({ project, constraint }) => `${project.name} needs ${constraint}`).join(', ')}.`,
    };
  // It's in Herd/bin on macOS, and in .config\herd\bin on Windows.
  if (/[\\/]herd[\\/]/i.test(context.which('php') ?? ''))
    return {
      commands: [`herd use ${version}`],
      note: missingInHerd(version),
    };
  // From https://laravel.com/docs/installation.
  if (context.platform === 'win32')
    return {
      commands: [
        `Set-ExecutionPolicy Bypass -Scope Process -Force; [System.Net.ServicePointManager]::SecurityProtocol = [System.Net.ServicePointManager]::SecurityProtocol -bor 3072; iex ((New-Object System.Net.WebClient).DownloadString('https://php.new/install/windows/${version}'))`,
      ],
      note: 'Run it in PowerShell as an administrator. It installs PHP and Composer. Then open a new terminal.',
    };
  if (context.platform !== 'darwin' && context.platform !== 'linux')
    return {
      commands: [],
      note: `Install PHP ${version} from https://www.php.net/downloads.php`,
    };
  const system = context.platform === 'darwin' ? 'mac' : 'linux';
  return {
    commands: [
      `/bin/bash -c "$(curl -fsSL https://php.new/install/${system}/${version})"`,
    ],
    note: 'It installs PHP and Composer. Then open a new terminal.',
  };
}

function usesHerd(context: DoctorContext, project: DoctorProject): boolean {
  return (
    readJson(context, posix.join(project.root, 'megamono-laravel.json'))
      .runtime === 'herd' ||
    Object.values(project.targets).some(
      ({ options }) => options?.runtime === 'herd' || options?.tool === 'herd',
    )
  );
}

const PHP_PATTERN = /^PHP (\d+\.\d+\.\d+)/m;
const COMPOSER_PATTERN = /^Composer (?:version )?(\d+\.\d+\.\d+)/m;
/** Without these, Composer runs the plugins that a project has installed. */
const COMPOSER_VERSION = [
  '--version',
  '--no-plugins',
  '--no-scripts',
  '--no-ansi',
  '--no-interaction',
];

function unmetNeeds(
  context: DoctorContext,
  needs: readonly Need[],
  version: string,
): Need[] {
  return needs.filter(({ range }) => !context.satisfies(version, range));
}

async function systemPhp(
  context: DoctorContext,
  projects: readonly DoctorProject[],
): Promise<readonly DoctorFinding[]> {
  const names = projects.map(({ name }) => name);
  const base = { category: 'toolchain' as const, neededBy: names };
  const needs = projects.flatMap((project) => phpNeed(context, project) ?? []);
  const [php, composer] = await Promise.all([
    context.run('php', ['--version']),
    context.run('composer', COMPOSER_VERSION),
  ]);
  if (php.status === 'missing')
    return [
      {
        ...base,
        id: 'php',
        status: 'missing',
        message:
          composer.status === 'missing'
            ? 'PHP and Composer'
            : 'PHP, which Composer needs too',
        fix: installPhp(context, needs),
      },
    ];
  const version =
    php.status === 'ok' ? versionIn(php.output, PHP_PATTERN) : undefined;
  const unmet = version ? unmetNeeds(context, needs, version) : [];
  const phpResult: DoctorResult = !version
    ? brokenTool('php', php, names)
    : unmet.length > 0
      ? {
          ...base,
          id: 'php',
          status: 'wrong-version',
          message: `PHP ${version}, and composer.json asks for ${unmet[0].constraint}`,
          found: version,
          needed: unmet[0].constraint,
          neededBy: unmet.map(({ project }) => project.name),
          fix: installPhp(context, needs),
        }
      : {
          ...base,
          id: 'php',
          status: 'ok',
          message: `PHP ${version}`,
          found: version,
        };
  if (composer.status === 'missing')
    return [
      phpResult,
      {
        ...base,
        id: 'composer',
        status: 'missing',
        message: 'composer',
        fix: {
          commands: [],
          note: 'Install it from https://getcomposer.org/download/',
        },
      },
    ];
  const composerVersion =
    composer.status === 'ok'
      ? versionIn(composer.output, COMPOSER_PATTERN)
      : undefined;
  return [
    phpResult,
    composerVersion
      ? {
          ...base,
          id: 'composer',
          status: 'ok',
          message: `Composer ${composerVersion}`,
          found: composerVersion,
        }
      : brokenTool('composer', composer, names),
  ];
}

/** Herd isolates the site in the current folder. */
function isolate(
  { platform }: DoctorContext,
  { root }: DoctorProject,
  version: string,
): DoctorFix {
  const folder = shellPath(root, platform);
  const command = `herd isolate ${version}`;
  if (!folder)
    return {
      commands: [],
      note: `Run this in the project's folder: ${command}. ${missingInHerd(version)}`,
    };
  return {
    commands:
      platform === 'win32'
        ? [`cd ${folder}`, command]
        : [`(cd ${folder} && ${command})`],
    note: missingInHerd(version),
  };
}

/** Herd can give each site its own PHP, so ask it for every project. */
async function herdPhp(
  context: DoctorContext,
  projects: readonly DoctorProject[],
): Promise<readonly DoctorFinding[]> {
  const names = projects.map(({ name }) => name);
  const base = { category: 'toolchain' as const, neededBy: names };
  if (context.platform !== 'darwin' && context.platform !== 'win32')
    return [
      {
        id: 'herd',
        message:
          'Laravel Herd only runs on macOS and Windows, so it was not checked here. These projects use it',
        neededBy: names,
      },
    ];
  const herd = await context.run('herd', ['--version', '--no-ansi']);
  if (herd.status === 'missing')
    return [
      {
        ...base,
        id: 'herd',
        status: 'missing',
        message: 'Laravel Herd',
        fix: {
          commands: [],
          note: 'Install it from https://herd.laravel.com. It brings PHP and Composer.',
        },
      },
    ];
  const herdVersion =
    herd.status === 'ok'
      ? versionIn(herd.output, /\bHerd (\d+\.\d+(?:\.\d+)?)/)
      : undefined;
  if (!herdVersion) return [brokenTool('herd', herd, names)];
  const versions = await Promise.all(
    projects.map(async (project): Promise<DoctorResult> => {
      const need = phpNeed(context, project);
      const php = await context.run('herd', ['php', '--version'], {
        cwd: project.root,
      });
      const own = {
        ...base,
        id: `php:${project.name}`,
        neededBy: [project.name],
      };
      const version =
        php.status === 'ok' ? versionIn(php.output, PHP_PATTERN) : undefined;
      if (!version)
        return {
          ...brokenTool('herd php', php, [project.name]),
          id: own.id,
        };
      if (!need || context.satisfies(version, need.range))
        return {
          ...own,
          status: 'ok',
          message: `PHP ${version} in Herd`,
          found: version,
        };
      const target = PHP_VERSIONS.find((candidate) =>
        context.satisfies(`${candidate}.99`, need.range),
      );
      return {
        ...own,
        status: 'wrong-version',
        message: `PHP ${version} in Herd, and composer.json asks for ${need.constraint}`,
        found: version,
        needed: need.constraint,
        fix: target
          ? isolate(context, project, target)
          : {
              commands: [],
              note: `Install a PHP version that fits ${need.constraint} in Herd's settings.`,
            },
      };
    }),
  );
  return [
    {
      ...base,
      id: 'herd',
      status: 'ok',
      message: `Herd ${herdVersion}`,
      found: herdVersion,
    },
    ...versions,
  ];
}

export const phpCheck: DoctorCheck = {
  id: 'php',
  platform: 'php',
  manifests: ['composer.json'],
  async run(context, projects) {
    const herd = projects.filter((project) => usesHerd(context, project));
    const system = projects.filter((project) => !herd.includes(project));
    const findings = await Promise.all([
      ...(system.length > 0 ? [systemPhp(context, system)] : []),
      ...(herd.length > 0 ? [herdPhp(context, herd)] : []),
    ]);
    return findings.flat();
  },
};

/** From https://laravel.com/docs/installation. */
function installLaravel({ platform }: DoctorContext): DoctorFix {
  if (!['darwin', 'linux', 'win32'].includes(platform))
    return {
      commands: [],
      note: 'Install it from https://laravel.com/docs/installation',
    };
  return {
    commands: [
      platform === 'win32'
        ? 'powershell -ExecutionPolicy Bypass -c "irm https://laravel.com/install.ps1 | iex"'
        : 'curl -fsSL https://laravel.com/install.sh | sh',
    ],
    note: 'Then open a new terminal. If laravel --version still names something else, see https://laravel.com/docs/installation',
  };
}

/** Laravel's Rust and Go apps need the `laravel` CLI. PHP apps don't. */
function laravelCli(flavor: 'rust' | 'go'): DoctorCheck {
  const plan = (
    context: Pick<DoctorContext, 'read'>,
    { root }: DoctorProject,
  ) => readJson(context, posix.join(root, 'megamono-laravel.json'));
  return {
    id: `laravel-${flavor}`,
    platform: flavor,
    manifests: ['megamono-laravel.json'],
    applies: (project, context) => plan(context, project).flavor === flavor,
    async run(context, projects) {
      const names = projects.map(({ name }) => name);
      const base = {
        category: 'toolchain' as const,
        id: `laravel:${flavor}`,
        neededBy: names,
      };
      const tool = await context.run('laravel', ['--version']);
      if (tool.status === 'missing')
        return [
          {
            ...base,
            status: 'missing',
            message: 'The laravel CLI',
            fix: installLaravel(context),
          },
        ];
      if (tool.status === 'timeout')
        return [{ ...brokenTool('laravel', tool, names), id: base.id }];
      const version = versionIn(
        tool.output,
        /\bLaravel CLI\D{0,20}(\d+\.\d+\.\d+)/i,
      );
      // Herd and the older Composer package have a `laravel` command too.
      if (!version)
        return [
          {
            ...base,
            status: 'wrong-version',
            message:
              'The laravel command here is another program, not the Laravel CLI',
            fix: installLaravel(context),
          },
        ];
      const pinned = projects.flatMap((project) => {
        const { cliVersion } = plan(context, project);
        const wanted = plainVersion(
          typeof cliVersion === 'string' ? cliVersion : undefined,
        );
        return wanted && context.compareVersions(version, wanted) !== 0
          ? [{ wanted, name: project.name }]
          : [];
      });
      if (pinned.length === 0)
        return [
          {
            ...base,
            status: 'ok',
            message: `Laravel CLI ${version}`,
            found: version,
          },
        ];
      const [{ wanted }] = pinned;
      const older = context.compareVersions(version, wanted) < 0;
      return [
        {
          ...base,
          status: older ? 'wrong-version' : 'warning',
          message: older
            ? `Laravel CLI ${version} < ${wanted}`
            : `Laravel CLI ${version} is newer than ${wanted}, which the app was set up with`,
          found: version,
          needed: wanted,
          neededBy: pinned.map(({ name }) => name),
          ...(older ? { fix: installLaravel(context) } : {}),
        },
      ];
    },
  };
}

export const laravelChecks: readonly DoctorCheck[] = [
  laravelCli('rust'),
  laravelCli('go'),
];
