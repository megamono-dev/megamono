import { helpSections, type CommandDefinition } from './command-help.js';

const FORMATS = ['text', 'md', 'json'] as const;
type ExplainFormat = (typeof FORMATS)[number];

export const EXPLAIN_COMMAND = {
  summary: 'Say what a project is, what it uses and what uses it',
  usage: 'megamono explain [project] [options]',
  arguments: [
    {
      name: 'project',
      type: 'string',
      description:
        'Project to describe. Without it, you get the whole workspace',
    },
  ],
  options: [
    {
      name: '--format',
      type: 'string',
      choices: FORMATS,
      default: 'text',
      description: 'How to print it. md is Markdown, with links to the files',
    },
    {
      name: '--json',
      type: 'boolean',
      description: 'The same as --format=json',
    },
  ],
  exitCodes: [
    {
      code: 0,
      description:
        'It printed the answer, even an incomplete one or one with findings',
    },
    { code: 1, description: "Nx couldn't make the project graph" },
    {
      code: 2,
      description:
        "An argument or option isn't valid, or there's no such project",
    },
    {
      code: 3,
      description:
        "Explain couldn't start, for example because there's no megamono.json",
    },
  ],
  examples: [
    'megamono explain',
    'megamono explain acme-api',
    'megamono explain acme-api --format=md',
  ],
} as const satisfies CommandDefinition;

export const EXPLAIN_HELP = `Usage: ${EXPLAIN_COMMAND.usage}

${EXPLAIN_COMMAND.summary}.

Without a project, it describes the whole workspace. The answer comes from the
Nx project graph, megamono.json, the docs and the last saved health report.

It only reads. It changes no files and doesn't use the network. It never runs
health or your tasks, and it never prints an env value. To make the graph, Nx
loads its plugins, and they can run config files such as vite.config.ts.

${helpSections(EXPLAIN_COMMAND)}`;

export interface ExplainArguments {
  readonly format: ExplainFormat;
  readonly project?: string;
}

/** The project and the format, or what's wrong with them. */
export function explainArguments(
  args: readonly string[],
): ExplainArguments | { readonly invalid: string } {
  let project: string | undefined;
  let format: ExplainFormat | undefined;
  let json = false;
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index];
    if (argument === '--json') json = true;
    else if (argument === '--format' || argument.startsWith('--format=')) {
      const value =
        argument === '--format'
          ? args[++index]
          : argument.slice('--format='.length);
      const selected = FORMATS.find((candidate) => candidate === value);
      if (!selected)
        return { invalid: `--format takes ${FORMATS.join(', ')}.` };
      if (format !== undefined)
        return { invalid: '--format can only be given once.' };
      format = selected;
    } else if (!argument || argument.startsWith('-'))
      return {
        invalid: `megamono explain doesn't take ${argument || 'an empty name'}.`,
      };
    else if (project !== undefined)
      return { invalid: 'megamono explain takes one project.' };
    else project = argument;
  }
  if (json && format !== undefined && format !== 'json')
    return { invalid: `Use either --json or --format=${format}.` };
  return {
    format: json ? 'json' : (format ?? 'text'),
    ...(project === undefined ? {} : { project }),
  };
}

/** Whether to answer in JSON even when another option isn't valid. */
export function asksForJson(args: readonly string[]): boolean {
  return args.some(
    (argument, index) =>
      argument === '--json' ||
      argument === '--format=json' ||
      (argument === '--format' && args[index + 1] === 'json'),
  );
}

/** Matches explain-report.schema.json in the plugin, which prints the rest. */
export function explainFailure(
  code: 'invalid-options' | 'preflight',
  message: string,
): string {
  return JSON.stringify(
    {
      schemaVersion: 1,
      type: 'megamono.explain',
      status: 'failed',
      error: { code, message },
    },
    null,
    2,
  );
}
