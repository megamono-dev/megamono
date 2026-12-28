import type { TidyFix } from '../types';

const PNPM_WORKSPACE = 'pnpm-workspace.yaml';
const SETTING = /^virtualStoreType:[ \t]*["']?([\w-]*)/m;

/** Makes pnpm share packages, when `worktrees.packages` is `global-store`. */
export const setGlobalStore: TidyFix = {
  id: 'set-global-store',
  group: 'cache',
  codes: ['pnpm-global-store'],
  find({ config, tree }) {
    if (
      config.worktrees?.packages !== 'global-store' ||
      config.conventions.packageManager !== 'pnpm' ||
      SETTING.exec(tree.read(PNPM_WORKSPACE, 'utf8') ?? '')?.[1] === 'global'
    )
      return [];
    return [
      {
        source: 'survey',
        code: 'pnpm-global-store',
        message: `${PNPM_WORKSPACE} doesn't have virtualStoreType: global, which worktrees.packages in megamono.json asks for`,
        path: PNPM_WORKSPACE,
      },
    ];
  },
  plan(_, { tree }) {
    const source = tree.read(PNPM_WORKSPACE, 'utf8');
    const current = source === null ? undefined : SETTING.exec(source)?.[1];
    if (source === null || current !== undefined)
      return {
        safe: false,
        next: current
          ? `It's ${current} now. Change it to global, or set worktrees.packages to per-worktree in megamono.json.`
          : `Add virtualStoreType: global to ${PNPM_WORKSPACE}.`,
      };
    return {
      safe: true,
      summary: `Add virtualStoreType: global to ${PNPM_WORKSPACE}. The next pnpm install links packages from one shared folder`,
      apply: (staged) => {
        const text = staged.read(PNPM_WORKSPACE, 'utf8') ?? '';
        if (SETTING.test(text)) return;
        staged.write(
          PNPM_WORKSPACE,
          `${text}${text === '' || text.endsWith('\n') ? '' : '\n'}virtualStoreType: global\n`,
        );
      },
    };
  },
};
