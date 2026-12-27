import { posix } from 'node:path';
import type { CargoMetadataPackage, CargoPluginOptions } from './cargo';

/** The files of one crate type. Cargo names libraries with underscores. */
function fileNames(name: string, kind: string, platform: string): string[] {
  const library = name.replaceAll('-', '_');
  const windows = /windows|win32/.test(platform);
  if (platform.startsWith('wasm') || platform.endsWith('emscripten')) {
    if (kind === 'staticlib') return [`lib${library}.a`];
    const base = kind === 'bin' ? name : library;
    return [
      `${base}.wasm`,
      ...(platform.endsWith('emscripten') ? [`${base}.js`] : []),
    ];
  }
  if (kind === 'bin') return [windows ? `${name}.exe` : name];
  // The MSVC and GNU toolchains name these differently.
  if (kind === 'staticlib')
    return windows
      ? [`${library}.lib`, `lib${library}.a`]
      : [`lib${library}.a`];
  if (windows)
    return [`${library}.dll`, `${library}.dll.lib`, `lib${library}.dll.a`];
  return [`lib${library}.${/apple|darwin/.test(platform) ? 'dylib' : 'so'}`];
}

function finishedFiles(
  pkg: CargoMetadataPackage,
  folder: string,
  platform: string,
): string[] {
  const files = pkg.targets.flatMap(({ name = pkg.name, kind }) =>
    kind
      .filter((type) => ['bin', 'cdylib', 'staticlib'].includes(type))
      .flatMap((type) => fileNames(name, type, platform)),
  );
  return [...new Set(files)].map(
    (file) => `{workspaceRoot}/${posix.join(folder, file)}`,
  );
}

/**
 * The binaries and libraries that `cargo build` finishes, without the target
 * folder around them. A crate that only other crates use has none.
 */
export function builtFiles(
  pkg: CargoMetadataPackage,
  targetDirectory: string,
  { target, profile = 'dev' }: CargoPluginOptions,
  host: string = process.platform,
): string[] {
  // Cargo's own profiles don't all have a folder with their name.
  const folder =
    { dev: 'debug', test: 'debug', bench: 'release' }[profile] ?? profile;
  // A target can be a triple or the path of a JSON file that describes one.
  const triple = target ? posix.basename(target, '.json') : '';
  return finishedFiles(
    pkg,
    posix.join(targetDirectory, triple, folder),
    triple || host,
  );
}

/** The app and its installers. Tauri always builds for release. */
export function tauriFiles(
  pkg: CargoMetadataPackage,
  targetDirectory: string,
  host: string = process.platform,
): string[] {
  const folder = posix.join(targetDirectory, 'release');
  return [
    ...finishedFiles(pkg, folder, host),
    `{workspaceRoot}/${folder}/bundle`,
  ];
}
