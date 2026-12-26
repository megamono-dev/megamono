import { type GeneratorCallback, type Tree } from '@nx/devkit';
import { relative, resolve, sep } from 'node:path';
import matter = require('gray-matter');
import { format } from 'prettier';
import {
  getTopicVocabulary,
  megamonoConfigSchema,
  readMegamonoConfig,
  type MegamonoConfig,
} from '../lib/config';
import { resolveDocsLayout, type DocsLayout } from '../lib/docs-layout';
import { blockedPath } from '../lib/blocked-path';
import {
  DOCS_INDEX_ARTIFACTS,
  generateDocsIndexes,
  isDocumentProjectName,
  renderDocsIndexes,
  repositoryDocumentSchema,
  validateRepositoryDocs,
  type RepositoryDocument,
} from '../lib/docs';
import {
  keepLineEndings,
  readArtifactRegistry,
  refreshDerivedArtifactHashesInTree,
} from '../lib/managed-artifacts';

export interface CommonRecordOptions {
  readonly project: string;
  readonly title: string;
  readonly topics?: readonly string[];
  readonly references?: readonly string[];
  readonly externalReferences?: readonly string[];
  readonly date?: string;
}

export interface RecordDefinition {
  readonly id: string;
  readonly path: string;
  readonly title: string;
  readonly data: Readonly<Record<string, unknown>>;
  readonly sections: readonly (string | RecordSection)[];
}

/** A section with its text. One without any starts as a TODO. */
export interface RecordSection {
  readonly title: string;
  readonly body: string;
}

export function normalizeSlug(value: string, label = 'value'): string {
  if (typeof value !== 'string' || !value.trim())
    throw new Error(`${label} must be a nonempty string.`);
  const slug = value
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  if (!slug) throw new Error(`${label} must contain a letter or number.`);
  return slug;
}

/**
 * A project as `projects` lists it, which is the name Nx has for it. IDs and
 * paths use the slug. A planned project's name, such as `Future Project`, can
 * only be listed as its slug.
 */
export function recordProjectName(value: string, label = 'project'): string {
  const projectSlug = normalizeSlug(value, label);
  const name = value.trim();
  return isDocumentProjectName(name) ? name : projectSlug;
}

export function dateParts(date = new Date()): {
  readonly iso: string;
  readonly compact: string;
} {
  const iso = date.toISOString().slice(0, 10);
  return { iso, compact: iso.replaceAll('-', '') };
}

function serializeYaml(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return JSON.stringify(value);
  if (typeof value === 'string') return JSON.stringify(value);
  if (typeof value === 'object') return JSON.stringify(value);
  return String(value);
}

export async function renderRecord(
  definition: RecordDefinition,
): Promise<string> {
  const frontMatter = Object.entries(definition.data)
    .map(([key, value]) => `${key}: ${serializeYaml(value)}`)
    .join('\n');
  const sections = definition.sections
    .map((section) =>
      typeof section === 'string'
        ? `## ${section}\n\nTODO`
        : `## ${section.title}\n\n${section.body}`,
    )
    .join('\n\n');
  return format(
    `---\n${frontMatter}\n---\n\n# ${definition.title}\n\n${sections}\n`,
    { parser: 'markdown' },
  );
}

export function listMarkdownPaths(tree: Tree, directory: string): string[] {
  const paths: string[] = [];
  const visit = (current: string) => {
    for (const child of tree.children(current)) {
      const path = current ? `${current}/${child}` : child;
      if (tree.isFile(path)) {
        if (path.endsWith('.md')) paths.push(path);
      } else {
        visit(path);
      }
    }
  };
  if (directory === '' || tree.exists(directory)) visit(directory);
  return paths.sort();
}

export function readRecordId(tree: Tree, path: string): string | undefined {
  return tree
    .read(path, 'utf8')
    ?.match(/^id:\s*["']?([^"'\s]+)["']?\s*$/m)?.[1];
}

export function readDocsGeneratorConfig(tree: Tree) {
  if (!tree.exists('megamono.json')) {
    throw new Error('megamono.json is missing. Run workspace-init first.');
  }
  let value: unknown;
  try {
    value = JSON.parse(tree.read('megamono.json', 'utf8') ?? '');
  } catch (error) {
    throw new Error('megamono.json is not valid JSON.', { cause: error });
  }
  const result = megamonoConfigSchema.safeParse(value);
  if (!result.success) throw new Error('megamono.json is invalid.');
  return result.data;
}

export function validateCommonOptions(
  tree: Tree,
  options: CommonRecordOptions,
): {
  /** The slug, for IDs and paths. */
  readonly project: string;
  /** The name to list in `projects`. */
  readonly projectName: string;
  readonly title: string;
  readonly topics: readonly string[];
  readonly references: readonly string[];
  readonly externalReferences: readonly string[];
  readonly isoDate: string;
  readonly compactDate: string;
  readonly docsRoot: string;
  readonly layout: DocsLayout;
} {
  const config = readDocsGeneratorConfig(tree);
  const project = normalizeSlug(options.project, 'project');
  if (typeof options.title !== 'string')
    throw new Error('title must be a nonempty string.');
  const title = options.title.trim();
  if (!title) throw new Error('title must not be empty.');
  const list = (
    values: readonly string[] | undefined,
    label: string,
  ): readonly string[] => {
    if (values === undefined) return [];
    if (
      !Array.isArray(values) ||
      values.some((value) => typeof value !== 'string' || !value.trim())
    )
      throw new Error(`${label} must be a list of nonempty strings.`);
    return values;
  };
  const topics = list(options.topics, 'topics');
  if (new Set(topics).size !== topics.length) {
    throw new Error('topics must not contain duplicates.');
  }
  const vocabulary = getTopicVocabulary(config);
  for (const topic of topics) {
    if (!vocabulary.has(topic)) {
      throw new Error(
        `Unknown topic ${topic}. Choose a built-in topic or add it to megamono.json topics.extend before generating the record. Available topics: ${[...vocabulary].sort().join(', ')}.`,
      );
    }
  }
  const references = list(options.references, 'references');
  const externalReferences = list(
    options.externalReferences,
    'externalReferences',
  );
  if (new Set(references).size !== references.length) {
    throw new Error('references must not contain duplicates.');
  }
  if (new Set(externalReferences).size !== externalReferences.length) {
    throw new Error('externalReferences must not contain duplicates.');
  }
  for (const reference of externalReferences) {
    if (!/^[a-z][a-z0-9-]*:[a-z0-9]+(?:-[a-z0-9]+)*$/.test(reference)) {
      throw new Error(`Invalid external reference ${reference}.`);
    }
  }
  const parsedDate = options.date
    ? new Date(`${options.date}T00:00:00Z`)
    : new Date();
  if (
    Number.isNaN(parsedDate.getTime()) ||
    (options.date && parsedDate.toISOString().slice(0, 10) !== options.date)
  ) {
    throw new Error(`Invalid date ${options.date}.`);
  }
  const { iso, compact } = dateParts(parsedDate);
  return {
    project,
    projectName: recordProjectName(options.project),
    title,
    topics,
    references,
    externalReferences,
    isoDate: iso,
    compactDate: compact,
    docsRoot: config.docs.root,
    layout: resolveDocsLayout(config),
  };
}

export async function writeRecord(
  tree: Tree,
  definition: RecordDefinition,
): Promise<boolean> {
  const content = await renderRecord(definition);
  if (tree.exists(definition.path)) {
    if (tree.read(definition.path, 'utf8') === content) return false;
    throw new Error(
      `Refusing to overwrite existing record ${definition.path}.`,
    );
  }
  const blocked = blockedPath(tree, definition.path);
  if (blocked) throw new Error(`Nothing was written: ${blocked}.`);
  const paths = listMarkdownPaths(tree, '');
  const duplicatePath = paths.find(
    (path) => readRecordId(tree, path) === definition.id,
  );
  if (duplicatePath) {
    throw new Error(
      `Document ID ${definition.id} already exists at ${duplicatePath}.`,
    );
  }
  const ids = new Set(
    paths.map((path) => readRecordId(tree, path)).filter(Boolean),
  );
  const references = definition.data.references as readonly string[];
  for (const reference of references ?? []) {
    if (!ids.has(reference))
      throw new Error(
        `Document reference ${reference} does not resolve. Create or correct the referenced record before generating ${definition.id}.`,
      );
  }
  tree.write(definition.path, content);
  return true;
}

/**
 * Put current indexes in the tree, with the records a generator just wrote, so
 * they're part of its change and a dry run lists them. `documents` are the ones
 * that were there before.
 */
export async function stageDocsIndexes(
  tree: Tree,
  config: MegamonoConfig,
  documents: readonly RepositoryDocument[],
  records: readonly RecordDefinition[],
): Promise<void> {
  const docsRoot = resolve(tree.root, config.docs.root);
  const added = records.map(({ path }): RepositoryDocument => {
    const source = tree.read(path, 'utf8') ?? '';
    const { content, data } = matter(source);
    const absolutePath = resolve(tree.root, path);
    return {
      absolutePath,
      relativePath: relative(docsRoot, absolutePath).split(sep).join('/'),
      archived: false,
      content,
      source,
      data: repositoryDocumentSchema.parse(data),
    };
  });
  const { artifacts } = readArtifactRegistry(tree);
  const ejected = new Set(
    artifacts
      .filter(({ state }) => state === 'ejected')
      .map(({ target }) => target),
  );
  for (const { path, content } of await renderDocsIndexes(tree.root, config, [
    ...documents,
    ...added,
  ])) {
    const target = relative(tree.root, path).split(sep).join('/');
    if (!ejected.has(target))
      tree.write(target, keepLineEndings(tree.read(target, 'utf8'), content));
  }
  if (artifacts.length > 0)
    refreshDerivedArtifactHashesInTree(tree, DOCS_INDEX_ARTIFACTS);
}

export function docsIndexCallback(
  tree: Tree,
  docsRoot: string,
): GeneratorCallback {
  return async () => {
    const config = await readMegamonoConfig(tree.root);
    const result = await validateRepositoryDocs(tree.root, config, docsRoot);
    if (
      result.diagnostics.some((diagnostic) => diagnostic.severity === 'error')
    ) {
      throw new Error('Generated document failed repository validation.');
    }
    await generateDocsIndexes(tree.root, config, result.documents, docsRoot);
  };
}
