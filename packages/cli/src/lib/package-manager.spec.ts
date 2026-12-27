import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { PACKAGE_MANAGERS, packageManagerAdapter } from './package-manager.js';

describe('package-manager adapters', () => {
  it('allows pnpm dependency mutations to update the lockfile in CI', () => {
    expect(packageManagerAdapter('pnpm').installArgs()).toEqual([
      'install',
      '--no-frozen-lockfile',
    ]);
  });
  it.each([
    ['npm', ['npm', ['exec', 'nx', '--', 'show', 'projects']]],
    ['pnpm', ['pnpm', ['exec', 'nx', 'show', 'projects']]],
    ['yarn', ['yarn', ['nx', 'show', 'projects']]],
    ['bun', ['bunx', ['nx', 'show', 'projects']]],
  ] as const)('renders %s executable delegation', (manager, expected) => {
    expect(
      packageManagerAdapter(manager).exec('nx', ['show', 'projects']),
    ).toEqual(expected);
  });

  it.each(PACKAGE_MANAGERS)('renders %s dependency operations', (manager) => {
    const adapter = packageManagerAdapter(manager);
    expect(adapter.installArgs()).toContain('install');
    expect(
      adapter.addArgs(['example@1.0.0'], { development: true, exact: true }),
    ).toContain('example@1.0.0');
  });

  it.each(PACKAGE_MANAGERS)('never installs globally with %s', (manager) => {
    const adapter = packageManagerAdapter(manager);
    const commands = [
      adapter.installArgs(),
      adapter.addArgs(['example'], { development: true, exact: true }),
      adapter.exec('nx', ['report'])[1],
    ];
    for (const args of commands)
      expect(args.join(' ')).not.toMatch(
        /^(?:global|create)\b|(?:^| )(?:-g|--global)\b/,
      );
  });

  const classic = '# yarn lockfile v1\n';
  const workspaces = { workspaces: ['packages/*'] };
  it.each([
    ['pnpm', { 'pnpm-workspace.yaml': '' }, {}, ['add', '-w', 'x']],
    ['pnpm', {}, {}, ['add', 'x']],
    ['yarn', { 'yarn.lock': classic }, workspaces, ['add', '-W', 'x']],
    ['yarn', { 'yarn.lock': classic }, {}, ['add', 'x']],
    ['yarn', { 'yarn.lock': '__metadata:\n' }, workspaces, ['add', 'x']],
    [
      'yarn',
      {},
      { ...workspaces, packageManager: 'yarn@1.22.22' },
      ['add', '-W', 'x'],
    ],
    [
      'yarn',
      { 'yarn.lock': classic },
      { ...workspaces, packageManager: 'yarn@4.9.4' },
      ['add', 'x'],
    ],
    ['npm', {}, workspaces, ['install', 'x']],
    ['bun', {}, workspaces, ['add', 'x']],
  ] as const)(
    'adds to a workspace root with %s %j %j',
    async (manager, files, manifest, expected) => {
      const root = await mkdtemp(join(tmpdir(), 'megamono-add-'));
      try {
        await writeFile(join(root, 'package.json'), JSON.stringify(manifest));
        for (const [name, content] of Object.entries(files))
          await writeFile(join(root, name), content);
        expect(packageManagerAdapter(manager).addArgs(['x'], { root })).toEqual(
          expected,
        );
      } finally {
        await rm(root, { recursive: true });
      }
    },
  );
});
