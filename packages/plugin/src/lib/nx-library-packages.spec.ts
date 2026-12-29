// @vitest-environment node
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { missingNxPackages } from './nx-library-packages';

let base: string;
beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), 'megamono-nx-packages-'));
});
afterEach(() => rmSync(base, { recursive: true, force: true }));

const install = (folder: string, name: string) => {
  const path = join(base, folder, 'node_modules', name);
  mkdirSync(path, { recursive: true });
  writeFileSync(join(path, 'index.js'), '');
};
const missing = () =>
  missingNxPackages({ root: join(base, 'repo'), devkit: join(base, 'store') });

it('finds both in this repository', () => {
  expect(missingNxPackages()).toEqual([]);
});

it.each([
  [[], ['@nx/js', '@nx/eslint']],
  [['@nx/eslint'], ['@nx/js']],
  [['@nx/js'], ['@nx/eslint']],
  [['@nx/js', '@nx/eslint'], []],
])('with %j at the root, %j is missing', (installed, expected) => {
  for (const name of installed) install('repo', name);
  expect(missing()).toEqual(expected);
});

it("takes only @nx/eslint from next to Nx's own packages, as Nx does", () => {
  install('store', '@nx/js');
  install('store', '@nx/eslint');
  expect(missing()).toEqual(['@nx/js']);
});
