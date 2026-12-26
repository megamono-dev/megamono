import type { GeneratorCallback, Tree } from '@nx/devkit';
import {
  projectDocumentDirectory,
  projectDocumentPath,
  projectSlug,
} from '../../lib/docs-layout';
import {
  docsIndexCallback,
  listMarkdownPaths,
  normalizeSlug,
  readDocsGeneratorConfig,
  readRecordId,
  recordProjectName,
  validateCommonOptions,
  writeRecord,
  type RecordDefinition,
} from '../docs-record';
import type { DocsSpecGeneratorSchema } from './schema';

function normalizeArchitecture(
  projects: readonly string[],
  options: DocsSpecGeneratorSchema,
) {
  // An edge can use the slug of a project that's listed by its full name.
  const endpoint = (value: string, label: string) => {
    const name = recordProjectName(value, label);
    return projects.includes(name)
      ? name
      : (projects.find(
          (project) => projectSlug(project) === projectSlug(name),
        ) ?? name);
  };
  const normalizeEdges = (
    edges: DocsSpecGeneratorSchema['allowedDependencies'],
    label: string,
  ) =>
    (edges ?? []).map((edge) => ({
      from: endpoint(edge.from, `${label} from`),
      to: endpoint(edge.to, `${label} to`),
    }));
  const allowed = normalizeEdges(
    options.allowedDependencies,
    'allowed dependency',
  );
  const forbidden = normalizeEdges(
    options.forbiddenDependencies,
    'forbidden dependency',
  );
  const requested =
    options.allowedDependencies !== undefined ||
    options.forbiddenDependencies !== undefined;
  if (!requested) return undefined;
  if (allowed.length + forbidden.length === 0) {
    throw new Error('Architecture must declare at least one dependency edge.');
  }
  const projectNames = new Set(projects);
  const seen = new Map<string, 'allowed' | 'forbidden'>();
  for (const [kind, edges] of [
    ['allowed', allowed],
    ['forbidden', forbidden],
  ] as const) {
    for (const edge of edges) {
      const fingerprint = `${edge.from}->${edge.to}`;
      if (edge.from === edge.to) {
        throw new Error(
          `Architecture dependency ${fingerprint} is a self-edge.`,
        );
      }
      if (!projectNames.has(edge.from) || !projectNames.has(edge.to)) {
        throw new Error(
          `Architecture dependency ${fingerprint} must reference a project in projects.`,
        );
      }
      const previous = seen.get(fingerprint);
      if (previous) {
        throw new Error(
          `Architecture dependency ${fingerprint} is ${previous === kind ? 'duplicated' : 'both allowed and forbidden'}.`,
        );
      }
      seen.set(fingerprint, kind);
    }
  }
  return {
    allowed_dependencies: allowed,
    forbidden_dependencies: forbidden,
  };
}

/** The spec that `docs-spec` writes, with its number and path. */
export function specRecord(
  tree: Tree,
  options: DocsSpecGeneratorSchema,
): RecordDefinition {
  const rawTitle = options.title ?? `${options.project} specification`;
  const common = validateCommonOptions(tree, {
    ...options,
    title: rawTitle,
    topics: options.topics ?? ['architecture'],
  });
  const projects = (options.projects ?? [common.projectName]).map((project) =>
    recordProjectName(project),
  );
  // The project in a spec's ID always belongs in its projects list.
  if (!projects.map(projectSlug).includes(common.project))
    projects.unshift(common.projectName);
  if (new Set(projects).size !== projects.length) {
    throw new Error('projects must not contain duplicates.');
  }
  const architecture = normalizeArchitecture(projects, options);
  const slug = normalizeSlug(rawTitle, 'title');
  const pathFor = (name: string) =>
    projectDocumentPath({
      layout: common.layout,
      type: 'spec',
      project: common.project,
      name,
      docsRoot: common.docsRoot,
    });
  const directory = projectDocumentDirectory(
    common.layout,
    'spec',
    common.project,
    common.docsRoot,
  );
  // Both layouts end a name in NN-<slug>.md. What comes before it is the
  // project's folder or prefix.
  const pathPrefix = pathFor('');
  const existingPath = listMarkdownPaths(tree, directory).find(
    (path) =>
      path.startsWith(pathPrefix) &&
      new RegExp(`^(?:.*/)?\\d+-${slug}\\.md$`).test(
        path.slice(pathPrefix.length),
      ) &&
      // A flat prefix can also match a longer project name: web- and web-2-.
      (common.layout === 'nested' ||
        readRecordId(tree, path)?.startsWith(`spec-${common.project}-`)),
  );
  let number: number;
  if (existingPath) {
    const existingId = readRecordId(tree, existingPath);
    const match = existingId?.match(
      new RegExp(`^spec-${common.project}-(\\d{4})$`),
    );
    if (!match) {
      throw new Error(
        `Existing spec path ${existingPath} does not declare the expected project ID.`,
      );
    }
    number = Number(match[1]);
  } else {
    // Archived specs keep their numbers, wherever either layout put them.
    const numbers = listMarkdownPaths(tree, common.docsRoot)
      .map((path) => readRecordId(tree, path))
      .flatMap((id) => {
        const match = id?.match(
          new RegExp(`^spec-${common.project}-(\\d{4})$`),
        );
        return match ? [Number(match[1])] : [];
      });
    number = numbers.length === 0 ? 0 : Math.max(...numbers) + 1;
  }
  const displayNumber = String(number).padStart(2, '0');
  const idNumber = String(number).padStart(4, '0');
  return {
    id: `spec-${common.project}-${idNumber}`,
    path: existingPath ?? pathFor(`${displayNumber}-${slug}.md`),
    title: `${displayNumber} — ${common.title}`,
    data: {
      id: `spec-${common.project}-${idNumber}`,
      type: 'spec',
      status: 'draft',
      visibility: 'internal',
      projects,
      topics: common.topics,
      summary: common.title,
      date: common.isoDate,
      supersedes: null,
      references: common.references,
      external_references: common.externalReferences,
      ...(architecture ? { architecture } : {}),
    },
    sections: ['Intent', 'Scope', 'Failure behavior', 'Acceptance criteria'],
  };
}

export async function docsSpecGenerator(
  tree: Tree,
  options: DocsSpecGeneratorSchema,
): Promise<GeneratorCallback> {
  await writeRecord(tree, specRecord(tree, options));
  return docsIndexCallback(tree, readDocsGeneratorConfig(tree).docs.root);
}

export default docsSpecGenerator;
