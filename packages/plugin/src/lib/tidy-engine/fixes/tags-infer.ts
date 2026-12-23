import type { ProjectGraphProjectNode } from '@nx/devkit';
import { posix } from 'node:path';
import { addToJsonList } from '../json-edit';
import type { TidyContext, TidyFix } from '../types';

/** What each platform plugin leaves on the projects it finds. */
const PLUGIN_PLATFORMS: Readonly<Record<string, string>> = {
  '@megamono/nx-apple': 'platform:apple',
  '@megamono/nx-cargo': 'platform:rust',
  '@megamono/nx-cloudflare': 'platform:worker',
  '@megamono/nx-extension': 'platform:extension',
  '@megamono/nx-laravel': 'platform:php',
};
const METADATA_PLATFORMS: Readonly<Record<string, string>> = {
  'megamono:cloudflare': 'platform:worker',
  'megamono:composer': 'platform:php',
  'megamono:extension': 'platform:extension',
};

function pluginPlatform({ data }: ProjectGraphProjectNode): string | undefined {
  const platforms = new Set([
    ...Object.values(data.targets ?? {}).flatMap(
      ({ executor }) => PLUGIN_PLATFORMS[executor?.split(':')[0] ?? ''] ?? [],
    ),
    ...Object.keys(data.metadata ?? {}).flatMap(
      (key) => METADATA_PLATFORMS[key] ?? [],
    ),
  ]);
  return platforms.size === 1 ? [...platforms][0] : undefined;
}

/** The one tag this project must have, or undefined when it's a choice. */
function impliedTag(
  family: string | undefined,
  node: ProjectGraphProjectNode,
): string | undefined {
  switch (family) {
    case 'platform':
      return pluginPlatform(node);
    case 'type':
      return node.data.projectType === 'application' ? 'type:app' : undefined;
    case 'visibility':
      return 'visibility:internal';
    default:
      return undefined;
  }
}

function tagsFile(
  root: string,
  { tree }: TidyContext,
): { readonly path: string; readonly keys: readonly string[] } | undefined {
  const at = (name: string) => posix.join(root, name);
  if (tree.isFile(at('project.json')))
    return { path: at('project.json'), keys: ['tags'] };
  if (tree.isFile(at('package.json')))
    return { path: at('package.json'), keys: ['nx', 'tags'] };
  return undefined;
}

/** Keeps the graph in step, for the fixes that read tags after this one. */
function addTag(
  context: TidyContext,
  { name }: ProjectGraphProjectNode,
  tag: string,
): void {
  const { graph } = context;
  const node = graph.nodes[name];
  const tags = [...new Set([...(node.data.tags ?? []), tag])];
  context.graph = {
    ...graph,
    nodes: {
      ...graph.nodes,
      [name]: { ...node, data: { ...node.data, tags } },
    },
  };
}

/** Adds a tag that has only one possible value. It never guesses a scope. */
export const tagsInfer: TidyFix = {
  id: 'tags-infer',
  group: 'tags',
  codes: ['require-tags'],
  reviewIn: ['migration'],
  headline: (count) => `${count} tags with one possible value`,
  plan({ project, subject }, context) {
    const node = project ? context.graph.nodes[project] : undefined;
    const tag = node && impliedTag(subject, node);
    if (!tag) return;
    const file = tagsFile(node.data.root, context);
    if (!file || context.ownership(file.path) !== 'repository') return;
    const edit = () => {
      const source = context.tree.read(file.path, 'utf8') ?? '';
      return addToJsonList(source, file.keys, tag);
    };
    if (edit() === undefined) return;
    return {
      safe: true,
      summary: `${project}: add ${tag}`,
      apply: (tree) => {
        const next = edit();
        if (next === undefined) return;
        tree.write(file.path, next);
        addTag(context, node, tag);
      },
    };
  },
};
