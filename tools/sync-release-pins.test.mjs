import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import {
  compatibilityFiles,
  sharedSourceFiles,
  syncReleasePins,
  syncSharedSource,
} from './sync-release-pins.mjs';

test('next and latest versions synchronize both scaffold registries without changing third-party pins', async () => {
  const root = await mkdtemp(join(tmpdir(), 'megamono-release-pins-'));
  const put = async (file, value) => {
    await mkdir(dirname(join(root, file)), { recursive: true });
    await writeFile(join(root, file), JSON.stringify(value, null, 2));
  };
  try {
    for (const file of compatibilityFiles)
      await put(file, {
        scaffoldPackages: { '@megamono/plugin': '0.0.1', nx: '23.1.1' },
      });
    for (const version of ['0.1.0-next.0', '0.1.0']) {
      await put('packages/plugin/package.json', {
        name: '@megamono/plugin',
        version,
      });
      await assert.rejects(syncReleasePins(root, true), /differs from release/);
      await syncReleasePins(root);
      await syncReleasePins(root, true);
      for (const file of compatibilityFiles)
        assert.deepEqual(
          JSON.parse(await readFile(join(root, file), 'utf8')).scaffoldPackages,
          { '@megamono/plugin': version, nx: '23.1.1' },
        );
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('checks and synchronizes complete canonical SDK metadata without requiring a release version change', async () => {
  const root = await mkdtemp(join(tmpdir(), 'megamono-registry-sync-'));
  const put = async (file, value) => {
    await mkdir(dirname(join(root, file)), { recursive: true });
    await writeFile(join(root, file), JSON.stringify(value, null, 2));
  };
  try {
    const canonical = {
      scaffoldPackages: { '@megamono/plugin': '0.1.0', nx: '23.2.1' },
      expoSdks: {
        schemaVersion: 1,
        defaultVersion: '57.0.31',
        snapshots: { 57: { requirements: { react: '19.2.3' } } },
      },
    };
    await put(compatibilityFiles[0], canonical);
    for (const file of compatibilityFiles.slice(1))
      await put(file, {
        scaffoldPackages: canonical.scaffoldPackages,
        obsoleteSection: true,
      });
    await put('packages/plugin/package.json', {
      name: '@megamono/plugin',
      version: '0.1.0',
    });
    const before = await Promise.all(
      compatibilityFiles.map((file) => readFile(join(root, file), 'utf8')),
    );
    await assert.rejects(
      syncReleasePins(root, true),
      /compatibility registry differs from canonical/,
    );
    assert.deepEqual(
      await Promise.all(
        compatibilityFiles.map((file) => readFile(join(root, file), 'utf8')),
      ),
      before,
    );
    await syncReleasePins(root);
    await syncReleasePins(root, true);
    for (const file of compatibilityFiles.slice(1))
      assert.equal(await readFile(join(root, file), 'utf8'), before[0]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('checks and copies the source the plugin and the CLI share', async () => {
  const root = await mkdtemp(join(tmpdir(), 'megamono-shared-source-'));
  const [canonical, ...copies] = sharedSourceFiles;
  try {
    for (const file of sharedSourceFiles)
      await mkdir(dirname(join(root, file)), { recursive: true });
    // Missing, then out of date.
    for (const source of [
      'export const one = 1;\n',
      'export const two = 2;\n',
    ]) {
      await writeFile(join(root, canonical), source);
      await assert.rejects(
        syncSharedSource(root, true),
        /run node tools\/sync-release-pins\.mjs/,
      );
      await syncSharedSource(root);
      await syncSharedSource(root, true);
      for (const file of copies)
        assert.equal(await readFile(join(root, file), 'utf8'), source);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
