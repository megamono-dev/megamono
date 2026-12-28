import { DEFAULT_CACHE_SIZE } from '../../config';
import { readNxSettings } from '../../nx-cache/location';
import { setJsonString } from '../json-edit';
import type { TidyContext, TidyFix } from '../types';

const NX_JSON = 'nx.json';

/** Nothing without a `cache` block: then the size is Nx's to choose. */
const wantedSize = ({ config }: TidyContext) =>
  config.cache && (config.cache.maxSize ?? DEFAULT_CACHE_SIZE);

/** Writes `cache.maxSize` from megamono.json to nx.json. */
export const setMaxCacheSize: TidyFix = {
  id: 'set-max-cache-size',
  group: 'cache',
  codes: ['nx-max-cache-size'],
  find(context) {
    const size = wantedSize(context);
    return !size ||
      !context.tree.exists(NX_JSON) ||
      readNxSettings(context.root).own.maxCacheSize === size
      ? []
      : [
          {
            source: 'survey',
            code: 'nx-max-cache-size',
            message: `maxCacheSize in ${NX_JSON} isn't ${size}, which megamono.json asks for`,
            path: NX_JSON,
          },
        ];
  },
  plan(_, context) {
    const { tree } = context;
    const size = wantedSize(context);
    if (!size) return;
    const edit = () =>
      setJsonString(tree.read(NX_JSON, 'utf8') ?? '', 'maxCacheSize', size);
    if (edit() === undefined) return;
    return {
      safe: true,
      summary: `Set maxCacheSize to ${size} in ${NX_JSON}`,
      apply: (staged) => {
        const next = edit();
        if (next !== undefined) staged.write(NX_JSON, next);
      },
    };
  },
};
