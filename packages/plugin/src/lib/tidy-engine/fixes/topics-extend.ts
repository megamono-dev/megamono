import { addToJsonList } from '../json-edit';
import type { TidyFix } from '../types';

const CONFIG_PATH = 'megamono.json';

/** Adds a topic that an accepted document already uses. */
export const topicsExtend: TidyFix = {
  id: 'topics-extend',
  group: 'docs',
  codes: ['docs-topic-vocabulary'],
  headline: (count) => `${count} uses of topics that accepted documents have`,
  plan({ subject }, context) {
    if (
      !subject ||
      !context.documents.some(
        ({ data }) =>
          data.status === 'accepted' && data.topics.includes(subject),
      )
    )
      return;
    const edit = () =>
      addToJsonList(
        context.tree.read(CONFIG_PATH, 'utf8') ?? '',
        ['topics', 'extend'],
        subject,
      );
    if (edit() === undefined) return;
    return {
      safe: true,
      summary: `Add the topic "${subject}" to ${CONFIG_PATH}`,
      apply: (tree) => {
        const next = edit();
        if (next !== undefined) tree.write(CONFIG_PATH, next);
      },
    };
  },
};
