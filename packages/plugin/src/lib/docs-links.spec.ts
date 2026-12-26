import { posix } from 'node:path';
import { rewriteDocumentLinks } from './docs-links';

const moves = new Map([
  ['docs/specs/web/00-contract.md', 'docs/specs/web-00-contract.md'],
  ['docs/specs/web/01-my notes (v2).md', 'docs/specs/web-01-my notes (v2).md'],
  ['docs/specs/api/00-contract.md', 'docs/specs/api-00-contract.md'],
  ['docs/plans/web/20260823-ship.md', 'docs/plans/web-20260823-ship.md'],
]);
const back = new Map([...moves].map(([from, to]) => [to, from]));

async function rewrite(source: string, from: string, map = moves) {
  return rewriteDocumentLinks({
    source,
    from,
    to: map.get(from) ?? from,
    relocate: (path) => map.get(path) ?? path,
  });
}

/** Rewrites there and back, and expects the same bytes at the end. */
async function roundTrip(source: string, from: string): Promise<string> {
  const there = (await rewrite(source, from)).content;
  const home = await rewrite(there, moves.get(from) ?? from, back);
  expect(home.content).toBe(source);
  return there;
}

describe('rewriteDocumentLinks', () => {
  it.each([
    ['[a](00-contract.md)', '[a](web-00-contract.md)'],
    ['[a](./00-contract.md#scope)', '[a](./web-00-contract.md#scope)'],
    ['[a](../api/00-contract.md "API")', '[a](api-00-contract.md "API")'],
    [
      '[a](../../plans/web/20260823-ship.md?plain=1#L3)',
      '[a](../plans/web-20260823-ship.md?plain=1#L3)',
    ],
    ['[a](<01-my notes (v2).md#x>)', '[a](<web-01-my notes (v2).md#x>)'],
    ['[a](01-my%20notes%20(v2).md)', '[a](web-01-my%20notes%20(v2).md)'],
    ['[ref]: ../api/00-contract.md', '[ref]: api-00-contract.md'],
    ['![pic](images/flow.png)', '![pic](web/images/flow.png)'],
    ['[code](../../../src/index.ts)', '[code](../../src/index.ts)'],
    [
      '[root](/docs/specs/api/00-contract.md)',
      '[root](/docs/specs/api-00-contract.md)',
    ],
    [
      'See <a href="../api/00-contract.md#x">it</a>.',
      'See <a href="api-00-contract.md#x">it</a>.',
    ],
    [
      '> - [a](\n>   ../api/00-contract.md)',
      '> - [a](\n>   api-00-contract.md)',
    ],
    [
      '| x |\n| --- |\n| [`a]`](../api/00-contract.md) |',
      '| x |\n| --- |\n| [`a]`](api-00-contract.md) |',
    ],
    [
      '[![i](images/i.png)](../api/00-contract.md)',
      '[![i](web/images/i.png)](api-00-contract.md)',
    ],
    ['[a](../api/)', '[a](api/)'],
    ['<a href=../api/00-contract.md>x</a>', '<a href=api-00-contract.md>x</a>'],
    [
      '<p>\n<a class="x" href=../api/00-contract.md#x title=y>x</a>\n</p>',
      '<p>\n<a class="x" href=api-00-contract.md#x title=y>x</a>\n</p>',
    ],
    ['[a](../api/00-contract&period;md)', '[a](api-00-contract&period;md)'],
    [
      '<a href="../api/00&#45;contract.md#x&amp;y">x</a>',
      '<a href="api-00&#45;contract.md#x&amp;y">x</a>',
    ],
    [
      '<a href="../api/00&#x2d;contract.md&#35;x">x</a>',
      '<a href="api-00&#x2d;contract.md&#35;x">x</a>',
    ],
  ])('keeps %s pointing at the same place', async (before, after) => {
    expect(await roundTrip(before, 'docs/specs/web/00-contract.md')).toBe(
      after,
    );
  });

  it.each([
    '```md\n[a](../api/00-contract.md)\n```',
    '~~~\n[a]: ../api/00-contract.md\n~~~',
    'text\n\n    [a](../api/00-contract.md)\n',
    '- item\n\n  ```\n  [a](../api/00-contract.md)\n  ```',
    'Write `[a](../api/00-contract.md)` for a link.',
    '<!-- [a](../api/00-contract.md) <a href="../api/00-contract.md"> -->',
    '[a](https://example.com/docs/specs/api/00-contract.md)',
    '[a](mailto:docs@example.com)',
    '[a](#scope)',
    '[a]({{ site.url }}/x.md)',
    'docs/specs/api/00-contract.md',
    '[a](&#109;ailto&colon;docs@example.com)',
    '[a](https&#58;//example.com/00-contract.md)',
    '<a title="set href=../api/00-contract.md">x</a>',
    '<p>\nset href=../api/00-contract.md\n</p>',
    '\\<a href=../api/00-contract.md>',
    '`<a href=../api/00-contract.md>`',
  ])('leaves %j as it is', async (source) => {
    const result = await rewrite(source, 'docs/specs/web/00-contract.md');
    expect(result).toEqual({ content: source, changes: [] });
  });

  it('updates paths in front matter and nothing else there', async () => {
    const source = `---
id: spec-web-0000
summary: See docs/specs/api/00-contract.md, not web/00.
related: ['../api/00-contract.md', "docs/plans/web/20260823-ship.md#next"]
---

Text
`;
    expect(await roundTrip(source, 'docs/specs/web/00-contract.md')).toBe(`---
id: spec-web-0000
summary: See docs/specs/api-00-contract.md, not web/00.
related: ['api-00-contract.md', "docs/plans/web-20260823-ship.md#next"]
---

Text
`);
  });

  it('updates links from a file that stays', async () => {
    const source =
      '# Repo\r\n\r\n[web](docs/specs/web/00-contract.md#x) and [other](docs/DESIGN.md)\r\n';
    const { content, changes } = await rewrite(source, 'README.md');
    expect(content).toBe(
      '# Repo\r\n\r\n[web](docs/specs/web-00-contract.md#x) and [other](docs/DESIGN.md)\r\n',
    );
    expect(changes).toEqual([
      {
        line: 3,
        before: 'docs/specs/web/00-contract.md#x',
        after: 'docs/specs/web-00-contract.md#x',
      },
    ]);
  });

  it('handles a byte order mark, emoji and MDX', async () => {
    const source =
      '\uFEFF# 🎉 é\n\n🎉 [a](../../specs/web/00-contract.md)\n\n<a href="../../specs/web/00-contract.md">x</a>\n';
    const { content } = await rewrite(source, 'docs/guide/en/index.mdx');
    expect(content).toBe(
      source.replaceAll('specs/web/00-contract.md', 'specs/web-00-contract.md'),
    );
  });

  it('leaves an expression in MDX alone', async () => {
    const source = 'See <a href={page}>x</a>.\n\n<a href={page}>x</a>\n';
    const { content } = await rewriteDocumentLinks({
      source,
      from: 'docs/guide/en/index.mdx',
      to: 'docs/guide/index.mdx',
      relocate: (path) => path,
    });
    expect(content).toBe(source);
  });

  it('keeps links that leave the repository', async () => {
    const source = '[issue](../../../../../issues/1)';
    const { content } = await rewrite(source, 'docs/specs/web/00-contract.md');
    expect(posix.join('docs/specs', content.slice(8, -1))).toBe(
      posix.join('docs/specs/web', '../../../../../issues/1'),
    );
  });
});
