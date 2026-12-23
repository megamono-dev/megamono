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

## Follow-up: domutils and postcss-selector-parser

GitHub published these advisories later on December 22, and the audit failed
again with an unchanged lockfile. Unlabelled advisories are moderate:

| Package                 | Was   | Now   | Advisories                                                                                                     | How                                        |
| ----------------------- | ----- | ----- | -------------------------------------------------------------------------------------------------------------- | ------------------------------------------ |
| domutils                | 3.2.2 | 4.1.2 | GHSA-42h4-gpjh-8xhf (high), GHSA-qx47-vpjg-465w, GHSA-f3vc-4w2g-4762, GHSA-5pwf-qwq7-cwxj, GHSA-pvqx-4ghw-x6gp | css-select 7.0.0, scoped to svgo 4.1.0     |
| postcss-selector-parser | 7.1.7 | 7.1.8 | GHSA-67xj-gfww-g738                                                                                            | Lockfile, within all eight declared ranges |

Every path to both packages comes from this repository's development
dependencies: `@nx/next`, `@nx/expo`, `@nx/webpack` and `webpack`. css-select is
the only package that uses domutils, and svgo is the only one that uses
css-select. The eight postcss-selector-parser consumers belong to cssnano and
CSS Modules. No published package reaches either one through its production
dependencies.

### Why css-select moves with domutils

Overriding domutils alone isn't safe. domutils 4 removed the deprecated `isTag`
export, and css-select 6 calls it through its default adapter. With that pair,
`selectAll` fails with `adapter.isTag is not a function`. svgo passes its own
adapter, so it kept working and would have hidden the break.

css-select 7.0.0 declares domutils 4 and css-what 8 and takes `isTag` from
domhandler. svgo 4.1.0 is still the latest release and declares css-select 6, so
the override is scoped to that exact version. It replaces the
`css-select@6.0.0>css-what` override. css-select's own dependencies move with it:
boolbase 2.0.0, nth-check 3.0.1, domhandler 6.0.1, domelementtype 3.0.0 and
dom-serializer 3.2.0. dom-serializer now shares the entities 9.0.0 that parse5
already used, so entities 4.5.0 is gone. postcss-selector-parser 7.1.8 no longer
depends on cssesc.

domutils 4.1.2 was selected over 4.1.0, the first fix, because it requires
dom-serializer 3.2.0. That version includes fixes for GHSA-q2fm-67v7-6h8w and
GHSA-w993-rw2g-cjqj, which npm's audit doesn't report yet.
postcss-selector-parser stays at the first fix: 7.2.0 broke CSS Modules names,
and 7.2.1 reverted that.

These css-select dependencies are ESM-only and require Node 20.19 or later. svgo's
CommonJS entry loads them with `require()` on the supported Node 24 and 26.
css-select 7 also limits `:enabled` to form elements, which SVG doesn't have.

svgo's output was identical before and after for four plugin configurations,
each through its CommonJS and ESM entries. So was the output of cssnano and the
CSS Modules plugins for one stylesheet each. `tools/domutils-tooling.test.mjs`
keeps ten selectors, run through svgo and through css-select's default adapter,
and a deeply nested document that overflows the stack in 3.2.2. The test fails
without the override. These are bounded cases, not proof of equivalence for every
selector or stylesheet.

All eight selected versions are at least 18 days old. pnpm's default minimum
release age is one day, and the repository adds no trust policy or exclusion.

### New workspaces

The override above protects only this repository. It isn't written into the
workspaces Megamono creates, and four kinds of new workspace had the affected
versions. This was checked on December 23 by creating each kind with the packed
packages, installing it and running its package manager's audit:

| New workspace      | Package                        | Dependency  | Brought in by                                       | Now       |
| ------------------ | ------------------------------ | ----------- | --------------------------------------------------- | --------- |
| Web app, Panda CSS | postcss-selector-parser 7.1.1  | production  | Panda CSS 1.12.1                                    | Fixed     |
| API                | domutils 3.2.2, css-what 7.0.0 | development | `@nx/webpack` and webpack, through svgo 4.1.0       | Not fixed |
| Browser extension  | domutils 3.2.2                 | development | WXT 0.21.4, through linkedom and htmlparser2 10.1.0 | Not fixed |
| Mobile app         | domutils 3.2.2, css-what 6.2.2 | production  | react-native-svg 15.15.4, through css-select 5.2.2  | Not fixed |

Packages-only, web (Chakra, Tailwind and StyleX), site, worker, desktop and Apple
workspaces have neither package at an affected version. An earlier version of
this audit said that new workspaces don't bring in svgo. API workspaces do: Nx's
Node generator adds `@nx/webpack`. Mobile workspaces also get svgo 3.3.5, through
react-native-svg-transformer.

New Panda CSS apps now get 1.12.3, published on November 19. It pins
postcss-selector-parser 7.1.8, and newer browserslist and postcss versions. That
clears seven advisories: three for postcss-selector-parser, two for browserslist
and two for postcss.

The other three have no fix to move to. On December 23, the latest svgo (4.1.0),
WXT (0.21.5), linkedom (0.18.15) and react-native-svg (15.16.2) still select the
affected versions. So does the `@nx/webpack` in the latest Nx (24.1.1).

What those three do with the affected code, from reading it:

- **API:** svgo is a build tool there and passes css-select its own adapter. It
  doesn't call domutils, and none of it ships with the API.
- **Browser extension:** WXT uses linkedom to read the extension's own HTML files
  during a build. The affected copy of domutils belongs to htmlparser2, which uses
  it only for `getFeed()`. linkedom doesn't call that.
- **Mobile app:** react-native-svg is part of the app, and it includes css-select.
  It also passes its own adapter, so it doesn't call domutils. `SvgCss` and
  `SvgCssUri` do parse style sheets with css-what. The starter app doesn't use
  them. An app that uses them for SVG files it doesn't control can reach the
  css-what advisories.

domutils 4.1.2 also fixes GHSA-67qx-9g9r-35qr (high), in `getFeed()`. This
repository's audit run didn't report it, so the table above leaves it out.

The same audits report other advisories, mostly through Nx 23.2.1's own
dependencies. Two came from versions Megamono can choose, and both are fixed:

- **Browser extension:** its generator has its own Vite pin, which the Vite
  upgrade above didn't cover. It moves from 8.2.2 to 8.3.7, the version
  Megamono's other generators already use. That clears seven advisories, one of them critical
  (GHSA-p4f5-76q4-ffq7). WXT 0.21.4 accepts any Vite 8.
- **API:** Nx's Node generator puts `axios` in the root production dependencies
  with the range `^1.6.0`, and pnpm reuses the 1.18.1 that Nx itself pins. Only
  the generated end-to-end tests import it. New API workspaces now declare 1.21.1
  in the end-to-end project's development dependencies, and nowhere else. That
  takes the production audit from 11 high and 5 moderate to none. 1.21.1 is the
  first release that also requires a fixed follow-redirects.

The API and extension workspaces still have axios 1.18.1 as a development
dependency, because Nx 23.2.1 depends on that exact version.

## Result

The audit reports zero advisories across 1,657 dependencies, with no exceptions.
The first set of upgrades reached zero across 1,658, before the follow-up. The
[evidence snapshot](tooling-advisories-20261222.evidence.json) records the
reports, artifacts, and provider responses for both, the second under `followUp`.
The new workspaces are under `newWorkspaces` in it.

One published advisory remains outside npm's audit data: GHSA-ph72-6qx5-m2gq
(low) affects glob through 15.0.4 and has no 14.x fix. It concerns the
`includeChildMatches: false` option, which none of the five glob consumers use.
If npm starts reporting it, the audit will fail until those consumers are
qualified on glob 15 or a 14.x fix is released.

This is a dependency result. It is not release approval, and it does not
establish whether any advisory was exploitable in this repository.
