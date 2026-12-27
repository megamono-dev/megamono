import {
  getProjects,
  logger,
  readJson,
  updateJson,
  type Tree,
} from '@nx/devkit';
import { intersects, lt, minVersion, validRange } from 'semver';

type Manifest = Partial<
  Record<
    'dependencies' | 'devDependencies' | 'peerDependencies',
    Record<string, string>
  >
>;
const SECTIONS = ['devDependencies', 'dependencies'] as const;
const DOM_TYPES = '@types/react-dom';

const declared = (manifest: Manifest, name: string): string | undefined =>
  manifest.dependencies?.[name] ?? manifest.devDependencies?.[name];

/** The oldest minor version of React's types that an Expo app here names. */
function expoReactTypes(manifests: readonly Manifest[]): string | undefined {
  const [oldest] = manifests
    .flatMap((manifest) => {
      const range = declared(manifest, '@types/react');
      const lowest =
        declared(manifest, 'expo') && range && validRange(range)
          ? minVersion(range)
          : null;
      return lowest ? [lowest.version] : [];
    })
    .sort((a, b) => (lt(a, b) ? -1 : 1));
  return oldest?.replace(/\.\d+(?:-.*)?$/, '.0');
}

/**
 * An Expo SDK names one minor version of `@types/react`, and each minor version
 * of `@types/react-dom` needs at least the same one of `@types/react`. So a
 * range that also takes newer ones gives npm two versions that can't go
 * together, and it installs nothing. Keep the range within the SDK's version.
 *
 * A range that only takes newer versions stays, and so does one next to a newer
 * `@types/react`, because npm can then install both.
 */
export function alignReactDomTypes(tree: Tree): void {
  const paths = [
    'package.json',
    ...[...getProjects(tree).values()]
      .filter(({ root }) => root !== '.')
      .map(({ root }) => `${root}/package.json`),
  ].filter((path) => tree.exists(path));
  const manifests = paths.map((path) => readJson<Manifest>(tree, path));
  const base = expoReactTypes(manifests);
  if (!base) return;
  const sdk = `~${base}`;
  const takes = (range: string | undefined) =>
    Boolean(range && validRange(range) && intersects(range, sdk));
  manifests.forEach((manifest, index) => {
    const own = declared(manifest, '@types/react');
    if (own && !takes(own)) return;
    for (const section of SECTIONS) {
      const range = manifest[section]?.[DOM_TYPES];
      if (!range || !takes(range)) continue;
      const lowest = minVersion(range)?.version ?? base;
      const next = `~${lt(lowest, base) ? base : lowest}`;
      if (range === next || !takesNewer(range, base)) continue;
      updateJson(tree, paths[index], (value: Manifest) => ({
        ...value,
        [section]: { ...value[section], [DOM_TYPES]: next },
      }));
      logger.info(
        `Set ${DOM_TYPES} to ${next} in ${paths[index]}, to go with the @types/react that Expo needs.`,
      );
    }
  });
}

/** Whether a range also takes a version after this minor one. */
function takesNewer(range: string, base: string): boolean {
  const [major, minor] = base.split('.').map(Number);
  return intersects(range, `>=${major}.${minor + 1}.0`);
}
