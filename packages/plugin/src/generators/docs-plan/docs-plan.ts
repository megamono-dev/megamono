import type { GeneratorCallback, Tree } from '@nx/devkit';
import { projectDocumentPath } from '../../lib/docs-layout';
import {
  docsIndexCallback,
  normalizeSlug,
  readDocsGeneratorConfig,
  recordProjectName,
  validateCommonOptions,
  writeRecord,
  type RecordDefinition,
} from '../docs-record';
import type { DocsPlanGeneratorSchema } from './schema';

/**
 * The plan that `docs-plan` writes. `projects` is for a generator that plans
 * work on more than the project it's filed under.
 */
export function planRecord(
  tree: Tree,
  options: DocsPlanGeneratorSchema,
  projects?: readonly string[],
): RecordDefinition {
  const common = validateCommonOptions(tree, {
    ...options,
    topics: options.topics ?? ['plans'],
  });
  const slug = normalizeSlug(common.title, 'title');
  const id = `plan-${common.project}-${common.compactDate}-${slug}`;
  return {
    id,
    path: projectDocumentPath({
      layout: common.layout,
      type: 'plan',
      project: common.project,
      name: `${common.compactDate}-${slug}.md`,
      docsRoot: common.docsRoot,
    }),
    title: common.title,
    data: {
      id,
      type: 'plan',
      status: 'backlog',
      visibility: 'internal',
      projects: projects
        ? projects.map((project) => recordProjectName(project))
        : [common.projectName],
      topics: common.topics,
      summary: common.title,
      date: common.isoDate,
      supersedes: null,
      references: common.references,
      external_references: common.externalReferences,
    },
    sections: ['Outcome', 'Work', 'Verification'],
  };
}

export async function docsPlanGenerator(
  tree: Tree,
  options: DocsPlanGeneratorSchema,
): Promise<GeneratorCallback> {
  await writeRecord(tree, planRecord(tree, options));
  return docsIndexCallback(tree, readDocsGeneratorConfig(tree).docs.root);
}

export default docsPlanGenerator;
