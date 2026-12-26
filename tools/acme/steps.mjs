import { cp, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join, relative } from 'node:path';

const appCode = join(import.meta.dirname, 'app');

/**
 * How acme is made, in order. Each step runs in the workspace and is committed
 * before the next one, because Megamono's generators ask for a clean Git tree.
 *
 * To extend the example, add a step before `app-code`, put any code it needs
 * in app/, and update expected-graph.json. Use a generator wherever there is
 * one. If a generator gets something wrong, fix the generator, not its output.
 *
 * `acme` gives each step: `root`, `version`, `run`, `npm`, `nx` and `megamono`.
 */
export const steps = [
  {
    id: 'ui',
    why: 'React components for the site and the web app',
    run: ({ megamono }) =>
      megamono('add', 'library', 'ui', '--type=ui', '--platform=web', '--yes'),
  },
  {
    id: 'api-client',
    why: 'the API client for the web app and the worker',
    run: ({ megamono }) =>
      megamono('add', 'library', 'api-client', '--type=data', '--yes'),
  },
  {
    id: 'crates',
    why: 'the daemon and its library: Megamono finds crates, Cargo makes them',
    async run({ run }) {
      await run('cargo', [
        'new',
        'libs/sync-core',
        '--lib',
        '--name=acme-sync-core',
      ]);
      await run('cargo', ['new', 'apps/syncd', '--name=acme-syncd']);
      await run('cargo', [
        'add',
        '--manifest-path=apps/syncd/Cargo.toml',
        '--path=libs/sync-core',
      ]);
      // Cargo writes this on the first build, which leaves an untracked file.
      await run('cargo', [
        'generate-lockfile',
        '--manifest-path=libs/sync-core/Cargo.toml',
      ]);
    },
  },
  {
    id: 'inference',
    why: 'Cargo support, now that there are crates to find',
    run: ({ megamono }) =>
      megamono('add', 'inference', '--defaultScope=acme', '--yes'),
  },
  {
    id: 'api-tests',
    why: "Jest for the API, which doesn't get tests of its own",
    async run({ nx, root }) {
      await nx(
        'generate',
        '@nx/jest:configuration',
        '--project=acme-api',
        '--testEnvironment=node',
        '--compiler=swc',
        '--no-interactive',
      );
      // Nx's generator leaves out this reference, and `nx typecheck` fails.
      const path = join(root, 'apps/api/tsconfig.spec.json');
      const config = JSON.parse(await readFile(path, 'utf8'));
      config.references = [{ path: './tsconfig.app.json' }];
      await writeFile(path, `${JSON.stringify(config, null, 2)}\n`);
    },
  },
  {
    id: 'app-code',
    why: 'the small amount of code that makes the links real',
    run: copyAppCode,
  },
  {
    id: 'agents-intro',
    why: 'what acme is, at the top of AGENTS.md',
    run: describeAcme,
  },
  {
    id: 'app-dependencies',
    why: 'the libraries each Next.js app imports, in its package.json',
    async run({ npm }) {
      await npm('install', '--workspace=@acme/site', '@acme/ui@*');
      await npm(
        'install',
        '--workspace=@acme/web',
        '@acme/ui@*',
        '@acme/api-client@*',
      );
    },
  },
  {
    id: 'starter',
    why: "the API's starter library, which nothing uses now",
    async run({ npm, nx }) {
      await npm('uninstall', '--workspace=@acme/api', '@acme/nest-home');
      await nx(
        'generate',
        '@nx/workspace:remove',
        'acme-nest-home',
        '--no-interactive',
      );
    },
  },
  {
    id: 'tidy',
    why: 'the lockfile, TypeScript references, formatting and AGENTS.md map',
    async run({ npm, nx }) {
      await npm('install');
      await nx('sync');
      await nx('format:write', '--all');
      // Megamono keeps the map current itself, but Nx removed the starter.
      await nx('run', 'megamono:agents');
    },
  },
];

/** Every file in acme that a person wrote, by its path there. */
export async function appCodeFiles() {
  const entries = await readdir(appCode, {
    recursive: true,
    withFileTypes: true,
  });
  return entries
    .filter((entry) => entry.isFile())
    .map((entry) => relative(appCode, join(entry.parentPath, entry.name)))
    .sort();
}

/** Megamono starts AGENTS.md with a paragraph for the owner to replace. */
async function describeAcme({ root }) {
  const path = join(root, 'AGENTS.md');
  const generated = await readFile(path, 'utf8');
  const described = generated.replace(
    /^Replace this paragraph with .*$/m,
    'acme is an example workspace for Megamono, with a website, a web app, an API, an edge worker, a Mac and iPhone app and a Rust daemon. The script in `tools/acme` of `megamono-dev/megamono` builds it with generators and replaces changes made here, so change the script instead.',
  );
  if (described === generated)
    throw new Error("AGENTS.md doesn't start with the paragraph to replace.");
  await writeFile(path, described);
}

/** Starter files the code in app/ replaces under another name. */
const replaced = [
  'libs/api-client/src/lib/acme-api-client.ts',
  'libs/ui/src/lib/acme-ui.ts',
];

/** Copy app/ over the workspace, filling in the port Megamono gave the API. */
async function copyAppCode({ root }) {
  for (const file of replaced) await rm(join(root, file));
  const { ports } = JSON.parse(
    await readFile(join(root, 'megamono.json'), 'utf8'),
  );
  for (const file of await appCodeFiles()) {
    const target = join(root, file);
    await mkdir(dirname(target), { recursive: true });
    await cp(join(appCode, file), target);
    const source = await readFile(target, 'utf8');
    await writeFile(
      target,
      source.replaceAll('{{apiPort}}', String(ports.api)),
    );
  }
}
