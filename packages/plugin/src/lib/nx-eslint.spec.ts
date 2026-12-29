// @vitest-environment node
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { hasNxEslint } from './nx-eslint';

it('looks for @nx/eslint where Nx does', () => {
  expect(hasNxEslint()).toBe(true);
  const root = mkdtempSync(join(tmpdir(), 'megamono-nx-eslint-'));
  try {
    expect(hasNxEslint([root])).toBe(false);
    const installed = join(root, 'node_modules/@nx/eslint');
    mkdirSync(installed, { recursive: true });
    writeFileSync(join(installed, 'index.js'), '');
    expect(hasNxEslint([join(root, 'apps/web'), root])).toBe(true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
