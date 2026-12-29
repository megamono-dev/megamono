import { logger, readJson, type Tree } from '@nx/devkit';
import { agentNxInTree } from '../../lib/package-manager';

const TYPES_FIRST =
  'If this upgrade also names type changes for your tests or your theme, make those first.';

/** The content of each workflow, by its path. */
export function readWorkflows(tree: Tree): ReadonlyMap<string, string> {
  const folder = '.github/workflows';
  return new Map(
    tree
      .children(folder)
      .filter((name) => /\.ya?ml$/.test(name))
      .map((name) => {
        const path = `${folder}/${name}`;
        return [path, tree.read(path, 'utf8') ?? ''];
      }),
  );
}

/**
 * From 0.1.0-next.0 or 0.1.0-next.1, where CI left out `typecheck`. The refresh
 * adds it to Megamono's own workflow when nobody has edited that. Any other one
 * stays as it is, so this says what to change there.
 */
export function explainCiTypecheck(
  tree: Tree,
  before: ReadonlyMap<string, string>,
): void {
  const workflows = [...readWorkflows(tree)];
  const refreshed = workflows.filter(
    ([path, source]) =>
      runsTypecheck(source) && !runsTypecheck(before.get(path) ?? source),
  );
  for (const [path] of refreshed)
    logger.info(
      `CI now runs \`typecheck\` too, in \`${path}\`, so it can fail where it passed before. ${TYPES_FIRST} Then run \`${agentNxInTree(tree)} run-many -t typecheck\` before you push.`,
    );
  if (!adoptedCi(tree) || workflows.some(([, source]) => runsTypecheck(source)))
    return;
  for (const [path, source] of workflows)
    source.split('\n').forEach((line, index) => {
      const targets = withTypecheck(line);
      if (targets)
        logger.info(
          `CI doesn't run \`typecheck\`, so it can pass when types are wrong. On line ${index + 1} of \`${path}\`, change \`${targets.from}\` to \`${targets.to}\`. ${TYPES_FIRST}`,
        );
    });
}

const runsTypecheck = (source: string) => /\btypecheck\b/.test(source);

function adoptedCi(tree: Tree): boolean {
  try {
    const { adoption } = readJson<{ adoption?: { modules?: unknown } }>(
      tree,
      'megamono.json',
    );
    return Array.isArray(adoption?.modules) && adoption.modules.includes('ci');
  } catch {
    // The refresh has already said that it can't read this file.
    return false;
  }
}

/** The targets of an Nx command that lints, tests and builds, with one more. */
function withTypecheck(line: string): { from: string; to: string } | undefined {
  const [, option, list] =
    /\bnx (?:-- )?(?:affected|run-many)\b.*? ((?:-t|--targets?)[ =])((?:[\w:-]+(?:,| (?!-)))*[\w:-]+)/.exec(
      line,
    ) ?? [];
  if (!list) return undefined;
  const separator = list.includes(',') ? ',' : ' ';
  const targets = list.split(separator);
  if (!['lint', 'test', 'build'].every((name) => targets.includes(name)))
    return undefined;
  const added = targets.flatMap((name) =>
    name === 'lint' ? [name, 'typecheck'] : [name],
  );
  return { from: option + list, to: option + added.join(separator) };
}
