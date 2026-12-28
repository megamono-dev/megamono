import { listWorktrees } from '../../git-worktrees.js';
import { withoutHome } from '../../run-tool.js';
import { staleWorktrees, type StaleWorktree } from '../../worktree-state.js';
import type { TidyFix } from '../types';

export const STALE_WORKTREE = 'stale-worktree';

const WHY = {
  merged: () => 'is merged',
  unused: (days = 0) => `hasn't been used for ${days} days`,
  gone: () => 'has no folder any more',
} as const satisfies Record<StaleWorktree['reason'], (days?: number) => string>;

/** Finished worktrees. Only a person knows whether one can go. */
export const staleWorktree: TidyFix = {
  id: STALE_WORKTREE,
  group: 'worktrees',
  codes: [STALE_WORKTREE],
  find({ root, now }) {
    return staleWorktrees(root, listWorktrees(root) ?? [], now.getTime()).map(
      ({ worktree: { path, branch }, reason, days }) => ({
        source: 'survey',
        code: STALE_WORKTREE,
        message: `The worktree ${branch ?? withoutHome(path)} ${WHY[reason](days)}`,
        // What the command takes. A path that needs quotes is left to people.
        subject: reason === 'gone' ? undefined : (branch ?? path),
      }),
    );
  },
  plan({ subject }) {
    if (!subject)
      return {
        safe: false,
        next: 'Make Git forget it.',
        command: 'git worktree prune',
      };
    return {
      safe: false,
      next: 'Remove it if you no longer need it. The command shows a plan first.',
      ...(/^[\w@./+-]+$/.test(subject)
        ? { command: `megamono worktree remove ${subject}` }
        : {}),
    };
  },
};
