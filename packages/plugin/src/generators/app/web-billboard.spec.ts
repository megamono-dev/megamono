import { createRequire } from 'node:module';
import { runInNewContext } from 'node:vm';
import { JsxEmit, ModuleKind, transpileModule } from 'typescript';
import { describe, expect, it } from 'vitest';
import { WEB_STYLING_OPTIONS } from '../../lib/web-styling';
import { billboardSource, type BillboardOptions } from './web-billboard';

const localRequire = createRequire(__filename);
const { createElement } = localRequire('react') as {
  createElement: (component: unknown) => unknown;
};
const { renderToStaticMarkup } = localRequire('react-dom/server') as {
  renderToStaticMarkup: (element: unknown) => string;
};

const options: BillboardOptions = {
  workspaceName: 'Example',
  surfaces: ['Marketing site', 'Nest API'],
  services: ['PostgreSQL'],
  commands: ['pnpm exec nx graph', 'pnpm exec nx run megamono:check'],
};

function render(overrides: Partial<BillboardOptions> = {}) {
  const source = billboardSource({ ...options, ...overrides }, 'inline');
  const compiled = transpileModule(source, {
    compilerOptions: { module: ModuleKind.CommonJS, jsx: JsxEmit.ReactJSX },
    fileName: 'index.tsx',
  });
  const output = { exports: {} as { default: unknown } };
  runInNewContext(compiled.outputText, {
    exports: output.exports,
    require: (name: string) =>
      name === 'next/head'
        ? { __esModule: true, default: () => null }
        : localRequire(name),
  });
  return renderToStaticMarkup(createElement(output.exports.default));
}

describe('web onboarding billboard', () => {
  it.each(WEB_STYLING_OPTIONS.filter((styling) => styling !== 'auto'))(
    'emits valid TSX and the shared onboarding structure for %s',
    (styling) => {
      const source = billboardSource(options, styling);
      const compiled = transpileModule(source, {
        compilerOptions: { module: ModuleKind.ESNext, jsx: JsxEmit.Preserve },
        fileName: 'index.tsx',
        reportDiagnostics: true,
      });
      expect(compiled.diagnostics).toEqual([]);
      expect(source).toContain('Example is ready to build.');
      expect(source).toContain('Start with the documentation');
      expect(source).toContain('>01</');
      expect(source).toContain('>04</');
    },
  );

  it('renders the workspace, workflow, services and working resource links', () => {
    const html = render();
    expect(html).toMatch(/<h1[^>]*>Example is ready to build\.<\/h1>/);
    expect(
      [...html.matchAll(/<h2[^>]*>([^<]*)<\/h2>/g)].map((match) => match[1]),
    ).toEqual([
      'Generated surfaces',
      'Requested services',
      'How to use Megamono',
      'Keep building with Commune',
    ]);
    expect(
      [...html.matchAll(/<code[^>]*>([^<]*)<\/code>/g)].map(
        (match) => match[1],
      ),
    ).toEqual(options.commands);
    expect(html).toContain('Marketing site');
    expect(html).toContain('PostgreSQL');
    expect(html).toMatch(
      /href="https:\/\/megamono.com\/docs">Start with the documentation<\/a>/,
    );
    for (const href of [
      'https://megamono.com',
      'https://playstack.dev',
      'https://springbar.app',
      'https://www.commune.software',
    ]) {
      expect(html).toContain(`href="${href}" target="_blank" rel="noreferrer"`);
    }
    expect(
      [...html.matchAll(/aria-hidden="true">(\d{2})<\/span>/g)].map(
        (match) => match[1],
      ),
    ).toEqual(['01', '02', '03', '04']);
  });

  it('handles a workspace without services without inventing requested resources', () => {
    const html = render({ services: [] });
    expect(html).toContain('None requested');
    expect(html).not.toContain('PostgreSQL');
  });

  it('renders workspace names and selected resources as text rather than markup', () => {
    const name = 'Example "workspace" <script>alert(1)</script> {team}';
    const html = render({
      workspaceName: name,
      surfaces: ['<img src=x>'],
      services: ['Redis & PostgreSQL'],
    });
    expect(html).not.toContain('<script>');
    expect(html).not.toContain('<img');
    expect(html).toContain(
      '&lt;script&gt;alert(1)&lt;/script&gt; {team} is ready to build.',
    );
    expect(html).toContain('&lt;img src=x&gt;');
    expect(html).toContain('Redis &amp; PostgreSQL');
  });
});
