import assert from 'node:assert/strict';
import test from 'node:test';

import { validateNextPromotion } from './check-next-promotion.mjs';
import { resolveReleaseChannel } from './resolve-release-channel.mjs';

const request = (overrides = {}) => ({
  channel: 'next',
  specifier: '',
  repository: 'megamono-dev/megamono',
  refName: 'main',
  refType: 'branch',
  hasMegamonoRelease: false,
  hasCreateRelease: false,
  ...overrides,
});

test('resolves the initial next release from main', () => {
  assert.deepEqual(resolveReleaseChannel(request()), {
    channel: 'next',
    specifier: 'prerelease',
    preid: 'next',
    distTag: 'next',
    prerelease: true,
    firstRelease: true,
    useBootstrapToken: true,
  });
});

test('allows an exact next version from a release branch', () => {
  assert.equal(
    resolveReleaseChannel(
      request({
        refName: 'release/0.1',
        specifier: '0.1.0-next.0',
        hasMegamonoRelease: true,
        hasCreateRelease: true,
      }),
    ).specifier,
    '0.1.0-next.0',
  );
});

test('subsequent next releases use OIDC unless new package bootstrap is explicitly selected', () => {
  const history = { hasMegamonoRelease: true, hasCreateRelease: true };
  const normal = resolveReleaseChannel(request(history));
  assert.equal(normal.firstRelease, false);
  assert.equal(normal.useBootstrapToken, false);
  const bootstrap = resolveReleaseChannel(
    request({ ...history, bootstrapNewPackages: true }),
  );
  assert.equal(bootstrap.useBootstrapToken, true);
  // A new package name must not reset the version history of the existing groups.
  assert.equal(bootstrap.firstRelease, false);
  assert.equal(bootstrap.specifier, normal.specifier);
  assert.equal(bootstrap.distTag, 'next');
});

test('new package bootstrap cannot enable token publishing on latest or accept truthy strings', () => {
  assert.throws(
    () =>
      resolveReleaseChannel(
        request({ channel: 'latest', bootstrapNewPackages: true }),
      ),
    /next channel/,
  );
  assert.throws(
    () => resolveReleaseChannel(request({ bootstrapNewPackages: 'false' })),
    /must be a boolean/,
  );
});

test('rejects next publication from a feature branch', () => {
  assert.throws(
    () => resolveReleaseChannel(request({ refName: 'feature/release-test' })),
    /main or a release\/\* branch/,
  );
});

test('resolves latest only from main with prior release history', () => {
  assert.deepEqual(
    resolveReleaseChannel(
      request({
        channel: 'latest',
        hasMegamonoRelease: true,
        hasCreateRelease: true,
      }),
    ),
    {
      channel: 'latest',
      specifier: 'patch',
      preid: '',
      distTag: 'latest',
      prerelease: false,
      firstRelease: false,
      useBootstrapToken: false,
    },
  );
  assert.throws(
    () =>
      resolveReleaseChannel(
        request({
          channel: 'latest',
          refName: 'release/0.1',
          hasMegamonoRelease: true,
          hasCreateRelease: true,
        }),
      ),
    /only publish from main/,
  );
});

test('rejects incompatible channel versions and split release histories', () => {
  assert.throws(
    () => resolveReleaseChannel(request({ specifier: '0.1.0' })),
    /X\.Y\.Z-next\.N/,
  );
  assert.throws(
    () =>
      resolveReleaseChannel(
        request({ hasMegamonoRelease: true, hasCreateRelease: false }),
      ),
    /release histories are inconsistent/,
  );
});

test('requires every stable package to match its published next version', () => {
  assert.doesNotThrow(() =>
    validateNextPromotion([
      {
        name: '@megamono/plugin',
        currentVersion: '0.1.0-next.3',
        publishedVersion: '0.1.0-next.3',
        publishedRevision: 'a'.repeat(40),
        currentTree: 'b'.repeat(40),
        publishedTree: 'b'.repeat(40),
      },
    ]),
  );
  assert.throws(
    () =>
      validateNextPromotion([
        {
          name: '@megamono/plugin',
          currentVersion: '0.1.0-next.3',
          publishedVersion: '0.1.0-next.2',
        },
      ]),
    /Stable promotion preflight failed/,
  );
});

test('stable promotion rejects changed source or missing registry revision even when versions match', () => {
  const published = {
    name: '@megamono/plugin',
    currentVersion: '0.1.0-next.3',
    publishedVersion: '0.1.0-next.3',
    publishedRevision: 'a'.repeat(40),
    currentTree: 'b'.repeat(40),
    publishedTree: 'b'.repeat(40),
  };
  assert.doesNotThrow(() => validateNextPromotion([published]));
  assert.throws(
    () =>
      validateNextPromotion([{ ...published, currentTree: 'c'.repeat(40) }]),
    /source does not match/,
  );
  assert.throws(
    () =>
      validateNextPromotion([{ ...published, publishedRevision: undefined }]),
    /source does not match/,
  );
  assert.throws(
    () => validateNextPromotion([{ ...published, publishedTree: '' }]),
    /source does not match/,
  );
});
