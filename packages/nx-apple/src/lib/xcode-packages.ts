import { readFileSync } from 'node:fs';
import { join } from 'node:path';

type PbxObject = {
  isa: string;
  body: string;
  get(key: string): string[];
};

/** What an object has. The attributes of a project go three levels deep. */
const TEXT = String.raw`[^{}"]|"(?:\\.|[^"\\])*"`;
const BODY = [1, 2, 3].reduce(
  (inside) => String.raw`(?:${TEXT}|\{${inside}\})*`,
  `(?:${TEXT})*`,
);
const OBJECT = new RegExp(
  String.raw`"?(\w+)"?\s*=\s*\{\s*isa\s*=\s*(\w+)\s*;(${BODY})\}`,
  'g',
);

/** The objects in a project file, by id. Values are ids, names or paths. */
function pbxObjects(source: string): Map<string, PbxObject> {
  const text = source.replace(/"(?:\\.|[^"\\])*"|\/\*[\s\S]*?\*\//g, (match) =>
    match[0] === '"' ? match : '',
  );
  const objects = new Map<string, PbxObject>();
  for (const [, id, isa, body] of text.matchAll(OBJECT))
    objects.set(id, {
      isa,
      body,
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
 * When Xcode makes a library dynamic: always, if two of a project's targets
 * share it, or never. Never is for `type: .static`, and for binary frameworks
 * with no code of the package's own.
 */
type Dynamic = 'always' | 'shared' | 'never';

/** The libraries of a local package, apart from what its own code decides. */
function librariesIn(folder: string): [string, Dynamic][] {
  let manifest: string;
  try {
    manifest = uncommented(readFileSync(join(folder, 'Package.swift'), 'utf8'));
  } catch {
    return [];
  }
  const declared = (kind: string) =>
    [
      ...manifest.matchAll(
        new RegExp(`\\.${kind}\\(\\s*name:\\s*("[^"]+")`, 'g'),
      ),
    ].map(([, name]) => name);
  const compiled = declared('target');
  const binary = declared('binaryTarget');
  return [
    ...manifest.matchAll(
      /\.library\(\s*name:\s*"([^"]+)"\s*,\s*(?:type:\s*\.(\w+)|targets:\s*\[([^\]]*)\]\s*,?\s*\))/g,
    ),
  ].flatMap(([, name, type, targets = '']): [string, Dynamic][] => {
    if (type) return [[name, type === 'dynamic' ? 'always' : 'never']];
    const names = targets.split(',').map((target) => target.trim());
    if (names.some((target) => compiled.includes(target)))
      return [[name, 'shared']];
    return names.filter(Boolean).every((target) => binary.includes(target))
      ? [[name, 'never']]
      : [];
  });
}

/** A framework or a dynamic library that a target can load. */
const LOADED = /\.(?:framework|library\.dynamic)$/;

/**
 * Why a build's product would look for a package library in Xcode's build
 * folder, for each scheme or target where the project shows it. Xcode makes a
 * library dynamic when the package says so. It also does when a target and a
 * framework that it links use the same one, or two of its frameworks do. An
 * app extension or a static library gets a copy of its own. Nobody can tell
 * from the project what a package from a URL has, so a shared one counts too.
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
  /** For how many of its configurations a target or the project is static. */
  const staticIn = (object: PbxObject | undefined) => {
    const configurations = (object?.get('buildConfigurationList') ?? [])
      .flatMap((id) => objects.get(id)?.get('buildConfigurations') ?? [])
      .map((id) => objects.get(id)?.body ?? '');
    const found = configurations.filter((body) =>
      /\bMACH_O_TYPE\s*=\s*"?staticlib\b/.test(body),
    );
    return {
      some: found.length > 0,
      all: found.length === configurations.length,
    };
  };
  const mayBeStatic = all('PBXProject').some(
    ([, object]) => staticIn(object).some,
  );
  const targets = new Map(
    all('PBXNativeTarget').map(([id, target]) => {
      const linked = target
        .get('buildPhases')
        .map((phase) => objects.get(phase))
        .filter((phase) => phase?.isa === 'PBXFrameworksBuildPhase')
        .flatMap((phase) => phase?.get('files') ?? [])
        .map((file) => objects.get(file));
      const isStatic = staticIn(target);
      return [
        id,
        {
          name: target.get('name')[0] ?? '',
          product: target.get('productReference')[0],
          isLoaded:
            LOADED.test(target.get('productType')[0] ?? '') &&
            !(isStatic.some && isStatic.all),
          mayBeStatic: mayBeStatic || isStatic.some,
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
  const linkedBy = (files: readonly string[]) =>
    [...targets.values()].filter(
      ({ product, isLoaded }) => isLoaded && files.includes(product),
    );
  const reasonFor = (roots: readonly string[]): string | undefined => {
    const seen = new Set(roots.filter((id) => targets.has(id)));
    let unsure: string | undefined;
    for (const id of seen) {
      const target = targets.get(id);
      if (!target) continue;
      const users = [target, ...linkedBy(target.files)];
      const used = new Map<string, string>();
      const isSure = !users.some((user) => user !== target && user.mayBeStatic);
      for (const { name, libraries } of users)
        for (const library of new Set(libraries)) {
          if (kinds.get(library) === 'always')
            return `${name} uses the dynamic package library ${library}, which Xcode keeps in its build folder`;
          const other = used.get(library);
          if (other && kinds.get(library) !== 'never') {
            const because = `${other} and ${name} both use the package library ${library}, which Xcode then keeps in its build folder`;
            if (isSure && kinds.get(library) === 'shared') return because;
            unsure ??= `${because}, unless ${isSure ? 'its package only has a prebuilt framework' : 'one of them is static'}. If so, set \`"cache": true\` on this target to cache it`;
          }
          used.set(library, name);
        }
      for (const [other, { product }] of targets)
        if (target.needs.includes(other) || target.files.includes(product))
          seen.add(other);
    }
    return unsure;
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
