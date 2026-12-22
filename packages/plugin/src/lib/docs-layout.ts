/**
 * Where specs and plans live. Everything that builds, reads or checks one of
 * their paths goes through this file, so the two layouts are described once.
 */

export const DOCS_LAYOUTS = ['nested', 'flat'] as const;
export type DocsLayout = (typeof DOCS_LAYOUTS)[number];

/** The document types a layout applies to. The others have no project folder. */
export const PROJECT_DOCUMENT_DIRECTORIES = {
  spec: 'specs',
  plan: 'plans',
} as const;
export type ProjectDocumentType = keyof typeof PROJECT_DOCUMENT_DIRECTORIES;

/** Files in the docs folders that are never read as documents. */
export const RESERVED_DOCUMENT_NAMES: ReadonlySet<string> = new Set([
  'README.md',
  'OVERVIEW.md',
  'INDEX.md',
]);

interface LayoutConfig {
  readonly docs: { readonly root: string; readonly layout?: DocsLayout };
}

export interface IdentifiedDocument {
  readonly id: string;
  readonly type: string;
  readonly projects: readonly string[];
}

/** The layout in use. A repository that hasn't chosen one is nested. */
export function resolveDocsLayout(config: LayoutConfig): DocsLayout {
  return config.docs.layout ?? 'nested';
}

export function isProjectDocumentType(
  type: string,
): type is ProjectDocumentType {
  return type in PROJECT_DOCUMENT_DIRECTORIES;
}

/** The form a project name takes in IDs and paths: `@acme/web` is `acme-web`. */
export function projectSlug(name: string): string {
  return name
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

/**
 * The project a spec or plan belongs to, read from its ID. A plan's project and
 * title can both hold eight digits, so the front matter's projects decide which
 * date in the ID is the real one.
 */
export function documentProject({
  id,
  type,
  projects,
}: IdentifiedDocument): string | undefined {
  if (type === 'spec') return /^spec-(.+)-\d{4}$/.exec(id)?.[1];
  if (type !== 'plan') return undefined;
  const candidates = [...id.matchAll(/-(?=\d{8}-.)/g)]
    .map((match) => id.slice('plan-'.length, match.index))
    .filter(Boolean);
  const declared = new Set(projects.map(projectSlug));
  return (
    candidates.find((candidate) => declared.has(candidate)) ?? candidates[0]
  );
}

export interface ProjectDocumentLocation {
  readonly layout: DocsLayout;
  readonly type: ProjectDocumentType;
  readonly project: string;
  /** The name without its project, such as `00-contract.md`. */
  readonly name: string;
  readonly archived?: boolean;
  /** Prefix the path with the docs root. Left out, it's relative to it. */
  readonly docsRoot?: string;
}

/** The path of a spec or plan in either layout. */
export function projectDocumentPath({
  layout,
  type,
  project,
  name,
  archived = false,
  docsRoot,
}: ProjectDocumentLocation): string {
  return [
    ...(docsRoot ? [docsRoot] : []),
    ...(archived ? ['archives'] : []),
    PROJECT_DOCUMENT_DIRECTORIES[type],
    layout === 'nested'
      ? `${project}/${name}`
      : `${project}-${name.replaceAll('/', '-')}`,
  ].join('/');
}

/** Every project a set of specs and plans belongs to, as slugs. */
export function documentProjects(
  documents: readonly { readonly data: IdentifiedDocument }[],
): ReadonlySet<string> {
  return new Set(documents.flatMap(({ data }) => documentProject(data) ?? []));
}

/** The folder to look in for one project's specs or plans. */
export function projectDocumentDirectory(
  layout: DocsLayout,
  type: ProjectDocumentType,
  project: string,
  docsRoot: string,
): string {
  const directory = `${docsRoot}/${PROJECT_DOCUMENT_DIRECTORIES[type]}`;
  return layout === 'nested' ? `${directory}/${project}` : directory;
}

/** The path below `specs/` or `plans/`, in the docs or their archives. */
function pathInType(relativePath: string): readonly string[] {
  const segments = relativePath.split('/');
  return segments.slice(segments[0] === 'archives' ? 2 : 1);
}

/**
 * The name of a document without its project, whichever layout its path uses.
 * `knownProjects` lets a file in another project's folder leave that folder.
 */
export function projectDocumentName(
  relativePath: string,
  project: string,
  knownProjects: ReadonlySet<string> = new Set(),
): string {
  const segments = pathInType(relativePath);
  if (segments.length === 1) {
    const [name] = segments;
    const prefix = `${project}-`;
    return name.startsWith(prefix) && name !== `${prefix}.md`
      ? name.slice(prefix.length)
      : name;
  }
  if (segments.length > 2 && segments[0].startsWith('@')) {
    const scoped = projectSlug(`${segments[0]}/${segments[1]}`);
    if (scoped === project || knownProjects.has(scoped))
      return segments.slice(2).join('/');
  }
  return (
    segments[0] === project || knownProjects.has(segments[0])
      ? segments.slice(1)
      : segments
  ).join('/');
}

/** The path pattern to show people and agents, such as in a skill or message. */
export function docsLayoutPattern(
  layout: DocsLayout,
  type: ProjectDocumentType,
  docsRoot = 'docs',
): string {
  return projectDocumentPath({
    layout,
    type,
    project: '<project>',
    name: type === 'spec' ? 'NN-<slug>.md' : '<date>-<slug>.md',
    docsRoot,
  });
}

/** True when a spec or plan sits where the layout puts its project. */
export function isInLayout(
  relativePath: string,
  project: string,
  layout: DocsLayout,
): boolean {
  const segments = pathInType(relativePath);
  return layout === 'nested'
    ? segments.length > 1 && segments[0] === project
    : segments.length === 1 && segments[0].startsWith(`${project}-`);
}

/** Says why a spec or plan is in the wrong place, and how to put that right. */
export function misplacedDocumentMessage(
  document: {
    readonly relativePath: string;
    readonly data: IdentifiedDocument;
  },
  layout: DocsLayout,
  docsRoot = 'docs',
  knownProjects?: ReadonlySet<string>,
): string | undefined {
  const { data, relativePath } = document;
  if (!isProjectDocumentType(data.type)) return undefined;
  const project = documentProject(data);
  // An ID that names no project is already reported as docs-id-format.
  if (!project || isInLayout(relativePath, project, layout)) return undefined;
  const destination = projectDocumentPath({
    layout,
    type: data.type,
    project,
    name: projectDocumentName(relativePath, project, knownProjects),
    archived: relativePath.startsWith('archives/'),
    docsRoot,
  });
  const other = layout === 'nested' ? 'flat' : 'nested';
  return [
    `${docsRoot}/${relativePath} belongs at ${destination}, because docs are ${layout}${layout === 'nested' ? ' unless docs.layout says otherwise' : ' in megamono.json'}.`,
    `To move it and update its links, preview with "nx run megamono-docs:relayout --to=${layout}".`,
    isInLayout(relativePath, project, other)
      ? `If this repository is ${other} on purpose, set docs.layout to "${other}" in megamono.json instead.`
      : `If you'd rather have ${other} docs, use --to=${other} instead.`,
  ].join(' ');
}

/** Says when a spec or plan leaves its own project out of `projects`. */
export function undeclaredProjectMessage(
  data: IdentifiedDocument,
): string | undefined {
  if (!isProjectDocumentType(data.type)) return undefined;
  const project = documentProject(data);
  if (!project || data.projects.map(projectSlug).includes(project))
    return undefined;
  return `${data.id} is for ${project}, but its projects list doesn't include it. Add "${project}" to projects.`;
}

/**
 * The layout for a new repository: flat while it has one product scope, nested
 * from two. `shared` isn't a product.
 */
export function initialDocsLayout(scopes: Iterable<string>): DocsLayout {
  const products = new Set(scopes);
  products.delete('shared');
  return products.size > 1 ? 'nested' : 'flat';
}
