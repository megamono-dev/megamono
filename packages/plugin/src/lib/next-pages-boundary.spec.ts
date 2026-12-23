import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { ProjectGraph } from '@nx/devkit';
import { DEFAULT_MEGAMONO_CONFIG } from './config';
import { checkAdoptionRatchets } from './adoption-ratchets';
import { checkWorkspaceStructure } from './structural-check';
import {
  checkNextPagesBoundary,
  hasBrowserExport,
} from './next-pages-boundary';

let root: string;
const graph: ProjectGraph = {
  nodes: {
    site: {
      name: 'site',
      type: 'app',
      data: {
        root: 'apps/site',
        tags: ['type:app', 'scope:site', 'platform:web', 'visibility:public'],
      },
    },
    producer: {
      name: 'producer',
      type: 'lib',
      data: {
        root: 'packages/producer',
        tags: ['type:util', 'scope:shared', 'platform:node'],
      },
    },
  },
  dependencies: {
    site: [{ source: 'site', target: 'producer', type: 'static' }],
    producer: [],
  },
};
function file(path: string, content: string) {
  const absolute = join(root, path);
  mkdirSync(dirname(absolute), { recursive: true });
  writeFileSync(absolute, content);
}
function violations() {
  return checkNextPagesBoundary(root, join(root, 'apps/site'), graph)
    ?.violations;
}
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'megamono-next-boundary-'));
  file('package.json', '{}');
  file('apps/site/next.config.mjs', 'export default {}');
  file('apps/site/package.json', '{"name":"@fixture/site"}');
  file(
    'apps/site/tsconfig.json',
    JSON.stringify({
      compilerOptions: {
        moduleResolution: 'bundler',
        allowJs: true,
        jsx: 'preserve',
        paths: { '@/*': ['./src/*'] },
      },
    }),
  );
  file(
    'packages/producer/package.json',
    JSON.stringify({
      name: '@fixture/producer',
      exports: {
        '.': './dist/index.js',
        './contracts': {
          types: './dist/contracts.d.ts',
          browser: './dist/contracts.js',
          default: './dist/contracts.js',
        },
      },
    }),
  );
  file(
    'apps/site/src/pages/index.tsx',
    'export default function Page() { return null }',
  );
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

it('allows Node dependencies in API routes, data functions and server-only helper closures without a build', async () => {
  file(
    'apps/site/src/pages/api/signup.ts',
    "import { enqueue } from '@fixture/producer'; export default enqueue;",
  );
  file(
    'apps/site/src/server/data.ts',
    "import { enqueue } from '@fixture/producer'; import fs from 'node:fs'; export const load = () => enqueue(fs.readFileSync('file'));",
  );
  file(
    'apps/site/src/pages/index.tsx',
    `
    import { load } from '../server/data';
    import { enqueue } from '@fixture/producer';
    const helper = () => load();
    export const getServerSideProps = wrapper(async () => ({props: {value: await helper(), queued: enqueue()}}));
    export default function Page() { return null }
  `,
  );
  expect(violations()).toEqual([]);
  const diagnostics = await checkWorkspaceStructure(
    root,
    graph,
    DEFAULT_MEGAMONO_CONFIG,
  );
  expect(diagnostics).toEqual([]);
  expect(
    checkAdoptionRatchets(diagnostics, {
      ...DEFAULT_MEGAMONO_CONFIG,
      adoption: {
        ...DEFAULT_MEGAMONO_CONFIG.adoption,
        ratchets: [
          {
            rule: 'platform-boundary',
            initialCount: 0,
            targetSeverity: 'error',
          },
        ],
      },
    }),
  ).toEqual([]);
});

it.each(['getStaticProps', 'getStaticPaths', 'getServerSideProps'])(
  'recognizes %s functions and dynamic server imports',
  (name) => {
    file(
      'apps/site/src/pages/index.tsx',
      `
    export async function ${name}() { const {enqueue} = await import('@fixture/producer'); return enqueue(); }
    export default function Page() { return null }
  `,
    );
    expect(violations()).toEqual([]);
  },
);

it('allows an explicit browser contracts export and explicit type-only imports from a Node package', () => {
  file(
    'apps/site/src/pages/index.tsx',
    `
    import { validEmail } from '@fixture/producer/contracts';
    import type { Signup } from '@fixture/producer';
    export default function Page(props: Signup) { return validEmail(props.email) }
  `,
  );
  expect(violations()).toEqual([]);
});

it.each([
  "import { enqueue } from '@fixture/producer'; export default function Page() { return enqueue() }",
  "export default function Page() { return import('@fixture/producer') }",
  "export default function Page() { return require('@fixture/producer') }",
  "export { enqueue as default } from '@fixture/producer';",
  "import '@fixture/producer'; export default function Page() { return null }",
  "import {} from '@fixture/producer'; export default function Page() { return null }",
  "export {} from '@fixture/producer'; export default function Page() { return null }",
  "import producer = require('@fixture/producer'); export default function Page() { return producer }",
  "export default function Page() { return require('@fixture/' + 'producer') }",
  "import fs from 'node:fs'; export default function Page() { return fs.readFileSync('file') }",
  "import fs from 'node:fs'; export default function getServerSideProps() { return fs.readFileSync('file') }",
  "import 'server-only'; export default function Page() { return null }",
])('rejects browser runtime imports: %s', (source) => {
  file('apps/site/src/pages/index.tsx', source);
  expect(violations()?.length).toBeGreaterThan(0);
});

it('rejects a shared import when any binding is used by the page, including alongside data functions', () => {
  file(
    'apps/site/src/pages/index.tsx',
    `
    import { enqueue, secret } from '@fixture/producer';
    export const getServerSideProps = () => enqueue();
    export default function Page() { return secret }
  `,
  );
  expect(violations()?.[0]).toContain('@fixture/producer');
});

it('follows aliases and re-export barrels to reject server helpers reached by the browser', () => {
  file(
    'apps/site/src/server/data.ts',
    "import { enqueue } from '@fixture/producer'; export const load = enqueue;",
  );
  file(
    'apps/site/src/shared/barrel.ts',
    "export {load} from '../server/data';",
  );
  file(
    'apps/site/src/pages/index.tsx',
    "import {load} from '@/shared/barrel'; export default function Page() { return load() }",
  );
  expect(violations()?.[0]).toContain('src/server/data.ts');
});

it('does not mistake a shadowed parameter for a server-only import', () => {
  file(
    'apps/site/src/pages/index.tsx',
    `
    import { enqueue } from '@fixture/producer';
    export const getServerSideProps = (enqueue: () => unknown) => enqueue();
    export default function Page() { return enqueue() }
  `,
  );
  expect(violations()?.[0]).toContain('@fixture/producer');
});

it.each([
  'export default function Page() { return {enqueue} }',
  'export { enqueue }; export default function Page() { return null }',
])(
  'retains imports used in browser shorthand properties and exports: %s',
  (browser) => {
    file(
      'apps/site/src/pages/index.tsx',
      `import {enqueue} from '@fixture/producer';
    export const getServerSideProps = () => enqueue(); ${browser}`,
    );
    expect(violations()?.[0]).toContain('@fixture/producer');
  },
);

it('does not confuse a helper called by both runtimes with a server-only helper', () => {
  file(
    'apps/site/src/pages/index.tsx',
    `import {enqueue} from '@fixture/producer';
    const helper = () => enqueue();
    export const getServerSideProps = () => helper();
    export default function Page() { return helper() }`,
  );
  expect(violations()?.[0]).toContain('@fixture/producer');
});

it('preserves inline type import side effects when verbatimModuleSyntax is enabled', () => {
  file(
    'apps/site/tsconfig.json',
    JSON.stringify({ compilerOptions: { verbatimModuleSyntax: true } }),
  );
  file(
    'apps/site/src/pages/index.tsx',
    "import {type Signup} from '@fixture/producer'; export default function Page(props: Signup) { return null }",
  );
  expect(violations()?.[0]).toContain('@fixture/producer');
});

it('retains structural type/scope constraints for a Next app', async () => {
  const other = structuredClone(graph);
  other.nodes.producer.data.tags = [
    'type:util',
    'scope:other',
    'platform:node',
  ];
  expect(
    (await checkWorkspaceStructure(root, other, DEFAULT_MEGAMONO_CONFIG)).map(
      (d) => d.code,
    ),
  ).toContain('module-boundaries');
});

it.each(['missing-config', 'app-router', 'non-next'])(
  'does not exempt %s applications',
  async (variant) => {
    if (variant === 'missing-config' || variant === 'non-next')
      rmSync(join(root, 'apps/site/next.config.mjs'));
    if (variant === 'app-router')
      file(
        'apps/site/src/app/page.tsx',
        'export default function Page() { return null }',
      );
    expect(
      (await checkWorkspaceStructure(root, graph, DEFAULT_MEGAMONO_CONFIG)).map(
        (d) => d.code,
      ),
    ).toContain('platform-boundary');
  },
);

it('does not infer browser capability from a subpath name or an unreachable browser condition', () => {
  expect(
    hasBrowserExport(
      { exports: { './contracts': './dist/contracts.js' } },
      './contracts',
      'import',
    ),
  ).toBe(false);
  expect(
    hasBrowserExport(
      {
        exports: {
          './contracts': {
            default: './dist/contracts.js',
            browser: './dist/contracts.js',
          },
        },
      },
      './contracts',
      'import',
    ),
  ).toBe(false);
  expect(
    hasBrowserExport(
      {
        exports: {
          './contracts': {
            types: { browser: './dist/contracts.d.ts' },
            default: './dist/contracts.js',
          },
        },
      },
      './contracts',
      'import',
    ),
  ).toBe(false);
  expect(
    hasBrowserExport(
      { exports: { './contracts': { browser: '../outside.js' } } },
      './contracts',
      'import',
    ),
  ).toBe(false);
});

it.each([
  ['src/pages/api/edge.ts', "export const config = {runtime: 'edge'}"],
  [
    'src/pages/index.tsx',
    "export const config = {runtime: 'experimental-edge'}",
  ],
  ['src/middleware.ts', ''],
  ['src/instrumentation-client.ts', ''],
])('retains Node restrictions for browser/Edge entry %s', (path, config) => {
  file(
    `apps/site/${path}`,
    `import {enqueue} from '@fixture/producer'; ${config}
    export const getServerSideProps = () => enqueue(); export default function Page() { return null }`,
  );
  expect(violations()?.[0]).toContain('@fixture/producer');
});

it('recognizes explicit server data re-exports', () => {
  file(
    'apps/site/src/server/data.ts',
    "import {enqueue} from '@fixture/producer'; export const getServerSideProps = () => enqueue();",
  );
  file(
    'apps/site/src/pages/index.tsx',
    "export {getServerSideProps} from '../server/data'; export default function Page() { return null }",
  );
  expect(violations()).toEqual([]);
});

it('resolves immutable local module names without rejecting public browser assets', () => {
  file(
    'apps/site/src/pages/index.tsx',
    "const path = '/pagefind/pagefind.js'; export default function Page() { return import(/* webpackIgnore: true */ path) }",
  );
  expect(violations()).toEqual([]);
  file(
    'apps/site/src/pages/index.tsx',
    "const path = '@fixture/producer'; export default function Page() { return import(path) }",
  );
  expect(violations()?.[0]).toContain('@fixture/producer');
});

describe('an import that resolves to a declaration file', () => {
  const page = (specifier: string) =>
    file(
      'apps/site/src/pages/index.tsx',
      `import { css } from '${specifier}'; export default function Page() { return css() }`,
    );
  const declaration = 'export declare const css: () => string;';

  // Panda CSS writes styled-system/css/index.d.ts beside index.mjs.
  it.each(['js', 'mjs', 'cjs', 'jsx'])(
    'follows the .%s file beside a .d.ts',
    (extension) => {
      const runtime = `apps/site/styled-system/css/index.${extension}`;
      page('../../styled-system/css');
      file('apps/site/styled-system/css/index.d.ts', declaration);
      file(runtime, "export const css = () => '';");
      const result = checkNextPagesBoundary(
        root,
        join(root, 'apps/site'),
        graph,
      );
      expect(result?.violations).toEqual([]);
      expect([...(result?.browserFiles ?? [])]).toContain(join(root, runtime));
    },
  );

  it.each([
    ['js', "import fs from 'node:fs';", 'node:fs'],
    ['mjs', "import fs from 'node:fs';", 'node:fs'],
    ['cjs', "const fs = require('node:fs');", 'node:fs'],
    ['jsx', "import fs from 'node:fs';", 'node:fs'],
    [
      'mjs',
      "import { enqueue } from '@fixture/producer';",
      '@fixture/producer',
    ],
  ])(
    'refuses a Node-only module reached through the .%s file: %s',
    (extension, source, name) => {
      page('../../styled-system/css');
      file('apps/site/styled-system/css/index.d.ts', declaration);
      file(
        `apps/site/styled-system/css/index.${extension}`,
        `${source} export const css = () => '';`,
      );
      expect(violations()).toHaveLength(1);
      expect(violations()?.[0]).toContain(`css/index.${extension}`);
      expect(violations()?.[0]).toContain(name);
    },
  );

  // Turbopack and webpack try extensions in different orders, so either can run.
  it.each([
    ['mjs', 'jsx'],
    ['jsx', 'mjs'],
    ['js', 'jsx'],
    ['jsx', 'js'],
  ])('refuses a Node-only .%s file beside a clean .%s', (unsafe, clean) => {
    page('../styles');
    file('apps/site/src/styles.d.ts', declaration);
    file(`apps/site/src/styles.${clean}`, "export const css = () => '';");
    file(
      `apps/site/src/styles.${unsafe}`,
      "import { enqueue } from '@fixture/producer'; export const css = enqueue;",
    );
    expect(violations()).toEqual([
      `apps/site/src/styles.${unsafe}: Browser code may not import platform:node through @fixture/producer; use a browser export or a server data function.`,
    ]);
  });

  it('checks every runtime file once, including ones that import each other', () => {
    const extensions = ['js', 'mjs', 'jsx', 'cjs'];
    page('../styles');
    file('apps/site/src/styles.d.ts', declaration);
    for (const extension of extensions)
      file(
        `apps/site/src/styles.${extension}`,
        "import { other } from './other'; export const css = () => other;",
      );
    file('apps/site/src/other.d.ts', 'export declare const other: string;');
    for (const extension of ['mjs', 'jsx'])
      file(
        `apps/site/src/other.${extension}`,
        "import { css } from './styles'; export const other = String(css);",
      );
    const result = checkNextPagesBoundary(root, join(root, 'apps/site'), graph);
    expect(result?.violations).toEqual([]);
    expect([...(result?.browserFiles ?? [])]).toEqual(
      expect.arrayContaining(
        [
          ...extensions.map((extension) => `styles.${extension}`),
          'other.mjs',
          'other.jsx',
        ].map((name) => join(root, 'apps/site/src', name)),
      ),
    );

    file(
      'apps/site/src/other.jsx',
      "import { css } from './styles'; import fs from 'node:fs'; export const other = fs;",
    );
    expect(violations()).toEqual([
      'apps/site/src/other.jsx: Browser code may not import node:fs.',
    ]);
  });

  it("follows Panda CSS's own layout", () => {
    page('../../styled-system/css');
    const system = 'apps/site/styled-system';
    file(`${system}/css/index.d.ts`, "export * from './css';");
    file(`${system}/css/index.mjs`, "export * from './css.mjs';");
    file(`${system}/css/css.d.ts`, declaration);
    file(
      `${system}/css/css.mjs`,
      "import { memo } from '../helpers.mjs'; export const css = memo(() => '');",
    );
    file(`${system}/helpers.mjs`, 'export const memo = (fn) => fn;');
    expect(violations()).toEqual([]);

    file(
      `${system}/helpers.mjs`,
      "import fs from 'node:fs'; export const memo = () => fs;",
    );
    expect(violations()).toEqual([
      `${system}/helpers.mjs: Browser code may not import node:fs.`,
    ]);
  });

  it.each([
    ['no runtime file', '../styles', ['styles.d.ts']],
    [
      'a different extension than the import names',
      '../styles.js',
      ['styles.d.ts', 'styles.mjs'],
    ],
    [
      'only a .js file beside a .d.mts',
      '../styles.mjs',
      ['styles.d.mts', 'styles.js'],
    ],
  ])('still reports %s', (_, specifier, names) => {
    page(specifier);
    for (const name of names) file(`apps/site/src/${name}`, declaration);
    expect(violations()).toEqual([
      `apps/site/src/pages/index.tsx: Cannot resolve browser import ${specifier} to verify its platform boundary.`,
    ]);
  });
});

it.each(['mdx', 'custom-extensions'])(
  'retains the aggregate boundary for unsupported routing: %s',
  async (variant) => {
    if (variant === 'mdx')
      file(
        'apps/site/src/pages/guide.mdx',
        "import {enqueue} from '@fixture/producer'; <div>{enqueue()}</div>",
      );
    else
      file(
        'apps/site/next.config.mjs',
        "export default {pageExtensions: ['mdx', 'tsx']}",
      );
    expect(
      (await checkWorkspaceStructure(root, graph, DEFAULT_MEGAMONO_CONFIG)).map(
        (d) => d.code,
      ),
    ).toContain('platform-boundary');
  },
);

it('respects active custom export conditions before a browser fallback', () => {
  const manifest = {
    exports: {
      './contracts': {
        development: './server.ts',
        browser: './browser.ts',
        default: './server.ts',
      },
    },
  };
  expect(hasBrowserExport(manifest, './contracts', 'import')).toBe(true);
  expect(
    hasBrowserExport(manifest, './contracts', 'import', ['development']),
  ).toBe(false);
});

it('retains Edge restrictions through TypeScript assertions', () => {
  file(
    'apps/site/src/pages/api/edge.ts',
    "import {enqueue} from '@fixture/producer'; export const config = ({runtime: 'edge'} as const) satisfies Record<string, string>; export default () => enqueue();",
  );
  expect(violations()?.[0]).toContain('@fixture/producer');
});
