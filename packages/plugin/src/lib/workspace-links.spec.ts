import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FsTree } from 'nx/src/generators/tree';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  renderWorkspaceInitSurvey,
  surveyWorkspaceInit,
} from './workspace-init-plan';
import { leadsOutside, linkOnPath } from './workspace-links';

describe('symbolic links in a repository', () => {
  let base: string;
  let root: string;
  beforeEach(() => {
    base = realpathSync(mkdtempSync(join(tmpdir(), 'megamono-link-path-')));
    root = join(base, 'repo');
    mkdirSync(join(root, 'docs'), { recursive: true });
    mkdirSync(join(base, 'shared'));
    writeFileSync(join(root, 'docs/a.md'), 'a');
    symlinkSync('docs/a.md', join(root, 'inside.md'));
    symlinkSync(join(base, 'shared'), join(root, 'linked'));
    symlinkSync('../linked', join(root, 'docs/twice'));
    symlinkSync('gone.md', join(root, 'broken.md'));
  });
  afterEach(() => rmSync(base, { recursive: true, force: true }));

  it.each([
    ['docs/a.md', undefined, false],
    ['docs/new/file.md', undefined, false],
    ['inside.md', 'inside.md', false],
    ['linked/new/file.md', 'linked', true],
    ['docs/twice/file.md', 'docs/twice', true],
    ['broken.md', 'broken.md', true],
  ])('%s: the link is %s, and it leads outside: %s', (path, link, outside) => {
    expect(linkOnPath(root, path)).toBe(link);
    expect(leadsOutside(root, path)).toBe(outside);
  });

  it('allows the root itself to be behind a link', () => {
    symlinkSync(root, join(base, 'alias'));
    expect(linkOnPath(join(base, 'alias'), 'docs/a.md')).toBeUndefined();
    expect(leadsOutside(join(base, 'alias'), 'docs/a.md')).toBe(false);
  });

  it('names the linked folders that the survey does not read', () => {
    writeFileSync(join(root, 'package.json'), '{"name":"repo"}');
    writeFileSync(join(root, 'nx.json'), '{}');
    writeFileSync(join(base, 'shared/spec.md'), '# Spec');
    const survey = surveyWorkspaceInit(new FsTree(root, false));
    expect(survey.documentation.linkedFolders).toEqual([
      'docs/twice',
      'linked',
    ]);
    expect(survey.documentation.markdown).not.toContain('linked/spec.md');
    expect(renderWorkspaceInitSurvey(survey)).toContain(
      '\n- Linked folders, not read: docs/twice, linked\n',
    );
    for (const path of ['docs/twice', 'linked']) rmSync(join(root, path));
    expect(
      renderWorkspaceInitSurvey(surveyWorkspaceInit(new FsTree(root, false))),
    ).not.toContain('Linked folders');
  });

  it('has nothing to say about a tree without a folder', () => {
    expect(leadsOutside('/virtual', 'AGENTS.md')).toBe(false);
  });
});
