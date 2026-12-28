import {
  LEGACY_CACHE_DIRECTORY,
  readNxSettings,
} from '../../nx-cache/location';
import { removeJsonProperty } from '../json-edit';
import type { TidyFix } from '../types';

const NX_JSON = 'nx.json';

/** Takes out the old default. Any other folder is somebody's choice. */
export const removeLegacyCacheDirectory: TidyFix = {
  id: 'remove-legacy-cache-directory',
  group: 'cache',
  codes: ['nx-cache-directory-set'],
  plan(_, { root, tree }) {
    if (readNxSettings(root).own.cacheDirectory !== LEGACY_CACHE_DIRECTORY)
      return;
    const edit = () =>
      removeJsonProperty(tree.read(NX_JSON, 'utf8') ?? '', 'cacheDirectory');
    if (edit() === undefined) return;
    return {
      safe: true,
      summary: `Remove "cacheDirectory": "${LEGACY_CACHE_DIRECTORY}" from ${NX_JSON}, so every checkout shares one cache`,
      apply: (staged) => {
        const next = edit();
        if (next !== undefined) staged.write(NX_JSON, next);
      },
    };
  },
};
