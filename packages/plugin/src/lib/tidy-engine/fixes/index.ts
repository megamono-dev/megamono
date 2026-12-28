import type { TidyFix } from '../types';
import { agentsMap } from './agents-map';
import { docsArchiveTerminal } from './docs-archive-terminal';
import { docsIndex } from './docs-index';
import { docsPruneExpired } from './docs-prune-expired';
import { managedRefresh } from './managed-refresh';
import { removeLegacyCacheDirectory } from './remove-legacy-cache-directory';
import { setGlobalStore } from './set-global-store';
import { setMaxCacheSize } from './set-max-cache-size';
import { staleWorktree } from './stale-worktree';
import { tagsInfer } from './tags-infer';
import { topicsExtend } from './topics-extend';

/**
 * Every fix `megamono tidy` knows, in the order it plans and applies them. To
 * add one, write it in its own file here and add one line to this list.
 */
export const TIDY_FIXES: readonly TidyFix[] = [
  docsIndex,
  docsArchiveTerminal,
  docsPruneExpired,
  managedRefresh,
  tagsInfer,
  topicsExtend,
  removeLegacyCacheDirectory,
  setMaxCacheSize,
  setGlobalStore,
  staleWorktree,
  agentsMap,
];
