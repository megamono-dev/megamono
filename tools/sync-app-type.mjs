import { readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const canonicalFile = 'packages/plugin/src/lib/app-type.ts';
/** Published on their own, so each ships the rule. nx-nativephp uses nx-laravel's. */
export const copies = [
  'nx-apple',
  'nx-cargo',
  'nx-cloudflare',
  'nx-extension',
  'nx-laravel',
  'nx-render',
].map((name) => `packages/${name}/src/lib/app-type.ts`);

export async function syncAppType(root, check = false) {
  const source = await readFile(join(root, canonicalFile), 'utf8');
  for (const file of copies) {
    const current = await readFile(join(root, file), 'utf8').catch(() => '');
    if (current === source) continue;
    if (check)
      throw new Error(
        `${file} differs from ${canonicalFile}. Edit ${canonicalFile}, then run node tools/sync-app-type.mjs.`,
      );
    await writeFile(join(root, file), source);
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1])
  await syncAppType(
    dirname(dirname(fileURLToPath(import.meta.url))),
    process.argv.includes('--check'),
  );
