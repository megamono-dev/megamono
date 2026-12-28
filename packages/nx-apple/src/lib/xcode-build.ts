import { execFile } from 'node:child_process';
import { open, readdir, readFile, realpath, stat } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { promisify } from 'node:util';
import { matchingFiles } from './publish';

const DATA = 'Build/Intermediates.noindex/XCBuildData';

/** Every build writes here, even with nothing to compile. */
async function buildData(derivedData: string) {
  const folder = join(derivedData, DATA);
  const names = await readdir(folder).catch(() => []);
  const entries = await Promise.all(
    names.flatMap((name) =>
      (name.endsWith('.xcbuilddata') ? [name, `${name}/manifest.json`] : [name])
        .map((path) => join(folder, path))
        .map(async (path) => ({
          path,
          time: (await stat(path).catch(() => undefined))?.mtimeMs ?? 0,
        })),
    ),
  );
  return entries.sort((a, b) => b.time - a.time);
}

/** When Xcode last built in a DerivedData folder. */
export const lastXcodeBuild = async (derivedData: string): Promise<number> =>
  (await buildData(derivedData))[0]?.time ?? 0;

/**
 * Which files Xcode's last build made. An older product stays in the folder
 * when a setting such as SYMROOT sends the new one somewhere else, and only
 * Xcode's own list of what it builds tells the two apart.
 */
export async function builtByXcode(
  root: string,
  from: string,
  files: readonly string[],
  before: number,
): Promise<string[]> {
  const folder = join(root, from);
  const data = await buildData(folder);
  const manifest = data.find(({ path }) => path.endsWith('manifest.json'));
  if (!manifest?.time || data[0].time === before) return [];
  const source = (await readFile(manifest.path, 'utf8')).replaceAll('\\/', '/');
  const folders = [`/${from}`, await realpath(folder)];
  return files.filter(
    (file) =>
      !file.startsWith('Build/Products') ||
      folders.some((parent) => {
        const path = JSON.stringify(`${parent}/${file}`).slice(1, -1);
        return source.includes(`${path}"`) || source.includes(`${path}/`);
      }),
  );
}

const MACH_O = /^(?:feedfac[ef]|c[ef]faedfe|cafebab[ef])$/;

/** The programs and libraries in a product. */
async function binaries(path: string): Promise<string[]> {
  const entries = await readdir(path, { withFileTypes: true }).catch(
    () => undefined,
  );
  if (entries)
    return (
      await Promise.all(
        entries
          .filter((entry) => !entry.isSymbolicLink())
          .map(({ name }) => binaries(join(path, name))),
      )
    ).flat();
  const file = await open(path);
  try {
    const { buffer } = await file.read(Buffer.alloc(4), 0, 4, 0);
    return MACH_O.test(buffer.toString('hex')) ? [path] : [];
  } finally {
    await file.close();
  }
}

/**
 * Whether a copy of a product would still use the build folder. Xcode puts the
 * dynamic products of Swift packages in PackageFrameworks and makes everything
 * that uses them look there first, by its full path, even when an app has its
 * own copies. So the copy would run with the libraries of a later build.
 */
export async function loadsFromBuildFolder(
  folder: string,
  files: readonly string[],
): Promise<string | undefined> {
  const frameworks = (
    await Promise.all(
      ['Build', 'out'].map((parent) =>
        matchingFiles(folder, `${parent}/Products/*/PackageFrameworks/*`),
      ),
    )
  )
    .flat()
    .map((path) => basename(path));
  if (frameworks.length === 0) return undefined;
  for (const file of files) {
    const programs = await binaries(join(folder, file));
    if (programs.length === 0) continue;
    const { stdout } = await promisify(execFile)('otool', ['-l', ...programs], {
      maxBuffer: 1e9,
    });
    if (!/^\s+path \/.*\/PackageFrameworks \(/m.test(stdout)) continue;
    for (const [, name] of stdout.matchAll(/^\s+name @rpath\/([^/\n]+)\//gm))
      if (frameworks.includes(name)) return name;
  }
  return undefined;
}
