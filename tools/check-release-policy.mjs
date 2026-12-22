#!/usr/bin/env node

import { execFileSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { basename, join } from 'node:path';

const root = new URL('..', import.meta.url).pathname;
const publicPackages = new Map([
  [
    '@megamono/cli',
    { manifest: 'packages/cli/package.json', directory: 'packages/cli' },
  ],
  [
    '@megamono/plugin',
    { manifest: 'packages/plugin/package.json', directory: 'packages/plugin' },
  ],
  [
    '@megamono/nx-apple',
    {
      manifest: 'packages/nx-apple/package.json',
      directory: 'packages/nx-apple',
    },
  ],
  [
    '@megamono/nx-cargo',
    {
      manifest: 'packages/nx-cargo/package.json',
      directory: 'packages/nx-cargo',
    },
  ],
  [
    '@megamono/nx-cloudflare',
    {
      manifest: 'packages/nx-cloudflare/package.json',
      directory: 'packages/nx-cloudflare',
    },
  ],
  [
    '@megamono/nx-extension',
    {
      manifest: 'packages/nx-extension/package.json',
      directory: 'packages/nx-extension',
    },
  ],
  [
    '@megamono/nx-render',
    {
      manifest: 'packages/nx-render/package.json',
      directory: 'packages/nx-render',
    },
  ],
  [
    'create-megamono',
    {
      manifest: 'packages/create-megamono/package.json',
      directory: 'packages/create-megamono',
    },
  ],
  ...['nx-laravel', 'nx-nativephp'].map((name) => [
    `@megamono/${name}`,
    {
      manifest: `packages/${name}/package.json`,
      directory: `packages/${name}`,
    },
  ]),
]);
const expectedProjects = [
  '@megamono/cli',
  '@megamono/plugin',
  'nx-apple',
  'nx-cargo',
  'nx-cloudflare',
  'nx-extension',
  'nx-render',
  'nx-laravel',
  'nx-nativephp',
];
const expectedRepository = 'git+https://github.com/megamono-dev/megamono.git';
const expectedRegistry = 'https://registry.npmjs.org';
// READMEs are frozen into each npm version, so they describe the stable release.
// This one line in the root README is the only place that explains `@next`.
const channelsNote = {
  readme: 'README.md',
  line: 'For early builds, add `@next` to the package name, as in `npx create-megamono@next my-workspace`.',
};
const earlyBuildWording = [
  // The dist-tag, after a package name or alone. `@next/...` and `@next-auth/...` are npm scopes.
  /(?<=[\w-])@next(?![\w-])|@next(?![\w/-])/g,
  /--tag[=\s]+["']?next\b/g,
  // Prose wraps, so the words can be on two lines.
  /\bpre[-\s]?releas(?:e|es|ed)\b|\bpreview[-\s]+releases?\b/gi,
];
const pinnedEarlyBuild =
  /(?:@megamono\/[\w-]+|create-megamono)@[\^~]?\d+\.\d+\.\d+-[\w.-]+|\b\d+\.\d+\.\d+-next\.\d+/g;
const failures = [];

/** Every README in the repository. Git leaves out ignored output such as node_modules and dist. */
function readmes() {
  const files = execFileSync(
    'git',
    ['ls-files', '-z', '--cached', '--others', '--exclude-standard'],
    { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 },
  ).split('\0');
  return [...new Set([channelsNote.readme, ...files])].filter(
    (path) =>
      /^readme(?:[._-].*)?\.(?:md|mdx|markdown|txt|rst)$|^readme$/i.test(
        basename(path),
      ) && !/(?:^|\/)(?:node_modules|dist|\.yalc)\//.test(path),
  );
}

const nx = JSON.parse(await readFile(join(root, 'nx.json'), 'utf8'));
const packageGroup = nx.release?.groups?.megamono;
const entryGroup = nx.release?.groups?.['create-megamono'];
const configuredProjects = packageGroup?.projects ?? [];

if (JSON.stringify(configuredProjects) !== JSON.stringify(expectedProjects)) {
  failures.push(
    `Nx release group megamono must contain ${expectedProjects.join(', ')}`,
  );
}
if (packageGroup?.projectsRelationship !== 'fixed') {
  failures.push('Nx release group megamono must have a fixed relationship');
}
if (packageGroup?.releaseTag?.pattern !== 'megamono@{version}') {
  failures.push('Nx release group megamono must use megamono@{version} tags');
}
if (
  JSON.stringify(entryGroup?.projects) !==
    JSON.stringify(['create-megamono']) ||
  entryGroup?.projectsRelationship !== 'independent' ||
  entryGroup?.releaseTag?.pattern !== 'create-megamono@{version}'
) {
  failures.push(
    'Nx release group create-megamono must remain an independently tagged entry package',
  );
}

for (const [name, definition] of publicPackages) {
  const manifest = JSON.parse(
    await readFile(join(root, definition.manifest), 'utf8'),
  );
  const fail = (message) => failures.push(`${name}: ${message}`);

  if (manifest.name !== name) fail(`manifest name must be ${name}`);
  if (manifest.private) fail('private prevents registry publication');
  if (manifest.license !== 'MIT') fail('license must be MIT');
  for (const field of ['description', 'homepage', 'author']) {
    if (typeof manifest[field] !== 'string' || !manifest[field].trim()) {
      fail(`${field} is required for the npm listing`);
    }
  }
  if (typeof manifest.bugs?.url !== 'string' || !manifest.bugs.url.trim()) {
    fail('bugs.url is required for the npm listing');
  }
  if (
    !Array.isArray(manifest.keywords) ||
    manifest.keywords.length === 0 ||
    manifest.keywords.some(
      (keyword) => typeof keyword !== 'string' || !keyword.trim(),
    )
  ) {
    fail('keywords must contain nonempty strings for npm discoverability');
  }
  for (const file of ['LICENSE', 'README.md']) {
    try {
      const content = await readFile(
        join(root, definition.directory, file),
        'utf8',
      );
      if (!content.trim()) fail(`${file} must not be empty`);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      fail(`${file} is missing from ${definition.directory}`);
    }
  }
  if (manifest.repository?.url !== expectedRepository) {
    fail('repository must link megamono-dev/megamono');
  }
  if (manifest.repository?.directory !== definition.directory) {
    fail(`repository directory must be ${definition.directory}`);
  }
  if (manifest.publishConfig?.registry !== expectedRegistry) {
    fail(`publish registry must be ${expectedRegistry}`);
  }
  if (manifest.publishConfig?.access !== 'public') {
    fail('publish access must be public');
  }
}

for (const path of readmes()) {
  let content;
  try {
    content = await readFile(join(root, path), 'utf8');
  } catch (error) {
    // Deleted here, but still in Git's index.
    if (error.code !== 'ENOENT') throw error;
    if (path !== channelsNote.readme) continue;
    content = '';
  }
  const patterns = [...earlyBuildWording];
  if (path === channelsNote.readme) {
    // Blank the note, rather than remove it, to keep the line numbers.
    const lines = content.split('\n');
    const note = lines.indexOf(channelsNote.line);
    if (note === -1) {
      failures.push(
        `${path}: the channels note is missing or changed; it must be this whole line: ${channelsNote.line}`,
      );
    } else {
      lines[note] = '';
      content = lines.join('\n');
    }
  } else {
    // The root README's release instructions name an exact version.
    patterns.push(pinnedEarlyBuild);
  }
  for (const match of patterns.flatMap((pattern) => [
    ...content.matchAll(pattern),
  ])) {
    const line = content.slice(0, match.index).split('\n').length;
    failures.push(
      `${path}:${line}: "${match[0].replace(/\s+/g, ' ')}" belongs only in the channels note in ${channelsNote.readme}; describe the stable release`,
    );
  }
}

if (failures.length > 0) {
  console.error(`Public release policy failed:\n- ${failures.join('\n- ')}`);
  process.exit(1);
}

console.log(
  `Public release policy passed for all ${publicPackages.size} Megamono packages.`,
);
