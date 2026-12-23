import { DEFAULT_MEGAMONO_CONFIG } from './config';
import { repositoryDocumentSchema } from './docs';
import type { DocsLayout } from './docs-layout';
import {
  documentationDestination,
  type RepositoryImportAnalysis,
} from './repository-import';
import { rebaseImportedLinks } from './repository-import-execution';

const config = (layout?: DocsLayout) => ({
  ...DEFAULT_MEGAMONO_CONFIG,
  docs: { ...DEFAULT_MEGAMONO_CONFIG.docs, layout },
});
const spec = repositoryDocumentSchema.parse({
  id: 'spec-notes-0000',
  type: 'spec',
  status: 'accepted',
  visibility: 'internal',
  projects: ['notes'],
  topics: [],
  summary: 'Sync',
  date: '2026-08-23',
  supersedes: null,
  references: [],
  external_references: [],
});

describe('where imported documents go', () => {
  it.each([
    [undefined, 'docs/specs/app/guides/overview.md'],
    ['nested', 'docs/specs/app/guides/overview.md'],
    ['flat', 'docs/specs/app-guides-overview.md'],
  ] as const)('puts an untyped document in %s docs', (layout, destination) => {
    expect(
      documentationDestination(
        config(layout),
        'app',
        'docs/guides/overview.md',
      ),
    ).toBe(destination);
  });

  it.each([
    ['docs/specs/notes/00-sync.md', undefined, 'docs/specs/notes/00-sync.md'],
    ['docs/specs/notes-00-sync.md', 'nested', 'docs/specs/notes/00-sync.md'],
    ['docs/specs/notes/00-sync.md', 'flat', 'docs/specs/notes-00-sync.md'],
    ['docs/specs/notes-00-sync.md', 'flat', 'docs/specs/notes-00-sync.md'],
    ['docs/Sync Spec.md', 'nested', 'docs/specs/notes/sync-spec.md'],
  ] as const)(
    'puts %s under the project in its ID with layout %s',
    (source, layout, destination) => {
      expect(
        documentationDestination(config(layout), 'app', source, spec),
      ).toBe(destination);
    },
  );

  it('mirrors the layout in the archives', () => {
    expect(
      documentationDestination(
        config('flat'),
        'app',
        'docs/archives/specs/notes/00-sync.md',
        spec,
        true,
      ),
    ).toBe('docs/archives/specs/notes-00-sync.md');
  });

  it('keeps relative links working after the move', async () => {
    const analysis = {
      destination: 'apps/app',
      repositoryRoutes: [
        {
          source: 'docs/guides/overview.md',
          destination: 'docs/specs/app-guides-overview.md',
        },
        {
          source: 'docs/guides/diagram.txt',
          destination: 'docs/specs/app/guides/diagram.txt',
        },
      ],
    } as unknown as RepositoryImportAnalysis;
    expect(
      await rebaseImportedLinks(
        '[Diagram](diagram.txt) and [code](../../src/index.ts)',
        analysis.repositoryRoutes[0],
        analysis,
      ),
    ).toBe(
      '[Diagram](app/guides/diagram.txt) and [code](../../apps/app/src/index.ts)',
    );
  });
});
