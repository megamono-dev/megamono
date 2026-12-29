// @vitest-environment node
import type { ProjectConfiguration, ProjectGraph } from '@nx/devkit';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { graphWarnings, recordStderr, sendGraph } from './doctor-graph';

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'megamono-graph-spec-'));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const graphOf = (
  projects: Readonly<Record<string, ProjectConfiguration>>,
): Pick<ProjectGraph, 'nodes'> => ({
  nodes: Object.fromEntries(
    Object.entries(projects).map(([name, data]) => [
      name,
      { name, type: 'app' as const, data },
    ]),
  ),
});
const NOTHING = graphOf({});

describe('what plugins write to stderr', () => {
  it("keeps each plugin's line, and nothing that others write", () => {
    expect(
      graphWarnings(
        root,
        [
          'a line from Nx\n',
          '@megamono/nx-cargo: cargo metadata failed for b: spawn cargo ENOENT\n',
          "@megamono/nx-apple: can't read a\r\n@megamono/nx-render: render.yaml: no\n",
          "@megamono/nx-apple: can't read a\n",
          'see @megamono/nx-cargo: not a warning\n',
          '@megamono/nx-cargo:\n',
        ],
        NOTHING,
      ),
    ).toEqual([
      "@megamono/nx-apple: can't read a",
      '@megamono/nx-cargo: cargo metadata failed for b: spawn cargo ENOENT',
      '@megamono/nx-render: render.yaml: no',
    ]);
  });

  it("keeps the cause from a tool's output, and none of the file it quotes", () => {
    const manifest = join(realpathSync(root), 'apps/x/Cargo.toml');
    expect(
      graphWarnings(
        root,
        [
          `@megamono/nx-cargo: cargo metadata failed for ${root}/apps/x/Cargo.toml: Command failed: cargo metadata --manifest-path ${root}/apps/x/Cargo.toml
error: unclosed array in ${manifest}
 --> apps/x/Cargo.toml:4:11
  |
4 | token = [ "do-not-print"
`,
          `@megamono/nx-cloudflare: Cannot parse wrangler.toml: Invalid TOML document:\n\n1:  token = "do-not-print\n`,
        ],
        NOTHING,
      ),
    ).toEqual([
      '@megamono/nx-cargo: cargo metadata failed for apps/x/Cargo.toml: error: unclosed array in apps/x/Cargo.toml',
      '@megamono/nx-cloudflare: Cannot parse wrangler.toml: Invalid TOML document.',
    ]);
  });
});

it("gives swift's reason, as nx-apple reports what swift printed", async () => {
  const apple = join(__dirname, '../../../nx-apple');
  const { errors } = JSON.parse(
    readFileSync(join(apple, 'e2e/recordings/swift-errors.json'), 'utf8'),
  ) as { errors: Record<string, string> };
  const built = join(apple, 'dist/index.js');
  const { collectAppleManifests } = createRequire(built)(built) as {
    collectAppleManifests: (
      files: readonly string[],
      workspaceRoot: string,
      runner: (packageRoot: string) => Promise<never>,
    ) => Promise<{ diagnostics: readonly { readonly message: string }[] }>;
  };
  const { diagnostics } = await collectAppleManifests(
    ['swift/A/Package.swift'],
    root,
    (folder) =>
      Promise.reject(
        new Error(errors['unknown-name'].replaceAll('<package>', folder)),
      ),
  );
  expect(
    graphWarnings(
      root,
      diagnostics.map(({ message }) => `@megamono/nx-apple: ${message}\n`),
      NOTHING,
    ),
  ).toEqual([
    "@megamono/nx-apple: swift package dump-package failed for swift/A/Package.swift: Package.swift:4:9: error: cannot find 'X' in scope",
  ]);
});

describe('the process that makes the graph', () => {
  it('keeps what is written to stderr, as text or bytes, and prints none', () => {
    const printed: unknown[] = [];
    const stream = {
      write: (chunk: unknown) => Boolean(printed.push(chunk)),
    } as Parameters<typeof recordStderr>[0] & object;
    const written = recordStderr(stream);
    expect(stream.write('one\n')).toBe(true);
    expect(stream.write(Buffer.from('two\n'))).toBe(true);
    expect(written).toEqual(['one\n', 'two\n']);
    expect(printed).toEqual([]);
  });

  it("sends the graph with what the plugins couldn't read", async () => {
    // Stands in for the repository's own Nx, with a plugin that can't read x.
    // There's no @nx/devkit next to it, as pnpm lays out a repository.
    const nx = join(root, 'node_modules/nx');
    mkdirSync(join(nx, 'src'), { recursive: true });
    writeFileSync(join(root, 'package.json'), '{}');
    writeFileSync(
      join(nx, 'package.json'),
      '{ "name": "nx", "exports": { "./src/*": "./src/*.js" } }',
    );
    writeFileSync(
      join(nx, 'src/devkit-exports.js'),
      `exports.createProjectGraphAsync = async () => {
        process.stderr.write("@megamono/nx-cargo: can't read x\\n");
        return {
          nodes: { edge: { name: 'edge', data: { metadata: { 'megamono:preflight': {
            diagnostics: [{ code: 'cloudflare-config-parse', message: "can't read y" }],
          } } } } },
          dependencies: { edge: [] },
          externalNodes: {},
        };
      };`,
    );
    const folder = process.cwd();
    const write = process.stderr.write;
    const sent: unknown[] = [];
    try {
      await sendGraph(root, 'every-plugin', (graph) => sent.push(graph));
    } finally {
      process.stderr.write = write;
      process.chdir(folder);
    }
    expect(sent).toEqual([
      {
        nodes: { edge: expect.objectContaining({ name: 'edge' }) },
        dependencies: { edge: [] },
        warnings: [
          "@megamono/nx-cargo: can't read x",
          "@megamono/nx-cloudflare: can't read y",
        ],
      },
    ]);
  });
});

describe('a Wrangler config that the plugin keeps the project of', () => {
  // The build of nx-cloudflare, so a problem it adds or renames shows up here.
  // Nx would take a plain require as a dependency of this package.
  const built = join(__dirname, '../../../nx-cloudflare/dist/index.js');
  const { createNodes } = createRequire(built)(built) as {
    createNodes: [
      string,
      (
        files: readonly string[],
        options: object,
        context: { readonly workspaceRoot: string },
      ) => Promise<
        [string, { projects: Record<string, ProjectConfiguration> }][]
      >,
    ];
  };
  const warningsFor = async (
    files: Readonly<Record<string, string | undefined>>,
  ) => {
    for (const [path, content] of Object.entries(files)) {
      const file = join(root, path);
      mkdirSync(content === undefined ? file : dirname(file), {
        recursive: true,
      });
      if (content !== undefined) writeFileSync(file, content);
    }
    const results = await createNodes[1](
      Object.keys(files),
      {},
      {
        workspaceRoot: root,
      },
    );
    const projects = Object.values(
      Object.assign({}, ...results.map(([, { projects }]) => projects)),
    ) as ProjectConfiguration[];
    expect(projects).toHaveLength(1);
    return graphWarnings(
      root,
      [],
      graphOf(
        Object.fromEntries(projects.map((data) => [String(data.name), data])),
      ),
    );
  };

  it.each([
    [
      "JSON that can't be parsed",
      { 'apps/edge/wrangler.jsonc': '{ "name": "edge", services"' },
      'Cannot parse apps/edge/wrangler.jsonc: ',
    ],
    [
      "TOML that can't be parsed",
      { 'apps/edge/wrangler.toml': 'name = "do-not-print' },
      'Cannot parse apps/edge/wrangler.toml at line 1, column 8.',
    ],
    [
      'a list',
      { 'apps/edge/wrangler.json': '[]' },
      'apps/edge/wrangler.json must contain a top-level object',
    ],
    [
      "a file that can't be read",
      { 'apps/edge/wrangler.json': undefined },
      'Cannot read apps/edge/wrangler.json: ',
    ],
    [
      'two configs',
      { 'apps/edge/wrangler.json': '{}', 'apps/edge/wrangler.toml': '' },
      'Multiple Wrangler configs exist in apps/edge',
    ],
    [
      'Cloudflare Pages',
      { 'apps/edge/wrangler.json': '{ "pages_build_output_dir": "dist" }' },
      'apps/edge/wrangler.json configures Cloudflare Pages',
    ],
  ])('is a warning for %s', async (_kind, files, message) => {
    const warnings = await warningsFor(files);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain(`@megamono/nx-cloudflare: ${message}`);
    expect(warnings[0]).not.toMatch(/do-not-print|\n/);
  });

  it("isn't a warning when the config has another problem", async () => {
    // No name, and a Worker that isn't here. The plugin still reads all of it.
    expect(
      await warningsFor({
        'apps/edge/wrangler.json':
          '{ "services": [{ "binding": "A", "service": "elsewhere" }] }',
      }),
    ).toEqual([]);
  });
});
