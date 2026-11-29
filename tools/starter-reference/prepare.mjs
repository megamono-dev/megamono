import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

const workspace = resolve(import.meta.dirname, '../..');
const require = createRequire(join(workspace, 'package.json'));
const output = join(workspace, 'tmp/starter-reference');
const marker = join(output, '.starter-reference.json');
const lock = join(workspace, 'tmp/.starter-reference-prepare');
const owner = 'tools/starter-reference/prepare.mjs';
const dryRun = process.argv.some((argument) =>
  ['--dry-run', '--dry-run=true'].includes(argument),
);
const env = {
  ...Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !key.startsWith('NX_')),
  ),
  NX_DAEMON: 'false',
  NX_ISOLATE_PLUGINS: 'false',
  NX_NO_CLOUD: 'true',
};
mkdirSync(dirname(output), { recursive: true });

// Serialize starts from both Springbar units, including the shared plugin build.
const deadline = Date.now() + 60000;
while (true) {
  try {
    mkdirSync(lock);
    writeFileSync(join(lock, 'pid'), String(process.pid));
    break;
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    if (existsSync(join(lock, 'pid'))) {
      const pid = Number(readFileSync(join(lock, 'pid'), 'utf8'));
      if (Number.isInteger(pid) && pid > 0) {
        try {
          process.kill(pid, 0);
        } catch (error) {
          if (error.code === 'ESRCH') {
            rmSync(lock, { recursive: true, force: true });
            continue;
          }
        }
      }
    }
    if (Date.now() >= deadline)
      throw new Error(`Another starter preparation holds ${lock}.`, {
        cause: error,
      });
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

try {
  // Reuse the exact pnpm that invoked Nx; a global shim may activate another CLI.
  const invokingPnpm = process.env.npm_execpath;
  const nodePnpm =
    invokingPnpm && /(?:^|[\\/])pnpm\.(?:cjs|mjs|js)$/i.test(invokingPnpm);
  execFileSync(
    nodePnpm
      ? process.execPath
      : process.platform === 'win32'
        ? 'pnpm.cmd'
        : 'pnpm',
    [
      ...(nodePnpm ? [invokingPnpm] : []),
      'exec',
      'nx',
      'run',
      '@megamono/plugin:build',
      '--output-style=static',
    ],
    { cwd: workspace, env, stdio: 'inherit' },
  );
  const compatibility = require(
    join(workspace, 'packages/plugin/compatibility.json'),
  );
  for (const name of [
    'next',
    'react',
    'react-dom',
    '@chakra-ui/react',
    '@emotion/react',
  ]) {
    const installed = require(`${name}/package.json`).version;
    if (installed !== compatibility.scaffoldPackages[name])
      throw new Error(
        `${name} ${installed} differs from the scaffold pin ${compatibility.scaffoldPackages[name]}. Align authoring dependencies before reviewing the starter.`,
      );
  }
  const { createTreeWithEmptyWorkspace } = require('@nx/devkit/testing');
  const { readJson, writeJson } = require('@nx/devkit');
  const { appGenerator } = require(
    join(workspace, 'packages/plugin/dist/generators/app/app.js'),
  );
  const tree = createTreeWithEmptyWorkspace();
  writeJson(tree, 'package.json', {
    ...readJson(tree, 'package.json'),
    name: '@megamono-reference/source',
    private: true,
    packageManager: require(join(workspace, 'package.json')).packageManager,
    devDependencies: {
      ...readJson(tree, 'package.json').devDependencies,
      nx: require('nx/package.json').version,
      '@nx/devkit': require('@nx/devkit/package.json').version,
      typescript: require('typescript/package.json').version,
    },
  });
  tree.write('pnpm-workspace.yaml', 'packages:\n  - apps/*\n  - packages/*\n');
  writeJson(tree, 'megamono.json', {
    version: 1,
    conventions: { packageManager: 'pnpm', rules: {} },
  });
  for (const [router, type] of [
    ['pages', 'site'],
    ['app', 'web'],
  ]) {
    await appGenerator(tree, {
      type,
      name: router,
      directory: `apps/${router}`,
      router,
      scope: 'megamono-reference',
      workspaceName: 'Megamono Reference',
      requestedApps: 'site,web,api,worker,apple,extension',
      requestedServices: 'postgres,redis',
      styling: 'chakra',
      interactive: false,
      yes: true,
      skipInstall: true,
    });
    // Local-only wiring for shared authoring modules and Springbar's origins.
    // Keep the page, theme, provider and server launcher from the real preset.
    const config = `apps/${router}/next.config.js`;
    tree.write(
      config,
      `${tree.read(config, 'utf8')}\nObject.assign(module.exports, {
  allowedDevOrigins: ['pages.starters.megamono.test', 'app.starters.megamono.test'],
  turbopack: { ...module.exports.turbopack, root: ${JSON.stringify(workspace)} },
});\n`,
    );
  }
  const changes = tree
    .listChanges()
    .filter((change) => change.type !== 'DELETE');
  if (dryRun) {
    console.log(
      `Would refresh ${changes.length} generated files in ${output}.`,
    );
    console.log(changes.map((change) => change.path).join('\n'));
  } else {
    if (
      existsSync(output) &&
      (lstatSync(output).isSymbolicLink() || !existsSync(marker))
    )
      throw new Error(
        `Refusing to overwrite an unowned reference directory: ${output}`,
      );
    const previous = existsSync(marker)
      ? JSON.parse(readFileSync(marker, 'utf8'))
      : { owner, files: [] };
    if (previous.owner !== owner)
      throw new Error(`Unexpected reference owner in ${marker}`);
    const ownedPath = (file) => {
      const path = resolve(output, file);
      const fromRoot = relative(output, path);
      if (
        !fromRoot ||
        fromRoot === '..' ||
        fromRoot.startsWith(`..${sep}`) ||
        isAbsolute(fromRoot)
      )
        throw new Error(`Invalid generated path: ${file}`);
      return path;
    };
    const files = changes.map((change) => change.path);
    for (const file of previous.files)
      if (!files.includes(file)) rmSync(ownedPath(file), { force: true });
    for (const change of changes) {
      const path = ownedPath(change.path);
      mkdirSync(dirname(path), { recursive: true });
      if (!existsSync(path) || !readFileSync(path).equals(change.content)) {
        const temporary = `${path}.${process.pid}.tmp`;
        writeFileSync(temporary, change.content);
        renameSync(temporary, path);
      }
    }
    // Bind preview apps to the authoring toolchain, including all of Next's
    // required TypeScript packages, so Next never tries to install into tmp/.
    for (const router of ['pages', 'app']) {
      const dependencies = Object.fromEntries(
        [
          'next',
          'react',
          'react-dom',
          'typescript',
          '@types/node',
          '@types/react',
          '@types/react-dom',
          '@chakra-ui/react',
          '@emotion/react',
        ].map((name) => [
          name,
          dirname(require.resolve(`${name}/package.json`)),
        ]),
      );
      dependencies['@megamono-reference/theme'] = join(
        output,
        'packages/theme',
      );
      for (const [name, target] of Object.entries(dependencies)) {
        const link = join(output, `apps/${router}/node_modules`, name);
        mkdirSync(dirname(link), { recursive: true });
        let existing;
        try {
          existing = lstatSync(link);
        } catch (error) {
          if (error.code !== 'ENOENT') throw error;
        }
        if (existing) {
          if (!existing.isSymbolicLink())
            throw new Error(`Unexpected reference dependency at ${link}`);
          if (readlinkSync(link) === target) continue;
          rmSync(link);
        }
        symlinkSync(target, link, 'dir');
      }
    }
    writeFileSync(marker, `${JSON.stringify({ owner, files }, null, 2)}\n`);
    console.log(`Refreshed Pages Router and App Router starters in ${output}.`);
  }
} finally {
  rmSync(lock, { recursive: true, force: true });
}
