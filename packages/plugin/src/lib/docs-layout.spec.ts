import {
  docsLayoutPattern,
  documentProject,
  initialDocsLayout,
  isInLayout,
  misplacedDocumentMessage,
  projectDocumentName,
  projectDocumentPath,
  undeclaredProjectMessage,
} from './docs-layout';

describe('docs layout', () => {
  it('writes the four patterns in spec 0024', () => {
    expect(docsLayoutPattern('nested', 'spec')).toBe(
      'docs/specs/<project>/NN-<slug>.md',
    );
    expect(docsLayoutPattern('nested', 'plan')).toBe(
      'docs/plans/<project>/<date>-<slug>.md',
    );
    expect(docsLayoutPattern('flat', 'spec')).toBe(
      'docs/specs/<project>-NN-<slug>.md',
    );
    expect(docsLayoutPattern('flat', 'plan')).toBe(
      'docs/plans/<project>-<date>-<slug>.md',
    );
  });

  it.each(['00-contract.md', 'web-00-contract.md', 'my notes.md'])(
    'gets %s back from both layouts, active and archived',
    (name) => {
      for (const layout of ['nested', 'flat'] as const)
        for (const archived of [false, true]) {
          const path = projectDocumentPath({
            layout,
            type: 'spec',
            project: 'web',
            name,
            archived,
          });
          expect(isInLayout(path, 'web', layout)).toBe(true);
          expect(projectDocumentName(path, 'web')).toBe(name);
        }
    },
  );

  it('leaves the folder of another project, but keeps an ordinary folder', () => {
    const known = new Set(['web', 'api', 'acme-web']);
    expect(projectDocumentName('specs/api/00-a.md', 'web', known)).toBe(
      '00-a.md',
    );
    expect(projectDocumentName('specs/@acme/web/00-a.md', 'web', known)).toBe(
      '00-a.md',
    );
    expect(projectDocumentName('specs/guides/00-a.md', 'web', known)).toBe(
      'guides/00-a.md',
    );
  });

  it('reads the project from an ID', () => {
    const plan = (id: string, projects: string[]) =>
      documentProject({ id, type: 'plan', projects });
    expect(
      documentProject({
        id: 'spec-acme-web-0012',
        type: 'spec',
        projects: ['@acme/web'],
      }),
    ).toBe('acme-web');
    expect(plan('plan-web-20260823-ship', ['web'])).toBe('web');
    expect(plan('plan-web-20260823-20260901-x', ['web'])).toBe('web');
    expect(plan('plan-web-20260823-20260901-x', ['web-20260823'])).toBe(
      'web-20260823',
    );
    expect(
      documentProject({
        id: 'decision-20260823-x',
        type: 'decision',
        projects: ['web'],
      }),
    ).toBeUndefined();
  });

  it('names the file, where it belongs and both ways to fix it', () => {
    const document = {
      relativePath: 'specs/0012-routing.md',
      data: { id: 'spec-web-0012', type: 'spec', projects: ['web'] },
    };
    const message = misplacedDocumentMessage(document, 'nested');
    expect(message).toContain('docs/specs/0012-routing.md');
    expect(message).toContain('docs/specs/web/0012-routing.md');
    expect(message).toContain('megamono-docs:relayout --to=nested');
    expect(message).toContain('--to=flat');
    expect(
      misplacedDocumentMessage(
        { ...document, relativePath: 'specs/web-0012-routing.md' },
        'nested',
      ),
    ).toContain('set docs.layout to "flat" in megamono.json');
  });

  it('asks for the project in projects, by its slug', () => {
    const data = { id: 'spec-acme-web-0000', type: 'spec' };
    expect(
      undeclaredProjectMessage({ ...data, projects: ['@acme/web'] }),
    ).toBeUndefined();
    expect(undeclaredProjectMessage({ ...data, projects: ['api'] })).toContain(
      'Add "acme-web" to projects',
    );
  });

  it('starts flat with one product scope and nested with two', () => {
    expect(initialDocsLayout([])).toBe('flat');
    expect(initialDocsLayout(['shared', 'acme', 'acme'])).toBe('flat');
    expect(initialDocsLayout(['acme', 'shop'])).toBe('nested');
  });
});
