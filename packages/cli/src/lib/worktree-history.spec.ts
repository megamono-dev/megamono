import { execFileSync } from 'node:child_process';
import {
  appendFileSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { gitEnvironment } from './git-worktrees.js';
import { worktreeHistory } from './worktree-history.js';

// Each test runs Git dozens of times.
vi.setConfig({ testTimeout: 60_000 });

let base: string;
let root: string;
/** A worktree without a branch, at the first commit. */
let tree: string;

const git = (args: readonly string[], cwd = tree) =>
  execFileSync('git', [...args], {
    cwd,
    encoding: 'utf8',
    env: {
      ...gitEnvironment(),
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: join(base, 'gitconfig'),
      GIT_EDITOR: 'true',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
/** For a command that stops at a conflict. */
const tryGit = (args: readonly string[]) => {
  expect(() => git(args)).toThrow();
};
function commit(message: string, file = message, cwd = tree): string {
  writeFileSync(join(cwd, file), `${message}\n`);
  git(['add', '-A'], cwd);
  git(['commit', '-q', '-m', message], cwd);
  return git(['rev-parse', 'HEAD'], cwd);
}
const history = (deletedBranch?: string) =>
  worktreeHistory(
    tree,
    { name: 'main', ref: 'refs/heads/main' },
    deletedBranch,
  );
const sorted = (commits: readonly string[] = []) => [...commits].sort();
const nothing = { leftBehind: [], replaced: [], refs: [] };
/** A branch in the main checkout that conflicts in the file `both`. */
function theirs() {
  git(['switch', '-q', '-c', 'theirs'], root);
  commit('Theirs', 'both', root);
}

function start(...options: string[]) {
  root = join(base, `shop${options.length}`);
  tree = join(base, `tree${options.length}`);
  git(['init', '-q', '-b', 'main', ...options, root], base);
  commit('Start', 'start', root);
  git(['worktree', 'add', '-q', '--detach', tree], root);
}

beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'megamono-history-')));
  writeFileSync(
    join(base, 'gitconfig'),
    '[user]\n\tname = Fixture\n\temail = f@example.com\n',
  );
  start();
});
afterEach(() => rmSync(base, { recursive: true, force: true }));

describe('commits that someone moved away from', () => {
  it('finds the last one of each line of work', () => {
    expect(history()).toEqual(nothing);
    commit('One');
    const two = commit('Two');
    // What's checked out has checks of its own.
    expect(history()).toEqual(nothing);
    git(['switch', '-q', '--detach', 'main']);
    const three = commit('Three');
    git(['switch', '-q', '-c', 'feat', 'main']);
    expect(sorted(history()?.leftBehind)).toEqual(sorted([two, three]));
  });

  it.each([
    ['a branch', ['branch', 'keep']],
    ['a tag', ['tag', 'keep']],
    ['a remote', ['update-ref', 'refs/remotes/origin/keep']],
    ['a stash', ['stash', 'store']],
  ])('lets go of one that %s has', (_, args) => {
    const last = commit('One');
    if (args[0] === 'stash') {
      writeFileSync(join(tree, 'start'), 'changed\n');
      git(['stash', '-q']);
    } else git([...args, last]);
    git(['switch', '-q', '--detach', 'main']);
    expect(history()).toEqual(nothing);
  });

  it('lets go of one that is in the base branch as a squash', () => {
    commit('One');
    const two = commit('Two');
    git(['switch', '-q', '--detach', 'main']);
    git(['merge', '-q', '--squash', two], root);
    git(['commit', '-q', '-m', 'Both'], root);
    expect(history()).toEqual({ ...nothing, replaced: [two] });
  });

  it('counts a reset, unless a branch that stays remembers it', () => {
    const one = commit('One');
    git(['reset', '-q', '--hard', 'main']);
    expect(history()?.leftBehind).toEqual([one]);

    git(['switch', '-q', '-c', 'feat', one]);
    const two = commit('Two');
    git(['reset', '-q', '--hard', one]);
    expect(history()).toEqual({ ...nothing, replaced: [two] });
    expect(history('feat')?.leftBehind).toEqual([two]);
  });

  it("counts a step that Git doesn't give the reason of any more", () => {
    commit('One');
    const last = commit('Two');
    git(['commit', '-q', '--amend', '-m', 'Better']);
    expect(history()).toEqual({ ...nothing, replaced: [last] });
    const log = join(git(['rev-parse', '--absolute-git-dir']), 'logs/HEAD');
    const lines = readFileSync(log, 'utf8').trimEnd().split('\n');
    writeFileSync(log, `${lines.slice(0, -1).join('\n')}\n`);
    expect(history()?.leftBehind).toEqual([last]);
  });

  it("counts everything in a format that doesn't say where HEAD was", () => {
    start('--ref-format=reftable');
    const one = commit('One');
    git(['commit', '-q', '--amend', '-m', 'Better']);
    expect(history()?.leftBehind).toEqual([one]);
  });

  it("isn't fooled by what a commit message says", () => {
    const one = commit('rebase (pick): One');
    git(['switch', '-q', '--detach', 'main']);
    const two = commit('commit (amend): Two');
    git(['reset', '-q', '--hard', 'main']);
    expect(sorted(history()?.leftBehind)).toEqual(sorted([one, two]));
  });

  it('is unclear when the reflog has no lines that Git knows', () => {
    const one = commit('One');
    git(['switch', '-q', '--detach', 'main']);
    const log = join(git(['rev-parse', '--absolute-git-dir']), 'logs/HEAD');
    appendFileSync(log, 'not a line of Git\n');
    expect(history()?.leftBehind).toEqual([one]);
    rmSync(join(git(['rev-parse', '--absolute-git-dir']), 'HEAD'));
    expect(history()).toBeUndefined();
  });
});

describe('commits that have another version', () => {
  it('names what an amend replaced', () => {
    const one = commit('One');
    git(['commit', '-q', '--amend', '-m', 'Better']);
    expect(history()).toEqual({ ...nothing, replaced: [one] });
    const better = git(['rev-parse', 'HEAD']);
    git(['switch', '-q', '--detach', 'main']);
    // The new version is work, and nothing has it.
    expect(history()).toEqual({
      ...nothing,
      leftBehind: [better],
      replaced: [one],
    });
  });

  it('goes by the last time that someone moved away', () => {
    const one = commit('One');
    git(['commit', '-q', '--amend', '-m', 'Better']);
    git(['branch', 'keep']);
    git(['switch', '-q', '--detach', one]);
    git(['switch', '-q', '--detach', 'main']);
    expect(history()?.leftBehind).toEqual([one]);
  });

  it.each([true, false])('names what a rebase replaced (branch: %s)', (on) => {
    commit('Other', 'other', root);
    if (on) git(['switch', '-q', '-c', 'feat']);
    commit('One');
    const two = commit('Two');
    git(['rebase', '-q', 'main']);
    // Another one right after it doesn't make the first one unfinished.
    commit('More', 'more', root);
    const again = git(['rev-parse', 'HEAD']);
    git(['rebase', '-q', 'main']);
    const found = history(on ? 'feat' : undefined);
    expect(found?.leftBehind).toEqual([]);
    expect(sorted(found?.replaced)).toEqual(sorted([two, again]));
  });

  it('names what a fixup took in', () => {
    git(['switch', '-q', '-c', 'feat']);
    commit('One');
    writeFileSync(join(tree, 'One'), 'better\n');
    git(['commit', '-q', '-a', '--fixup=HEAD']);
    const fixup = git(['rev-parse', 'HEAD']);
    git([
      ...['-c', 'sequence.editor=true', 'rebase', '-q', '-i'],
      ...['--autosquash', 'main'],
    ]);
    expect(history('feat')).toEqual({ ...nothing, replaced: [fixup] });
  });

  it('names the copies of a rebase that was undone', () => {
    commit('One');
    commit('Mine', 'both');
    theirs();
    tryGit(['rebase', 'theirs']);
    const copy = git(['rev-parse', 'HEAD']);
    git(['rebase', '--abort']);
    expect(history()).toEqual({ ...nothing, replaced: [copy] });
  });

  it('counts a commit made in a rebase that was undone', () => {
    commit('One');
    commit('Mine', 'both');
    theirs();
    tryGit(['rebase', 'theirs']);
    // It says what Git says about a copy.
    const own = commit('rebase (pick): Own', 'own');
    git(['rebase', '--abort']);
    expect(history()?.leftBehind).toEqual([own]);
  });

  it('counts what a rebase that stopped halfway left out', () => {
    commit('One');
    const mine = commit('Mine', 'both');
    theirs();
    tryGit(['rebase', 'theirs']);
    git(['rebase', '--quit']);
    git(['reset', '-q', '--hard']);
    expect(history()?.leftBehind).toEqual([mine]);
  });
});

describe("the worktree's own refs", () => {
  it('counts what only they have', () => {
    const one = commit('One');
    git(['update-ref', 'refs/worktree/mine', one]);
    git(['update-ref', 'refs/worktree/start', 'main']);
    git(['reset', '-q', '--hard', 'main']);
    const mine = { name: 'refs/worktree/mine', object: one };
    expect(history()?.refs).toEqual([mine]);
    // Another worktree's aren't this one's.
    expect(
      worktreeHistory(root, { name: 'main', ref: 'refs/heads/main' })?.refs,
    ).toEqual([]);
    git(['branch', 'keep', one]);
    expect(history()?.refs).toEqual([]);
    const file = git(['hash-object', '-w', 'start']);
    git(['update-ref', 'refs/worktree/file', file]);
    expect(history()?.refs).toEqual([
      { name: 'refs/worktree/file', object: file },
    ]);
  });
});
