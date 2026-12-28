import { readFileSync } from 'node:fs';
import { join } from 'node:path';

type PbxObject = { isa: string; get(key: string): string[] };

/** The objects in a project file, by id. Values are ids, names or paths. */
function pbxObjects(source: string): Map<string, PbxObject> {
  const text = source.replace(/"(?:\\.|[^"\\])*"|\/\*[\s\S]*?\*\//g, (match) =>
    match[0] === '"' ? match : '',
  );
  const objects = new Map<string, PbxObject>();
  for (const [, id, isa, body] of text.matchAll(
    /"?(\w+)"?\s*=\s*\{\s*isa\s*=\s*(\w+)\s*;((?:[^{}"]|"(?:\\.|[^"\\])*"|\{[^{}]*\})*)\}/g,
  ))
    objects.set(id, {
      isa,
      get: (key) =>
        [
          ...(new RegExp(
            `(?:^|;)\\s*${key}\\s*=\\s*(\\((?:[^()"]|"(?:\\\\.|[^"\\\\])*")*\\)|"(?:\\\\.|[^"\\\\])*"|[^;]*)`,
          )
            .exec(body)?.[1]
            .matchAll(/"((?:\\.|[^"\\])*)"|[^\s,()"]+/g) ?? []),
        ].map(([word, quoted]) => (quoted ?? word).replace(/\\(["\\])/g, '$1')),
    });
  return objects;
}

const uncommented = (source: string) =>
  source.replace(/"(?:\\.|[^"\\])*"|\/\/.*|\/\*[\s\S]*?\*\//g, (match) =>
    match[0] === '"' ? match : '',
  );

/**
 * Whether Xcode always makes a library of a local package dynamic, or only when
 * two of a project's targets share it. Without the ones that stay as they are:
 * `type: .static`, and binary frameworks with no code of the package's own.
 */
function librariesIn(folder: string): [string, 'always' | 'shared'][] {
  let manifest: string;
  try {
    manifest = uncommented(readFileSync(join(folder, 'Package.swift'), 'utf8'));
  } catch {
    return [];
  }
  const compiled = [
    ...manifest.matchAll(/\.target\(\s*name:\s*("[^"]+")/g),
  ].map(([, name]) => name);
  return [
    ...manifest.matchAll(
      /\.library\(\s*name:\s*"([^"]+)"\s*,\s*(?:type:\s*\.(\w+)|targets:\s*\[([^\]]*)\])/g,
    ),
  ].flatMap(([, name, type, targets = '']): [string, 'always' | 'shared'][] =>
    type === 'dynamic'
      ? [[name, 'always']]
      : compiled.some((target) => targets.includes(target))
        ? [[name, 'shared']]
        : [],
  );
}

/** A framework or a dynamic library that a target can load. */
const LOADED = /\.(?:framework|library\.dynamic)$/;

/**
 * Why a build's product would look for a package library in Xcode's build
 * folder, for each scheme or target of a project where that's certain. Xcode
 * makes a library dynamic when the package says so. It also does when a target
 * and a framework that it links use the same one, or two of its frameworks do.
 * An app extension or a static library gets a copy of its own. Nobody can tell
 * from the project what a package from a URL has, so only the build finds that.
 */
export function packageLibraries(
  folder: string,
  source: string,
  schemes: Readonly<Record<string, readonly string[]>>,
): Record<string, string> {
  const objects = pbxObjects(source);
  const all = (isa: string) =>
    [...objects].filter(([, object]) => object.isa === isa);
  const kinds = new Map(
    all('XCLocalSwiftPackageReference').flatMap(([, reference]) =>
      reference
        .get('relativePath')
        .flatMap((path) => librariesIn(join(folder, path))),
    ),
  );
  const targets = new Map(
    all('PBXNativeTarget').map(([id, target]) => {
      const linked = target
        .get('buildPhases')
        .map((phase) => objects.get(phase))
        .filter((phase) => phase?.isa === 'PBXFrameworksBuildPhase')
        .flatMap((phase) => phase?.get('files') ?? [])
        .map((file) => objects.get(file));
      return [
        id,
        {
          name: target.get('name')[0] ?? '',
          product: target.get('productReference')[0],
          isLoaded: LOADED.test(target.get('productType')[0] ?? ''),
          needs: target
            .get('dependencies')
            .flatMap((id) => objects.get(id)?.get('target') ?? []),
          files: linked.flatMap((file) => file?.get('fileRef') ?? []),
          libraries: linked
            .flatMap((file) => file?.get('productRef') ?? [])
            .flatMap((id) => objects.get(id)?.get('productName') ?? []),
        },
      ] as const;
    }),
  );
  // A static framework gets a copy too, and only the build knows which it is.
  const canShare = !/\bMACH_O_TYPE\b/.test(source);
  const linkedBy = (files: readonly string[]) =>
    [...targets.values()].filter(
      ({ product, isLoaded }) => isLoaded && files.includes(product),
    );
  const reasonFor = (roots: readonly string[]): string | undefined => {
    const seen = new Set(roots.filter((id) => targets.has(id)));
    for (const id of seen) {
      const target = targets.get(id);
      if (!target) continue;
      const users = [target, ...linkedBy(target.files)];
      const used = new Map<string, string>();
      for (const { name, libraries } of users)
        for (const library of new Set(libraries)) {
          if (kinds.get(library) === 'always')
            return `${name} uses the dynamic package library ${library}, which Xcode keeps in its build folder`;
          const other = used.get(library);
          if (other && canShare && kinds.get(library) === 'shared')
            return `${other} and ${name} both use the package library ${library}, which Xcode then keeps in its build folder`;
          used.set(library, name);
        }
      for (const [other, { product }] of targets)
        if (target.needs.includes(other) || target.files.includes(product))
          seen.add(other);
    }
    return undefined;
  };
  const reasons: Record<string, string> = {};
  for (const [name, roots] of [
    // Xcode makes a scheme for a target without a file for it.
    ...[...targets].map(([id, { name }]): [string, string[]] => [name, [id]]),
    ...Object.entries(schemes),
  ]) {
    const reason = reasonFor(roots);
    if (reason) reasons[name] = reason;
    else delete reasons[name];
  }
  return reasons;
}
