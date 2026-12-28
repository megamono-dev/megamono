/**
 * What `megamono worktree setup` runs in a worktree once its dependencies are
 * installed. The CLI starts this file by its path, `dist/setup.js`, and reads
 * the JSON it prints. It only reads.
 */
import { existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, posix } from 'node:path';
import { parseArgs } from 'node:util';
import {
  ENV_CONTRACT,
  missingEnvNames,
  parseEnvContract,
} from './lib/env-contract';
import { readGit } from './lib/git-worktrees.js';
import { cacheReport, renderCacheReport } from './lib/nx-cache/report';

/** Required env names that this checkout doesn't have. Never their values. */
export interface MissingEnvNames {
  readonly contract: string;
  /** The file to add them to. */
  readonly file: string;
  readonly names: readonly string[];
}

const MANIFESTS = {
  php: 'composer.json',
  rust: 'Cargo.toml',
  go: 'go.mod',
  python: 'pyproject.toml',
} as const;

function missingNames(root: string): MissingEnvNames[] {
  const read = (path: string) => {
    try {
      return readFileSync(join(root, path), 'utf8');
    } catch {
      return undefined;
    }
  };
  return (readGit(root, ['ls-files', '-z', '--', `*${ENV_CONTRACT}`]) ?? '')
    .split('\0')
    .filter((path) => posix.basename(path) === ENV_CONTRACT)
    .flatMap((path) => {
      const folder = posix.dirname(path);
      const contract = parseEnvContract(
        read(path) ?? '',
        Object.entries(MANIFESTS).flatMap(([platform, file]) =>
          existsSync(join(root, folder, file)) ? [platform] : [],
        ),
      );
      if (!contract) return [];
      const names = missingEnvNames(contract, (file) =>
        read(posix.join(folder, file)),
      );
      return names.length === 0
        ? []
        : [
            {
              contract: path,
              file: posix.join(folder, contract.files[0]),
              names,
            },
          ];
    });
}

async function main(): Promise<void> {
  const env = { ...process.env };
  // Nx makes folders in ~/.nx as it loads, unless both of these name others.
  const unused = join(tmpdir(), 'megamono-cache-unused');
  process.env.NX_CACHE_DIRECTORY = unused;
  process.env.NX_WORKSPACE_DATA_DIRECTORY = unused;
  const { values } = parseArgs({ options: { root: { type: 'string' } } });
  const root = values.root ?? process.cwd();
  const { cacheStatus, nxChecksFiles } =
    await import('./lib/nx-cache/commands.js');
  let cache;
  try {
    cache = cacheStatus({ root, env });
  } catch {
    // The cause can quote a file, so it isn't printed.
    cache = cacheReport('status', 'failed', {
      error: { code: 'failed', message: "Nx's cache couldn't be checked." },
    });
  }
  console.log(
    JSON.stringify({
      cache,
      cacheText: renderCacheReport(cache, {
        safe: cache.location === null || nxChecksFiles(cache.location.nx),
      }),
      env: missingNames(root),
    }),
  );
}

if (require.main === module) void main();
