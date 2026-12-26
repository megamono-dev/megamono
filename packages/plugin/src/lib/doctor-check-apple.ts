/*
 * Doctor's Apple check. It ships with @megamono/nx-apple, and @megamono/plugin
 * keeps it for repositories without that plugin. Edit it only in
 * packages/plugin/src/lib/doctor-check-apple.ts, then run
 * `node tools/sync-shared-files.mjs`.
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, posix } from 'node:path';
import {
  brokenTool,
  highestNeed,
  versionIn,
  type DoctorCheck,
  type DoctorContext,
  type DoctorFinding,
  type DoctorFix,
  type DoctorProject,
} from './doctor-types.js';

const XCODE = '/Applications/Xcode.app';

/** Where each system's SDK is, and how the three project formats name it. */
const SDKS = [
  { name: 'iOS', key: 'ios', setting: 'IPHONEOS', folder: 'iPhoneOS' },
  { name: 'macOS', key: 'macos', setting: 'MACOSX', folder: 'MacOSX' },
  { name: 'watchOS', key: 'watchos', setting: 'WATCHOS', folder: 'WatchOS' },
  { name: 'tvOS', key: 'tvos', setting: 'TVOS', folder: 'AppleTVOS' },
  { name: 'visionOS', key: 'visionos', setting: 'XROS', folder: 'XROS' },
] as const;
type Sdk = (typeof SDKS)[number];

/** Every deployment target a project sets for one system. */
function deploymentTargets(
  context: DoctorContext,
  { root }: DoctorProject,
  sdk: Sdk,
): string[] {
  const versions: string[] = [];
  const collect = (source: string, pattern: RegExp) => {
    for (const match of source.matchAll(pattern))
      versions.push(match[1].replaceAll('_', '.'));
  };
  const manifest = context.read(posix.join(root, 'Package.swift')) ?? '';
  collect(manifest, new RegExp(`\\.${sdk.name}\\(\\s*\\.v([\\d_]+)`, 'g'));
  collect(manifest, new RegExp(`\\.${sdk.name}\\(\\s*"([\\d.]+)"`, 'g'));
  collect(
    context.read(posix.join(root, 'megamono.apple.json')) ?? '',
    new RegExp(`"${sdk.key}"\\s*:\\s*"(\\d[\\d.]*)"`, 'g'),
  );
  let entries: string[] = [];
  try {
    entries = readdirSync(join(context.root, root));
  } catch {
    // The graph can name a folder that's gone. Nothing to read there.
  }
  for (const entry of entries)
    if (entry.endsWith('.xcodeproj'))
      collect(
        context.read(posix.join(root, entry, 'project.pbxproj')) ?? '',
        new RegExp(
          `\\b${sdk.setting}_DEPLOYMENT_TARGET\\s*=\\s*"?(\\d[\\d.]*)`,
          'g',
        ),
      );
  return versions;
}

/** Read from the SDK itself, because asking xcodebuild can take a long time. */
function sdkVersion(developer: string, { folder }: Sdk): string | undefined {
  for (const path of [
    `Platforms/${folder}.platform/Developer/SDKs/${folder}.sdk`,
    `SDKs/${folder}.sdk`,
  ]) {
    try {
      const { Version } = JSON.parse(
        readFileSync(join(developer, path, 'SDKSettings.json'), 'utf8'),
      ) as { Version?: unknown };
      if (typeof Version === 'string') return Version;
    } catch {
      // Not in this one.
    }
  }
  return undefined;
}

/** From `man xcode-select`, and Apple's TN2339. */
function selectXcode(): DoctorFix {
  const command = `sudo xcode-select --switch ${XCODE}`;
  return existsSync(XCODE)
    ? { commands: [command] }
    : {
        commands: [command],
        note: 'Install Xcode from the App Store first: https://apps.apple.com/app/xcode/id497799835',
      };
}

export const appleCheck: DoctorCheck = {
  id: 'apple',
  platform: 'apple',
  manifests: ['Package.swift', 'project.pbxproj'],
  async run(context, projects) {
    const names = projects.map(({ name }) => name);
    if (context.platform !== 'darwin')
      return [
        {
          id: 'xcode',
          message:
            'Xcode only runs on macOS, so it was not checked here. Building these needs a Mac',
          neededBy: names,
        },
      ];
    const base = { category: 'toolchain' as const, neededBy: names };
    const packages = projects.filter(
      ({ root }) =>
        context.read(posix.join(root, 'Package.swift')) !== undefined,
    );
    const needXcode = projects.filter((project) => !packages.includes(project));
    // First, because running a tool with nothing selected opens an installer.
    const selected = await context.run('xcode-select', ['-p']);
    const developer =
      selected.status === 'ok' ? selected.output.split('\n').at(-1) : undefined;
    if (!developer || !existsSync(developer))
      return [
        {
          ...base,
          id: 'xcode',
          status: 'missing',
          message:
            needXcode.length > 0 ? 'Xcode' : 'The Xcode Command Line Tools',
          fix:
            needXcode.length > 0
              ? selectXcode()
              : { commands: ['xcode-select --install'] },
        },
      ];

    const findings: DoctorFinding[] = [];
    let label = 'The Command Line Tools';
    if (needXcode.length > 0) {
      const xcode = await context.run('xcodebuild', ['-version']);
      const version =
        xcode.status === 'ok'
          ? versionIn(xcode.output, /^Xcode (\d+(?:\.\d+)*)/m)
          : undefined;
      const xcodeNames = needXcode.map(({ name }) => name);
      const xcodeBase = { ...base, id: 'xcode', neededBy: xcodeNames };
      const output = xcode.status === 'failed' ? xcode.output : '';
      if (/requires Xcode|CommandLineTools/.test(output))
        return [
          {
            ...xcodeBase,
            status: 'missing',
            message:
              "Xcode. Only the Command Line Tools are selected, and they can't build Xcode projects",
            fix: selectXcode(),
          },
        ];
      if (/license/i.test(output))
        return [
          {
            ...xcodeBase,
            status: 'missing',
            message: "Xcode's license hasn't been accepted, so nothing builds",
            // From `man xcodebuild`.
            fix: { commands: ['sudo xcodebuild -license'] },
          },
        ];
      if (!version)
        findings.push({
          ...brokenTool('xcodebuild', xcode, xcodeNames),
          id: 'xcode',
          fix: {
            commands: ['xcodebuild -version'],
            note: 'Run it to see why.',
          },
        });
      else {
        label = `Xcode ${version}`;
        findings.push({
          ...xcodeBase,
          status: 'ok',
          message: label,
          found: version,
        });
      }
    }

    for (const sdk of SDKS) {
      const available = sdkVersion(developer, sdk);
      if (!available) continue;
      const unmet = projects.flatMap((project) =>
        deploymentTargets(context, project, sdk)
          .filter((target) => context.compareVersions(available, target) < 0)
          .map((version) => ({ version, name: project.name })),
      );
      const highest = highestNeed(unmet, context.compareVersions);
      if (highest)
        findings.push({
          ...base,
          id: `sdk:${sdk.key}`,
          status: 'wrong-version',
          message: `${label} has the ${sdk.name} ${available} SDK < ${highest.version}`,
          found: available,
          needed: highest.version,
          neededBy: [...new Set(unmet.map(({ name }) => name))],
          fix: {
            commands: [],
            note: `Update Xcode in the App Store to a version with the ${sdk.name} ${highest.version} SDK.`,
          },
        });
    }

    const swift = await context.run('swift', ['--version']);
    const version =
      swift.status === 'ok'
        ? versionIn(swift.output, /\bSwift version (\d+(?:\.\d+)+)/)
        : undefined;
    if (!version) return [...findings, brokenTool('swift', swift, names)];
    const unmet = packages.flatMap(({ name, root }) => {
      const needed = /^\/\/\s*swift-tools-version\s*:\s*(\d+(?:\.\d+)*)/m.exec(
        context.read(posix.join(root, 'Package.swift')) ?? '',
      )?.[1];
      return needed && context.compareVersions(version, needed) < 0
        ? [{ version: needed, name }]
        : [];
    });
    const highest = highestNeed(unmet, context.compareVersions);
    return [
      ...findings,
      highest
        ? {
            ...base,
            id: 'swift',
            status: 'wrong-version',
            message: `Swift ${version} < ${highest.version}`,
            found: version,
            needed: highest.version,
            neededBy: unmet.map(({ name }) => name),
            fix: {
              commands: [],
              note: 'Update Xcode in the App Store. Swift comes with it.',
            },
          }
        : {
            ...base,
            id: 'swift',
            status: 'ok',
            message: `Swift ${version}`,
            found: version,
          },
    ];
  },
};
