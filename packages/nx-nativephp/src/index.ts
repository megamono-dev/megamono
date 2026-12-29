import { readFileSync, existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import type { CreateNodes } from '@nx/devkit';
import {
  composerProject,
  commandTarget,
  ownedComposer,
  withInferredAppType,
  type LaravelOptions,
  type ComposerManifest,
} from '@megamono/nx-laravel';
import { parseJsonSource } from './lib/json-source';
import {
  PROJECT_NOTES_METADATA_KEY,
  type ProjectNotesMetadata,
} from './lib/project-notes';

export function nativeTargets(
  root: string,
  platform: 'desktop' | 'mobile',
  runtime: 'system' | 'herd' = 'system',
) {
  const target = (...args: string[]) =>
    commandTarget(root, 'php', ['artisan', ...args], runtime);
  return {
    'native-install': target('native:install'),
    ...(platform === 'desktop'
      ? {
          'native-run': { ...target('native:run'), continuous: true },
          'native-build': target('native:build'),
        }
      : {
          'native-run-ios': {
            ...target('native:run', 'ios'),
            continuous: true,
          },
          'native-run-android': {
            ...target('native:run', 'android'),
            continuous: true,
          },
          'native-package-ios': target('native:package', 'ios'),
          'native-package-android': target('native:package', 'android'),
        }),
  };
}
const DESCRIPTIONS: Readonly<Record<string, string>> = {
  'native-install': 'Set up NativePHP in the app.',
  'native-run': 'Run the desktop app on this machine.',
  'native-build': 'Build the desktop app.',
  'native-run-ios': 'Run the app on an iOS device or simulator.',
  'native-run-android': 'Run the app on an Android device or emulator.',
  'native-package-ios': 'Package the iOS app for release.',
  'native-package-android': 'Package the Android app for release.',
};
function describedTargets(...args: Parameters<typeof nativeTargets>) {
  return Object.fromEntries(
    Object.entries(nativeTargets(...args)).map(([name, target]) => [
      name,
      { ...target, metadata: { description: DESCRIPTIONS[name] } },
    ]),
  );
}
export function nativePlatform(
  manifest: ComposerManifest,
): 'desktop' | 'mobile' | undefined {
  const desktop = Boolean(manifest.require?.['nativephp/desktop']),
    mobile = Boolean(manifest.require?.['nativephp/mobile']);
  if (desktop && mobile)
    throw new Error(
      'NativePHP desktop and mobile packages conflict; use separate Laravel application roots.',
    );
  return desktop ? 'desktop' : mobile ? 'mobile' : undefined;
}
/**
 * What the project's AGENTS.md says about NativePHP, after what
 * @megamono/nx-laravel says about Laravel. An older one says nothing.
 */
function projectNotes(
  platform: 'desktop' | 'mobile',
  laravel: Partial<ProjectNotesMetadata> = {},
): ProjectNotesMetadata {
  return {
    schemaVersion: 1,
    found: [{ what: `NativePHP ${platform} app`, from: 'composer.json' }],
    tools: [...(laravel.tools ?? ['php artisan'])],
    generated: [
      ...(laravel.generated ?? []),
      // On desktop, the folder is only there for people who want to change it.
      ...(platform === 'mobile'
        ? [
            {
              path: 'nativephp/',
              why: 'NativePHP creates the native projects here, and native:install --force deletes everything in it',
            },
          ]
        : []),
    ],
    graph: [...(laravel.graph ?? [])],
  };
}
export const createNodes: CreateNodes<LaravelOptions> = [
  '**/composer.json',
  async (
    paths: string | readonly string[],
    options: LaravelOptions = {},
    context: { workspaceRoot: string },
  ) => {
    const results = (typeof paths === 'string' ? [paths] : paths)
      .filter(ownedComposer)
      .sort()
      .flatMap((file) => {
        const root = dirname(file).replaceAll('\\', '/');
        const manifest = parseJsonSource<ComposerManifest>(
          readFileSync(resolve(context.workspaceRoot, file), 'utf8'),
          file,
        );
        const platform = nativePlatform(manifest);
        if (!platform) return [];
        if (
          !manifest.require?.['laravel/framework'] ||
          !existsSync(resolve(context.workspaceRoot, root, 'artisan'))
        )
          throw new Error(
            `NativePHP requires a complete Laravel application at ${root}.`,
          );
        const base = withInferredAppType(
          context,
          composerProject(root, manifest, true, options),
        );
        return [
          [
            [file],
            {
              projects: {
                [root]: {
                  ...base,
                  targets: {
                    ...base.targets,
                    ...describedTargets(root, platform, options.runtime),
                  },
                  metadata: {
                    ...base.metadata,
                    technologies: ['php', 'composer', 'laravel', 'nativephp'],
                    [PROJECT_NOTES_METADATA_KEY]: projectNotes(
                      platform,
                      (
                        base.metadata as Record<
                          string,
                          Partial<ProjectNotesMetadata> | undefined
                        >
                      )?.[PROJECT_NOTES_METADATA_KEY],
                    ),
                    'megamono:nativephp': {
                      platform,
                      runtime: manifest.require[`nativephp/${platform}`],
                      nativeQualification: 'required-separately',
                    },
                  },
                },
              },
            },
          ],
        ];
      });
    return typeof paths === 'string'
      ? {
          projects: Object.assign(
            {},
            ...results.map(
              ([, result]) => (result as { projects: object }).projects,
            ),
          ),
        }
      : results;
  },
] as unknown as CreateNodes<LaravelOptions>;
export const createNodesV2 = createNodes;
export { default as nativeApplicationGenerator } from './generators/application';
