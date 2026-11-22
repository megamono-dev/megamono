import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

if (process.platform !== 'darwin')
  throw new Error(
    'Apple platform qualification requires macOS and Xcode with the selected SDKs installed.',
  );
const workspace = resolve(import.meta.dirname, '../../..');
const require = createRequire(join(workspace, 'package.json'));
const { createTreeWithEmptyWorkspace } = require('@nx/devkit/testing');
const {
  appleApplicationGenerator,
} = require('./packages/nx-apple/dist/generators/application/application.js');
const {
  collectAppleManifests,
  projectsFromAppleManifests,
} = require('./packages/nx-apple/dist/lib/apple.js');
const {
  appleXcodeArguments,
} = require('./packages/nx-apple/dist/executors/xcode/xcode.js');
const {
  defaultAppleDestination,
} = require('./packages/nx-apple/dist/lib/platforms.js');
const root = await mkdtemp(join(tmpdir(), 'megamono-apple-platforms-'));
const reportRoot = join(workspace, 'tmp/apple-platforms');
await mkdir(reportRoot, { recursive: true });
const report = {
  schemaVersion: 1,
  runtime: process.version,
  checks: [],
  status: 'running',
  limitation:
    'Unsigned SDK builds and test-bundle compilation; no physical-device, signing, App Store, extension or companion qualification.',
};
const cases = [
  ['ios', 'ios', 'ios'],
  ['ipados', 'ipados', 'ipados'],
  ['macos', 'macos', 'macos'],
  ['watchos', 'watchos', 'watchos'],
  ['tvos', 'tvos', 'tvos'],
  ['visionos', 'visionos', 'visionos'],
  ['shared-ios', 'ios,macos,tvos,visionos,watchos', 'ios'],
  ['shared-macos', 'ios,macos,tvos,visionos,watchos', 'macos'],
  ['separate-ios', 'ios,macos', 'ios', 'separate'],
  ['separate-macos', 'ios,macos', 'macos', 'separate'],
  ['named-ios', 'ios,macos', 'ios', 'multiplatform', 'Indie'],
  ['named-macos', 'ios,macos', 'macos', 'multiplatform', 'Indie'],
];
try {
  for (const [
    name,
    platforms,
    platform,
    targetLayout,
    xcodeProjectName,
  ] of cases) {
    const consumer = join(root, name);
    const tree = createTreeWithEmptyWorkspace();
    await appleApplicationGenerator(tree, {
      name: 'apple-fixture',
      platforms,
      targetLayout,
      xcodeProjectName,
      directory: 'apps/apple',
      skipFormat: true,
    });
    for (const change of tree.listChanges()) {
      if (change.type === 'DELETE') continue;
      const file = join(consumer, change.path);
      await mkdir(dirname(file), { recursive: true });
      await writeFile(file, change.content);
    }
    const manifest = `apps/apple/${xcodeProjectName ?? 'apple-fixture'}.xcodeproj/project.pbxproj`;
    const collected = await collectAppleManifests(
      [manifest, 'apps/apple/megamono.apple.json'],
      consumer,
    );
    assert.deepEqual(collected.diagnostics, []);
    const project = projectsFromAppleManifests(
      collected.records,
      consumer,
    )[0][1].projects['apps/apple'];
    const target =
      project.targets[platforms.includes(',') ? `build-${platform}` : 'build'];
    assert.equal(target.executor, '@megamono/nx-apple:xcode');
    assert.equal(target.options.platform, platform);
    if (xcodeProjectName) assert.equal(target.options.scheme, xcodeProjectName);
    const options = { ...target.options, codeSigningAllowed: false };
    const args = appleXcodeArguments(
      options,
      defaultAppleDestination(platform, 'build'),
    );
    args[args.length - 1] = 'build-for-testing';
    console.log(`Apple SDK qualification: ${name}`);
    let output;
    try {
      output = execFileSync('xcodebuild', args, {
        cwd: consumer,
        encoding: 'utf8',
        timeout: 240_000,
        maxBuffer: 24_000_000,
      });
    } catch (error) {
      await writeFile(
        join(reportRoot, `${name}.log`),
        `${error.stdout ?? ''}\n${error.stderr ?? ''}`,
      );
      throw error;
    }
    assert(output.includes('TEST BUILD SUCCEEDED'));
    await writeFile(join(reportRoot, `${name}.log`), output);
    report.checks.push({ name, platform, status: 'passed' });
    await writeFile(
      join(reportRoot, 'report.json'),
      JSON.stringify(report, null, 2),
    );
  }
  report.status = 'passed';
} catch (error) {
  report.status = 'failed';
  report.failure = error.message;
  throw error;
} finally {
  await writeFile(
    join(reportRoot, 'report.json'),
    JSON.stringify(report, null, 2),
  );
  if (report.status === 'passed')
    await rm(root, { recursive: true, force: true });
  else console.error(`Apple fixture retained at ${root}`);
}
