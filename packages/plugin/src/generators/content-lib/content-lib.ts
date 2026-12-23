import type { Tree } from '@nx/devkit';
import { updatesAgentsMap } from '../../lib/agents/generator';
import { createContentCollection } from '../content-collection';
import type { ContentLibGeneratorSchema } from './schema';

async function generateContentLibrary(
  tree: Tree,
  options: ContentLibGeneratorSchema,
): Promise<void> {
  createContentCollection(tree, options.name);
}

export const contentLibGenerator = updatesAgentsMap(generateContentLibrary);

export default contentLibGenerator;
