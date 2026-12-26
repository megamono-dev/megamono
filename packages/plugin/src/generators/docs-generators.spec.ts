import { createTreeWithEmptyWorkspace } from '@nx/devkit/testing';
import { readJson, writeJson, type Tree } from '@nx/devkit';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import Ajv from 'ajv';
import matter = require('gray-matter');
import { repositoryDocumentSchema } from '../lib/docs';
import { projectDocumentPath } from '../lib/docs-layout';
import { docsAuditGenerator } from './docs-audit/docs-audit';
import { docsDecisionGenerator } from './docs-decision/docs-decision';
import { docsPlanGenerator } from './docs-plan/docs-plan';
import { docsResearchGenerator } from './docs-research/docs-research';
import { docsSpecGenerator } from './docs-spec/docs-spec';
import { workspaceInitGenerator } from './workspace-init/workspace-init';

describe('documentation generators', () => {
  let tree: Tree;

  beforeEach(async () => {
    tree = createTreeWithEmptyWorkspace();
    await workspaceInitGenerator(tree, {
      only: 'docs,agents,ci,lint,skills,health,inference',
      yes: true,
    });
    // A repository that never chose a layout has no setting, and is nested.
    setLayout(undefined);
  });

  function setLayout(layout: 'nested' | 'flat' | undefined): void {
    const config = readJson(tree, 'megamono.json');
    writeJson(tree, 'megamono.json', {
      ...config,
      docs: { ...config.docs, layout },
    });
  }

  function expectValid(path: string): void {
    const source = tree.read(path, 'utf8');
    expect(source).toBeDefined();
    expect(
      repositoryDocumentSchema.safeParse(matter(source ?? '').data).success,
    ).toBe(true);
  }

  it('provides complete help descriptions and preserves required versus inferred options', () => {
    const required = {
      'docs-init': [],
      'docs-audit': ['target', 'project', 'spec'],
      'docs-decision': ['title', 'project'],
      'docs-plan': ['project', 'title'],
      'docs-research': ['title', 'project'],
      'docs-spec': ['project'],
    };
    const ajv = new Ajv({ strict: false, validateFormats: false });
    for (const [name, fields] of Object.entries(required)) {
      const schema = JSON.parse(
        readFileSync(join(__dirname, name, 'schema.json'), 'utf8'),
      );
      expect(schema.description.length).toBeGreaterThan(20);
      expect(schema.required ?? []).toEqual(fields);
      for (const field of Object.values(schema.properties) as {
        description?: string;
      }[])
        expect(field.description?.trim().length).toBeGreaterThan(10);
      delete schema.$schema;
      const validate = ajv.compile(schema);
      if (name === 'docs-research') {
        expect(
          validate({
            title: 'Explore',
            project: 'future-project',
            topics: ['my-configured-topic'],
          }),
        ).toBe(true);
        expect(validate({ title: 'Explore' })).toBe(false);
        expect(validate({ title: ' ', project: 'future-project' })).toBe(false);
        expect(
          validate({
            title: 'Explore',
            project: 'future-project',
            topics: ['architecture', 'architecture'],
          }),
        ).toBe(false);
      }
    }
  });

  it('rejects unknown topics atomically for every document record generator', async () => {
    const generators = [
      () =>
        docsResearchGenerator(tree, {
          project: 'future-project',
          title: 'Explore',
          topics: ['typo-topic'],
        }),
      () =>
        docsPlanGenerator(tree, {
          project: 'future-project',
          title: 'Plan',
          topics: ['typo-topic'],
        }),
      () =>
        docsDecisionGenerator(tree, {
          project: 'future-project',
          title: 'Decide',
          topics: ['typo-topic'],
        }),
      () =>
        docsSpecGenerator(tree, {
          project: 'future-project',
          topics: ['typo-topic'],
        }),
      () =>
        docsAuditGenerator(tree, {
          target: 'api',
          project: 'future-project',
          spec: 'spec-future-project-0000',
          topics: ['typo-topic'],
        }),
    ];
    const before = tree.listChanges();
    for (const generate of generators) {
      await expect(generate()).rejects.toThrow('Unknown topic typo-topic');
      expect(tree.listChanges()).toEqual(before);
    }
  });

  it('accepts configured topics and planned project namespaces without inventing an Nx project', async () => {
    const config = readJson(tree, 'megamono.json');
    writeJson(tree, 'megamono.json', {
      ...config,
      topics: {
        ...config.topics,
        extend: [...(config.topics?.extend ?? []), 'future-planning'],
      },
    });
    await docsResearchGenerator(tree, {
      project: 'Future Project',
      title: 'Explore',
      date: '2026-11-10',
      topics: ['future-planning'],
    });
    expect(tree.read('docs/research/20261110-explore.md', 'utf8')).toContain(
      'projects: ["future-project"]',
    );
  });

  it('rejects missing project and malformed lists before mutation', async () => {
    const before = tree.listChanges();
    await expect(
      docsResearchGenerator(tree, {
        project: undefined as unknown as string,
        title: 'Explore',
      }),
    ).rejects.toThrow('project must be a nonempty string');
    await expect(
      docsResearchGenerator(tree, {
        project: 'test',
        title: 'Explore',
        topics: 'architecture' as unknown as string[],
      }),
    ).rejects.toThrow('topics must be a list');
    expect(tree.listChanges()).toEqual(before);
  });

  it('rejects unresolved document references before writing a record', async () => {
    const before = tree.listChanges();
    await expect(
      docsResearchGenerator(tree, {
        project: 'test',
        title: 'Explore',
        references: ['spec-test-9999'],
      }),
    ).rejects.toThrow('Document reference spec-test-9999 does not resolve');
    expect(tree.listChanges()).toEqual(before);
  });

  it('numbers specs deterministically and reruns as a no-op', async () => {
    const options = {
      project: 'test',
      title: 'API contract',
      date: '2026-08-23',
    };
    await docsSpecGenerator(tree, options);
    const changes = tree.listChanges();
    await docsSpecGenerator(tree, options);
    expect(tree.listChanges()).toEqual(changes);
    expect(tree.exists('docs/specs/test/00-api-contract.md')).toBe(true);
    expectValid('docs/specs/test/00-api-contract.md');

    await docsSpecGenerator(tree, {
      project: 'test',
      title: 'Worker contract',
      date: '2026-08-23',
    });
    expect(
      tree.read('docs/specs/test/01-worker-contract.md', 'utf8'),
    ).toContain('id: "spec-test-0001"');
  });

  it('refuses to overwrite a modified generated spec', async () => {
    const options = {
      project: 'test',
      title: 'API contract',
      date: '2026-08-23',
    };
    await docsSpecGenerator(tree, options);
    tree.write(
      'docs/specs/test/00-api-contract.md',
      `${tree.read('docs/specs/test/00-api-contract.md', 'utf8')}\nModified.\n`,
    );
    await expect(docsSpecGenerator(tree, options)).rejects.toThrow(
      'Refusing to overwrite',
    );
  });

  it('generates a strict architecture dependency contract', async () => {
    await docsSpecGenerator(tree, {
      project: 'platform',
      projects: ['web', 'api'],
      title: 'Service boundary',
      allowedDependencies: [{ from: 'web', to: 'api' }],
      forbiddenDependencies: [{ from: 'api', to: 'web' }],
      date: '2026-08-23',
    });
    const path = 'docs/specs/platform/00-service-boundary.md';
    const source = tree.read(path, 'utf8') ?? '';
    const parsed = matter(source).data;

    expect(parsed.projects).toEqual(['platform', 'web', 'api']);
    expect(parsed.architecture).toEqual({
      allowed_dependencies: [{ from: 'web', to: 'api' }],
      forbidden_dependencies: [{ from: 'api', to: 'web' }],
    });
    expectValid(path);
  });

  it('writes the same paths for nested as for no setting', async () => {
    setLayout('nested');
    await docsSpecGenerator(tree, { project: 'web', title: 'Contract' });
    await docsPlanGenerator(tree, {
      project: 'web',
      title: 'Ship',
      date: '2026-08-23',
    });
    expectValid('docs/specs/web/00-contract.md');
    expectValid('docs/plans/web/20260823-ship.md');
  });

  it('writes flat paths and numbers each project on its own', async () => {
    setLayout('flat');
    const spec = (project: string, title: string) =>
      docsSpecGenerator(tree, { project, title, date: '2026-08-23' });
    await spec('web', 'Contract');
    await spec('web-2', 'Contract');
    await spec('web', 'Routing');
    await spec('@acme/web', 'Contract');
    for (const [path, id] of [
      ['docs/specs/web-00-contract.md', 'spec-web-0000'],
      ['docs/specs/web-2-00-contract.md', 'spec-web-2-0000'],
      ['docs/specs/web-01-routing.md', 'spec-web-0001'],
      ['docs/specs/acme-web-00-contract.md', 'spec-acme-web-0000'],
    ]) {
      expectValid(path);
      expect(matter(tree.read(path, 'utf8') ?? '').data.id).toBe(id);
    }
    const changes = tree.listChanges();
    await spec('web', 'Contract');
    expect(tree.listChanges()).toEqual(changes);

    await docsPlanGenerator(tree, {
      project: 'web',
      title: 'Ship',
      date: '2026-08-23',
    });
    expectValid('docs/plans/web-20260823-ship.md');
  });

  it.each(['nested', 'flat'] as const)(
    'with layout %s, lists a scoped project as Nx names it',
    async (layout) => {
      setLayout(layout);
      const project = '@acme/web';
      const date = '2026-08-23';
      const separator = layout === 'nested' ? '/' : '-';
      await docsSpecGenerator(tree, {
        project,
        projects: ['api', '@acme/ui'],
        title: 'Contract',
        // The slug of a listed project still works in an edge.
        allowedDependencies: [
          { from: '@acme/web', to: 'acme-ui' },
          { from: 'api', to: '@acme/ui' },
        ],
        date,
      });
      await docsPlanGenerator(tree, { project, title: 'Ship', date });
      const spec = `docs/specs/acme-web${separator}00-contract.md`;
      const plan = `docs/plans/acme-web${separator}20260823-ship.md`;
      expectValid(spec);
      expectValid(plan);
      expect(matter(tree.read(spec, 'utf8') ?? '').data).toMatchObject({
        id: 'spec-acme-web-0000',
        projects: ['@acme/web', 'api', '@acme/ui'],
        architecture: {
          allowed_dependencies: [
            { from: '@acme/web', to: '@acme/ui' },
            { from: 'api', to: '@acme/ui' },
          ],
        },
      });
      expect(matter(tree.read(plan, 'utf8') ?? '').data).toMatchObject({
        id: 'plan-acme-web-20260823-ship',
        projects: ['@acme/web'],
      });
    },
  );

  it('lists a scoped project the same way in every other record', async () => {
    const options = { project: '@acme/web', date: '2026-08-23' };
    await docsSpecGenerator(tree, { ...options, title: 'Contract' });
    await docsDecisionGenerator(tree, { ...options, title: 'Decide' });
    await docsResearchGenerator(tree, { ...options, title: 'Explore' });
    await docsAuditGenerator(tree, {
      ...options,
      target: 'web',
      spec: 'spec-acme-web-0000',
    });
    const written = tree
      .listChanges()
      .map(({ path }) => path)
      .filter((path) =>
        /^docs\/(?:decisions|research|audits)\/.+\.md$/.test(path),
      );
    expect(written).toHaveLength(3);
    for (const path of written) {
      expectValid(path);
      expect(matter(tree.read(path, 'utf8') ?? '').data.projects).toEqual([
        '@acme/web',
      ]);
    }
  });

  it.each(['nested', 'flat'] as const)(
    'with layout %s, never gives an archived number or ID to a new record',
    async (layout) => {
      setLayout(layout);
      const date = '2026-08-23';
      const at = (type: 'spec' | 'plan', name: string, archived = false) =>
        projectDocumentPath({
          layout,
          type,
          project: 'web',
          name,
          archived,
          docsRoot: 'docs',
        });
      const spec = (title: string, project = 'web') =>
        docsSpecGenerator(tree, { project, title, date });
      await spec('Contract');
      await spec('Routing');
      tree.rename(
        at('spec', '01-routing.md'),
        at('spec', '01-routing.md', true),
      );
      await spec('Caching');
      expect(
        matter(tree.read(at('spec', '02-caching.md'), 'utf8') ?? '').data.id,
      ).toBe('spec-web-0002');
      // The same title starts a new spec, and doesn't bring the old one back.
      await spec('Routing');
      expect(tree.exists(at('spec', '03-routing.md'))).toBe(true);
      // Another project with a longer name has its own numbers.
      await spec('Contract', 'web-2');
      expect(
        tree
          .listChanges()
          .some(({ content }) => String(content).includes('spec-web-2-0000')),
      ).toBe(true);

      const plan = (title: string) =>
        docsPlanGenerator(tree, { project: 'web', title, date });
      await plan('Ship');
      const archived = at('plan', '20260823-ship.md', true);
      tree.rename(at('plan', '20260823-ship.md'), archived);
      await expect(plan('Ship')).rejects.toThrow(
        `plan-web-20260823-ship already exists at ${archived}`,
      );
      await plan('Ship again');
      expectValid(at('plan', '20260823-ship-again.md'));
    },
  );

  it('refuses a record whose path cannot be written', async () => {
    const long = 'a'.repeat(270);
    tree.write('docs/plans/api', 'Not a folder.\n');
    const before = tree.listChanges();
    await expect(
      docsSpecGenerator(tree, { project: 'web', title: long }),
    ).rejects.toThrow('the limit is 255');
    await expect(
      docsPlanGenerator(tree, { project: 'web', title: long }),
    ).rejects.toThrow('the limit is 255');
    await expect(
      docsPlanGenerator(tree, { project: 'api', title: 'Ship' }),
    ).rejects.toThrow("docs/plans/api is in the way, and it isn't a folder");
    expect(tree.listChanges()).toEqual(before);
  });

  it('rejects contradictory architecture dependency options', async () => {
    await expect(
      docsSpecGenerator(tree, {
        project: 'platform',
        projects: ['web', 'api'],
        allowedDependencies: [{ from: 'web', to: 'api' }],
        forbiddenDependencies: [{ from: 'web', to: 'api' }],
        date: '2026-08-23',
      }),
    ).rejects.toThrow('both allowed and forbidden');
  });

  it('creates valid lifecycle defaults for plan, decision, and research', async () => {
    await docsPlanGenerator(tree, {
      project: 'test',
      title: 'Ship API',
      date: '2026-08-23',
    });
    await docsDecisionGenerator(tree, {
      project: 'test',
      title: 'Use HTTP',
      date: '2026-08-23',
    });
    await docsResearchGenerator(tree, {
      project: 'test',
      title: 'Transport options',
      date: '2026-08-23',
    });
    expect(tree.read('docs/plans/test/20260823-ship-api.md', 'utf8')).toContain(
      'status: "backlog"',
    );
    expect(tree.read('docs/decisions/20260823-use-http.md', 'utf8')).toContain(
      'status: "proposed"',
    );
    expect(
      tree.read('docs/research/20260823-transport-options.md', 'utf8'),
    ).toContain('status: "active"');
    expectValid('docs/plans/test/20260823-ship-api.md');
    expectValid('docs/decisions/20260823-use-http.md');
    expectValid('docs/research/20260823-transport-options.md');
  });

  it('requires an existing spec as an audit standard', async () => {
    await docsSpecGenerator(tree, {
      project: 'test',
      title: 'API contract',
      date: '2026-08-23',
    });
    await docsAuditGenerator(tree, {
      target: 'api',
      project: 'test',
      spec: 'spec-test-0000',
      date: '2026-08-23',
    });
    expect(tree.read('docs/audits/api-20260823.md', 'utf8')).toContain(
      'standard: "spec-test-0000"',
    );
    expectValid('docs/audits/api-20260823.md');
  });
});
