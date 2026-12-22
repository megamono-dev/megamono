// Prints the newest Node on a channel, for the compatibility workflow.
//
//   node tools/newest-node.mjs release   the newest version, alphas included
//   node tools/newest-node.mjs nightly   last night's build
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';

const { rcompare, valid } = createRequire(
  new URL('../packages/cli/package.json', import.meta.url),
)('semver');

export const indexes = {
  release: 'https://nodejs.org/dist/index.json',
  nightly: 'https://nodejs.org/download/nightly/index.json',
};

export function newestNode(entries) {
  const [newest] = entries
    .map(({ version }) => valid(version))
    .filter(Boolean)
    .sort(rcompare);
  if (!newest) throw new Error('The Node index lists no versions.');
  return newest;
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  const index = indexes[process.argv[2]];
  if (!index)
    throw new Error(`Give a channel: ${Object.keys(indexes).join(' or ')}.`);
  const response = await fetch(index, { signal: AbortSignal.timeout(30_000) });
  if (!response.ok) throw new Error(`${index} answered ${response.status}.`);
  console.log(newestNode(await response.json()));
}
