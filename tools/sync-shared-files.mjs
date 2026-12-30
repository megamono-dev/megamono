import { readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const inPackages = (names, path) =>
  names.map((name) => `packages/${name}/src/lib/${path}`);

/** These packages are published on their own, so each ships its own copy. */
export const sharedFiles = [
  {
    canonical: 'packages/cli/src/lib/option-spelling.ts',
    copies: inPackages(['create-megamono'], 'option-spelling.ts'),
  },
  {
    canonical: 'packages/plugin/src/lib/app-type.ts',
    // nx-nativephp uses nx-laravel's.
    copies: inPackages(
      [
        'nx-apple',
        'nx-cargo',
        'nx-cloudflare',
        'nx-extension',
        'nx-laravel',
        'nx-render',
      ],
      'app-type.ts',
    ),
  },
  {
    canonical: 'packages/plugin/src/lib/workspace-scope.ts',
    copies: inPackages(['nx-extension'], 'workspace-scope.ts'),
  },
  {
    canonical: 'packages/plugin/src/lib/json-source.ts',
    copies: inPackages(
      ['nx-apple', 'nx-extension', 'nx-laravel', 'nx-nativephp'],
      'json-source.ts',
    ),
  },
  {
    canonical: 'packages/nx-cloudflare/src/lib/agents-map.ts',
    // nx-cargo has no generators.
    copies: inPackages(
      ['nx-apple', 'nx-extension', 'nx-laravel', 'nx-nativephp', 'nx-render'],
      'agents-map.ts',
    ),
  },
  {
    canonical: 'packages/plugin/src/lib/project-notes.ts',
    copies: inPackages(
      [
        'nx-apple',
        'nx-cargo',
        'nx-cloudflare',
        'nx-extension',
        'nx-laravel',
        'nx-nativephp',
        'nx-render',
      ],
      'project-notes.ts',
    ),
  },
  {
    canonical: 'packages/plugin/src/lib/doctor-types.ts',
    copies: inPackages(
      ['cli', 'nx-apple', 'nx-cargo', 'nx-laravel'],
      'doctor-types.ts',
    ),
  },
  // Doctor falls back to these for a plugin that's missing or older.
  {
    canonical: 'packages/plugin/src/lib/doctor-check-apple.ts',
    copies: inPackages(['nx-apple'], 'doctor-check-apple.ts'),
  },
  {
    canonical: 'packages/plugin/src/lib/doctor-check-rust.ts',
    copies: inPackages(['nx-cargo'], 'doctor-check-rust.ts'),
  },
  {
    canonical: 'packages/plugin/src/lib/doctor-check-php.ts',
    copies: inPackages(['nx-laravel'], 'doctor-check-php.ts'),
  },
  // What the CLI needs before a repository's own plugin is installed.
  ...[
    'doctor-report.ts',
    'doctor-toolchain.ts',
    'git-worktrees.ts',
    'run-tool.ts',
    'safe-removal.ts',
    'toolchain-checks.ts',
    'worktree-state.ts',
  ].map((file) => ({
    canonical: `packages/plugin/src/lib/${file}`,
    copies: inPackages(['cli'], file),
  })),
];

export async function syncSharedFiles(root, check = false) {
  for (const { canonical, copies } of sharedFiles) {
    const source = await readFile(join(root, canonical), 'utf8');
    for (const file of copies) {
      const current = await readFile(join(root, file), 'utf8').catch(() => '');
      if (current === source) continue;
      if (check)
        throw new Error(
          `${file} differs from ${canonical}. Edit ${canonical}, then run node tools/sync-shared-files.mjs.`,
        );
      await writeFile(join(root, file), source);
    }
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1])
  await syncSharedFiles(
    dirname(dirname(fileURLToPath(import.meta.url))),
    process.argv.includes('--check'),
  );
