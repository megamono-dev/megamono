import { createTreeWithEmptyWorkspace } from '@nx/devkit/testing';
import { describe, expect, it } from 'vitest';
import type { PackageManager } from './package-manager';
import { findRenamedNativePhpPackage } from './renamed-packages';
import {
  renderWorkspaceInitSurvey,
  surveyWorkspaceInit,
} from './workspace-init-plan';

const OLD = '@megamono/nx-phpnative';
const NEW = '@megamono/nx-nativephp';
const RENAME_IN_NX_JSON = `node -e "const fs=require('fs');fs.writeFileSync('nx.json',fs.readFileSync('nx.json','utf8').replaceAll('${OLD}','${NEW}'))"`;

function fixture(
  manifest: Record<string, unknown>,
  plugins: readonly unknown[] = [],
  files: Readonly<Record<string, string>> = {},
) {
  const tree = createTreeWithEmptyWorkspace();
  tree.write(
    'package.json',
    JSON.stringify({ name: 'fixture', private: true, ...manifest }),
  );
  tree.write('nx.json', JSON.stringify({ plugins }));
  for (const [path, source] of Object.entries(files)) tree.write(path, source);
  return tree;
}

describe('the NativePHP package rename', () => {
  it('finds nothing in a workspace that uses the new name or neither', () => {
    expect(findRenamedNativePhpPackage(fixture({}))).toBeNull();
    const renamed = fixture({ devDependencies: { [NEW]: '^0.1.0' } }, [NEW]);
    expect(findRenamedNativePhpPackage(renamed)).toBeNull();
    expect(surveyWorkspaceInit(renamed).recommendations).toEqual([]);
  });

  it.each([
    ['dependencies', `npm install ${NEW}`, `npm uninstall ${OLD}`],
    [
      'devDependencies',
      `npm install --save-dev ${NEW}`,
      `npm uninstall ${OLD}`,
    ],
    [
      'optionalDependencies',
      `npm install --save-optional ${NEW}`,
      `npm uninstall ${OLD}`,
    ],
    [
      'peerDependencies',
      `npm pkg delete peerDependencies.${OLD}`,
      `npm install --save-dev ${NEW}`,
    ],
  ])('finds the old name in %s', (field, ...commands) => {
    const tree = fixture({ [field]: { [OLD]: '0.1.0-next.1' } });
    expect(findRenamedNativePhpPackage(tree)).toMatchObject({
      paths: ['package.json'],
      dependencyFields: [field],
      nxPlugin: false,
      commands,
    });
  });

  it.each([
    ['string', OLD],
    ['object', { plugin: OLD, options: { runtime: 'herd' } }],
  ])('finds the old name as a %s in nx.json plugins', (_form, entry) => {
    const tree = fixture({}, ['@megamono/nx-laravel', entry]);
    expect(findRenamedNativePhpPackage(tree)).toMatchObject({
      paths: ['nx.json'],
      dependencyFields: [],
      nxPlugin: true,
      commands: [`npm install --save-dev ${NEW}`, RENAME_IN_NX_JSON],
    });
  });

  it('reads an nx.json that has comments', () => {
    const tree = fixture({}, [], {
      'nx.json': `{\n  // Laravel first\n  "plugins": ["${OLD}"]\n}\n`,
    });
    expect(findRenamedNativePhpPackage(tree)?.nxPlugin).toBe(true);
  });

  it.each([
    ['peerDependencies', true],
    ['dependencies', false],
    ['devDependencies', false],
    ['optionalDependencies', false],
  ])('explains the removed peer dependency for %s: %s', (field, explained) => {
    const note = `If consumers need the peer dependency, declare ${NEW} in peerDependencies with the range you support.`;
    const finding = findRenamedNativePhpPackage(
      fixture({ [field]: { [OLD]: '0.1.0-next.1' } }),
    );
    expect(finding).not.toBeNull();
    expect(finding?.message.includes(note)).toBe(explained);
  });

  it('does not repeat steps that are already done', () => {
    const tree = fixture({ devDependencies: { [OLD]: '*', [NEW]: '*' } }, [
      OLD,
      NEW,
    ]);
    const finding = findRenamedNativePhpPackage(tree);
    expect(finding?.commands).toEqual([`npm uninstall ${OLD}`]);
    expect(finding?.message).toContain(
      `nx.json already registers ${NEW}, so delete the ${OLD} entry`,
    );
  });

  it('finds generator defaults under the old name', () => {
    const generators = { [`${OLD}:application`]: { platform: 'mobile' } };
    const nx = (value: object) =>
      fixture({ devDependencies: { [NEW]: '*' } }, [], {
        'nx.json': JSON.stringify(value),
      });
    expect(findRenamedNativePhpPackage(nx({ generators }))).toMatchObject({
      paths: ['nx.json'],
      nxDefaults: [`${OLD}:application`],
      commands: [RENAME_IN_NX_JSON],
    });
    // The replacement would leave two entries with one name.
    const both = findRenamedNativePhpPackage(
      nx({
        plugins: [OLD],
        generators: {
          ...generators,
          [`${NEW}:application`]: {},
          [OLD]: { application: {} },
        },
      }),
    );
    expect(both?.commands).toEqual([]);
    expect(both?.message).toContain(
      `defaults for both ${OLD}:application and ${NEW}:application`,
    );
    expect(both?.message).toContain(`Rename ${OLD} in the plugins`);
    expect(both?.message).toContain(`Rename ${OLD} in the generators`);
  });

  const pnpmWorkspace = { 'pnpm-workspace.yaml': "packages:\n  - 'libs/*'\n" };
  const workspaces = { workspaces: ['libs/*'] };
  it.each<
    [
      string,
      PackageManager,
      Record<string, unknown>,
      Record<string, string>,
      string,
      string,
    ]
  >([
    [
      'npm',
      'npm',
      workspaces,
      { 'package-lock.json': '{}' },
      'npm install --save-dev',
      'npm uninstall',
    ],
    [
      'pnpm',
      'pnpm',
      {},
      { 'pnpm-lock.yaml': '' },
      'pnpm add --save-dev',
      'pnpm remove',
    ],
    [
      'a pnpm workspace',
      'pnpm',
      { packageManager: 'pnpm@11.24.0' },
      pnpmWorkspace,
      'pnpm add --workspace-root --save-dev',
      'pnpm remove --workspace-root',
    ],
    [
      'a Yarn 1 workspace',
      'yarn',
      workspaces,
      { 'yarn.lock': '# yarn lockfile v1\n' },
      'yarn add --ignore-workspace-root-check --dev',
      'yarn remove --ignore-workspace-root-check',
    ],
    [
      'a Yarn 4 workspace',
      'yarn',
      workspaces,
      { 'yarn.lock': '__metadata:\n  version: 8\n' },
      'yarn add --dev',
      'yarn remove',
    ],
    [
      'Bun',
      'bun',
      workspaces,
      { 'bun.lock': '{}' },
      'bun add --dev',
      'bun remove',
    ],
  ])(
    'gives the commands for %s',
    (_name, packageManager, manifest, files, add, remove) => {
      const tree = fixture(
        { ...manifest, devDependencies: { [OLD]: '0.1.0-next.1' } },
        [OLD],
        files,
      );
      expect(findRenamedNativePhpPackage(tree)).toMatchObject({
        packageManager,
        commands: [`${add} ${NEW}`, RENAME_IN_NX_JSON, `${remove} ${OLD}`],
      });
    },
  );

  it('gives a repository on the old name its replacement from survey', () => {
    const tree = fixture(
      {
        packageManager: 'pnpm@11.24.0',
        devDependencies: {
          '@megamono/nx-laravel': '0.1.0-next.1',
          [OLD]: '0.1.0-next.1',
        },
      },
      ['@megamono/nx-laravel', { plugin: OLD, options: { runtime: 'herd' } }],
      { 'pnpm-lock.yaml': '', ...pnpmWorkspace },
    );
    const changes = tree.listChanges();
    const reason = `${OLD} was renamed to ${NEW}. Replace it with: pnpm add --workspace-root --save-dev ${NEW} && ${RENAME_IN_NX_JSON} && pnpm remove --workspace-root ${OLD}`;

    const survey = surveyWorkspaceInit(tree);
    expect(
      JSON.parse(renderWorkspaceInitSurvey(survey, 'json')).recommendations,
    ).toEqual([
      {
        module: 'inference',
        action: 'configure',
        paths: ['package.json', 'nx.json'],
        reason,
      },
    ]);
    expect(renderWorkspaceInitSurvey(survey)).toContain(
      `- inference: configure; resolve around package.json, nx.json — ${reason}\n`,
    );
    expect(
      survey.capabilities.find(({ module }) => module === 'inference'),
    ).toMatchObject({ status: 'decision-required', conflicts: [reason] });
    expect(tree.listChanges()).toEqual(changes);
  });

  it('follows an explicitly selected package manager in survey', () => {
    const tree = fixture({ devDependencies: { [OLD]: '*' } });
    const host = {
      platform: 'linux' as const,
      active: { node: 'v24.0.0' },
      selectedPackageManager: 'bun' as const,
      ready: true,
      issues: [],
      activation: [],
    };
    expect(
      surveyWorkspaceInit(tree, { host }).recommendations[0].reason,
    ).toContain(`bun add --dev ${NEW} && bun remove ${OLD}`);
  });
});
