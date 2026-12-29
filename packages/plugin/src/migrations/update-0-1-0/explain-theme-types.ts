import { getProjects, logger, type Tree } from '@nx/devkit';
import { compilerOptions, infersTypecheck } from '../../lib/tsconfig';

/**
 * From 0.1.0-next.0, which left the shared theme with the Node module settings
 * that Nx gives a library. Chakra UI's types can't be read with those, so
 * `typecheck` fails there and for every app that uses the theme. An upgrade
 * never edits a repository's projects, so this only says what to change.
 */
export default async function explainThemeTypes(tree: Tree): Promise<void> {
  const inferred = infersTypecheck(tree);
  for (const { root, targets } of getProjects(tree).values()) {
    if (!inferred && !targets?.typecheck) continue;
    const theme = tree.read(`${root}/src/lib/system.ts`, 'utf8') ?? '';
    if (!/\bcreateSystem\b[^;]*from ['"]@chakra-ui\/react['"]/.test(theme))
      continue;

    const path = `${root}/tsconfig.lib.json`;
    const { options, complete } = compilerOptions(tree, path);
    // A `module` for Node also sets how modules are found.
    const resolution = options.moduleResolution ?? options.module ?? '';
    if (!complete || !/^node(?:1[68]|20|next)$/i.test(resolution)) continue;
    const lines = [
      '"module": "ESNext",',
      '"moduleResolution": "Bundler",',
      // Some of the types that Chakra UI installs have errors of their own.
      ...(options.skipLibCheck ? [] : ['"skipLibCheck": true,']),
    ];
    logger.info(
      `\`typecheck\` fails in \`${root}\`, because its settings can't read Chakra UI's types. In the \`compilerOptions\` of \`${path}\`, set:\n\n${lines.map((line) => `    ${line}`).join('\n')}\n`,
    );
  }
}
