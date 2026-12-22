---
id: 'audit-tooling-advisories-20261222'
type: 'audit'
status: 'current'
visibility: 'internal'
projects: ['megamono']
topics: ['dependencies', 'release', 'testing']
summary: 'December advisory upgrades and retirement of the deepmerge exception'
date: '2026-12-22'
supersedes: 'audit-deepmerge-release-admission-20261113'
references:
  [
    'spec-megamono-0000',
    'audit-tooling-dependencies-20261103',
    'audit-deepmerge-release-admission-20261113',
  ]
external_references: []
standard: 'spec-megamono-0000'
---

# December advisory upgrades

## Standard

`pnpm run security:audit` must report no unaccepted advisory at low severity or
above, for every dependency class. Findings are fixed by upgrading. Overrides
are exact and scoped to a reviewed consumer, and patched tools keep recorded
provenance. This audit follows the
[November 3 tooling review](tooling-dependencies-20261103.md), which stays as
historical evidence.

## Findings

The audit began failing with an unchanged lockfile because new advisories were
published. All of them are resolved by upgrades. Unlabelled advisories are moderate:

| Package     | Was          | Now          | Advisories                                                                             | How                                                        |
| ----------- | ------------ | ------------ | -------------------------------------------------------------------------------------- | ---------------------------------------------------------- |
| vite        | 8.3.5        | 8.3.7        | GHSA-p4f5-76q4-ffq7 (critical)                                                         | Direct range and new-workspace pin                         |
| cross-spawn | 7.0.6        | 7.1.2        | GHSA-ghv9-86vm-4v8m (critical), GHSA-w3gc-668g-rf8f (high), GHSA-m6qr-m48x-3xhh (high) | Lockfile, within declared ranges                           |
| minimatch   | 11.0.4       | 11.0.15      | GHSA-cf2h-pxjq-68xw (high), GHSA-c859-jr93-m5j4, GHSA-hqmv-qgp3-jx75                   | Direct pin and the twelve existing scoped overrides        |
| ws          | 8.22.0       | 8.23.4       | GHSA-37g9-w4hg-h9qr (high)                                                             | Lockfile, within declared ranges                           |
| parse5      | 8.0.1        | 8.1.1        | GHSA-wp8c-jm64-5g84 (high)                                                             | Lockfile, within declared ranges                           |
| glob        | 14.0.3       | 14.0.9       | GHSA-qxr8-q827-836c, GHSA-c6wh-w8c3-cv3g                                               | The five existing scoped overrides                         |
| terser      | 5.51.2       | 5.51.4       | GHSA-6jpm-p5cq-9q44                                                                    | Lockfile, within declared ranges                           |
| css-what    | 7.0.0        | 8.1.0        | GHSA-4x64-245j-54h4, GHSA-2xp8-p559-r942, GHSA-9j36-46c5-8qff                          | New overrides for svgo 4.1.0 and css-select 6.0.0          |
| semver      | 7.8.5, 6.3.1 | 7.8.6, 6.3.2 | GHSA-rfgr-cjwv-66j6                                                                    | Package pins, lockfile, and overrides for Nx and Verdaccio |

### Versions above the first fix

Some first-fixed versions have since received advisories of their own, or a
regression fix, so the next clean release was selected:

- minimatch 11.0.8 is already reported for GHSA-3924-r96c-gp9w. Upstream has also
  published GHSA-2mvf-44v5-7m6v, GHSA-49wm-jrhm-7jr8, and GHSA-x3pc-7mcg-p4r2,
  the last fixed in 11.0.14. Release 11.0.15 is the first whose own range excludes
  `@isaacs/nonrecursive-glob-match` versions affected by GHSA-5r2g-5pfx-4x5m.
- ws 8.23.0 is affected by GHSA-rx28-c24h-x234, GHSA-w7p6-25gg-jppr,
  GHSA-8862-65x6-997w, and GHSA-25qv-j4h4-x525. All are fixed in 8.23.4.
- glob 14.0.9 completes the fix for GHSA-c6wh-w8c3-cv3g (GHSA-hp5p-9wvv-f553) and
  fixes GHSA-c2rc-mfgr-7g6v.
- cross-spawn 7.1.2 fixes a 7.1.0 regression in batch files found through `PATH`.
- terser 5.51.4 removes source maps accidentally included in 5.51.3.

pnpm's default minimum release age and supply-chain checks stayed on, with no
exclusions. No selected release was too new for them.

### css-what crosses a major version

svgo 4.1.0 is the latest release and declares css-what 7, and no 7.x fix exists.
Version 8 is ESM-only and requires Node 20.19 or later; this repository's
tooling uses Node 24 and 26, which can `require()` it. svgo returned identical
output with css-what 7.0.0 and 8.1.0 for six cases: three plugin configurations,
each through its CommonJS and ESM entries. `tools/css-what-tooling.test.mjs`
retains a recorded case and a deeply nested selector that overflows the stack in
7.0.0. These are bounded cases, not proof of equivalence for every selector.

### Reviewed patches

`tools/minimatch-consumers.provenance.json` records the new minimatch and glob
manifests and tarball integrities, which match the lockfile. The four patched
owners, their eight files, and all original and patched hashes are unchanged.

### Published packages and new workspaces

`@megamono/cli`, `@megamono/plugin`, `@megamono/nx-cloudflare`, and
`@megamono/nx-extension` pinned semver 7.8.5 as a runtime dependency; they now
pin 7.8.6. The compatibility registry selected vite 8.3.5 for new workspaces; it
now selects 8.3.7. A registry query over every exact pin in the published
packages, scaffold packages, and database adapters returned no other advisory.
Versions already published to npm keep their old pins until the next release.
The overrides here apply only to this repository. Existing workspaces must
update Vite themselves.

### The deepmerge exception is retired

GitHub withdrew GHSA-gcqx-w48m-w2h4 on November 16, 2026, and npm no longer
returns it for deepmerge 4.3.1. The exception expired on December 13, after which
the gate rejected every audit, including a clean one. It is removed, not renewed:
no exception is active, and any advisory at low severity or above now blocks. The
scope, expiry, and report-integrity checks remain, with their tests, for any
future reviewed exception.

## Result

The audit reports zero advisories across 1,658 dependencies, with no exceptions.
The [evidence snapshot](tooling-advisories-20261222.evidence.json) records the
reports, artifacts, and provider responses.

One published advisory remains outside npm's audit data: GHSA-ph72-6qx5-m2gq
(low) affects glob through 15.0.4 and has no 14.x fix. It concerns the
`includeChildMatches: false` option, which none of the five glob consumers use.
If npm starts reporting it, the audit will fail until those consumers are
qualified on glob 15 or a 14.x fix is released.

This is a dependency result. It is not release approval, and it does not
establish whether any advisory was exploitable in this repository.
