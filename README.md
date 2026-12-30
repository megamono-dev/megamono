# Megamono

Megamono is an Nx-based toolkit for creating, adopting, and governing polyglot monorepos.

## Packages

- `create-megamono` — interactive and non-interactive workspace scaffolding
- `@megamono/cli` — global `megamono` dispatcher for existing workspaces
- `@megamono/plugin` — workspace initialization, governance, documentation, and health tooling
- `@megamono/nx-apple` — Apple and SwiftPM project inference and generators
- `@megamono/nx-cargo` — Cargo and Rust project inference
- `@megamono/nx-cloudflare` — Cloudflare Worker project inference and generators
- `@megamono/nx-extension` — WXT browser-extension inference and generators
- `@megamono/nx-laravel` — Laravel project inference and generators
- `@megamono/nx-nativephp` — NativePHP application generation and inference
- `@megamono/nx-render` — Render Blueprint inference and deployment preflight

## Native Android applications

Add a Kotlin/Jetpack Compose app to an initialized workspace:

```bash
megamono add app android --yes
megamono add app android --name=reader --display-name="Reader" --application-id=com.example.reader --yes
```

The default root is `apps/android`; named instances use `apps/<name>`. For a new
workspace, select Android in the app picker or pass `create-megamono studio android`
(multiple instances work as `android:reader android:admin`). This is a native
Android preset, separate from Expo's `mobile` preset, and ships in `@megamono/plugin`.
JDK 17 and Android SDK 36/build tools 35.0.0 are needed for the generated build,
test, lint, and device-install targets. Generation itself is offline. The existing
`create-megamono` host support remains macOS/Linux; generated Gradle projects and
the Java launcher support Windows paths as well, with cross-host CI qualification.

## Development

[Working on the packages](docs/PACKAGES.md) has the commands for each package, and the
steps to add a generator, a tidy fix or a doctor check.

Use the Node in `.nvmrc` (`nvm use`), or any version from 24.22.1 up, with pnpm
11.28.9, to maintain this repository. CI uses the committed pnpm lockfile. Node
26 runs blocking build, lint, unit, tooling, and fresh-workspace checks. Packed
consumers cover Node 22, 24 and 26, and Node 20 past its end of life. Node's
newest release and nightly run on a schedule and never block. Node 26 users who manage Yarn
or pnpm through [Corepack](https://github.com/nodejs/corepack#how-to-install)
must install Corepack explicitly before enabling it; direct manager installs
remain supported.

Install dependencies and run tasks through the workspace Nx CLI:

```bash
nvm use
npm install --global pnpm@11.28.9
pnpm install --frozen-lockfile
pnpm exec nx run-many -t build
pnpm exec nx run-many -t test
pnpm exec nx run-many -t lint
```

Native dependency install scripts are approved by exact version in the root
`pnpm-workspace.yaml` `allowBuilds` field. After a dependency update, use
`pnpm ignored-builds` to review blocked dependency scripts.

Nx 23.3.1 pins Undici 7.29.0. The scoped `nx` override selects patched Undici
7.30.1 in this repository. Recheck the upstream pin before removing this
override. New workspaces use Nx 23.3.1 without this override, so their development
dependency audits may still report Undici advisories.

Version-qualified overrides move the reviewed Jest, test-exclude, and Rollup
CommonJS consumers to glob 14.0.9, and twelve reviewed consumers to minimatch
11.0.30. svgo uses css-select 7.0.0, which brings domutils 4.1.2, and css-what
8.1.0. Nx and Verdaccio use semver 7.8.6. Eight compiled files in Nx, Verdaccio, fork checker, and the CommonJS
plugin receive guarded compatibility patches for the removed matching APIs and
glob's named ESM export. `tools/minimatch-consumers.provenance.json` records exact
owner versions, tarball integrities, manifests, and original/patched file hashes.
All inputs are checked before any write. ESLint and SWC CLI have exact direct
pins so pnpm can enforce the matching version-qualified overrides.

`pnpm run tooling:test` covers project and file selection, release-tag strategies,
ACL ordering, watch/issue filters, and actual Jest, Vitest, and Rollup consumers.
The Rollup test engine is pinned to 4.67.4. Recheck these overrides and patches
when upgrading the owning tools. They apply only to this repository's toolchain;
Megamono does not emit them into adopted workspaces or narrow its published
Node range. Use the committed lockfile with `pnpm install --frozen-lockfile`; installed
resolutions are verified so stale nested optional dependencies cannot silently
bypass the scoped overrides.

The repository's `pnpm install` postinstall applies a reviewed, hash-guarded patch to
Magicast 0.5.5: its embedded source-map-js 1.2.1 implementation is removed and
replaced with the separately installed, pinned 1.2.2 dependency. This affects
development coverage tooling. The provenance and exact artifact hashes live in
`tools/magicast-bundle.provenance.json`; an unknown artifact or dependency version
fails installation rather than silently skipping either patch set. After an install
with lifecycle scripts disabled, run `pnpm run postinstall` explicitly.
`pnpm run tooling:check` verifies both installed patch sets. The Magicast fixtures
qualify parse/edit/generate, source maps, and Vitest coverage threshold updates.
The tests use the original immutable npm tarball from the install cache; when it
is unavailable, their error gives an explicit prefetch command and
`MEGAMONO_MAGICAST_TARBALL` override. Review and replace this patch when upgrading
Magicast; these local repairs are not upstream releases or audit exceptions.

Inspect the project graph with:

```bash
pnpm exec nx graph
```

## Compatibility

Megamono runs on Node 22 and up. There's no upper limit: on a Node or package
manager newer than the ones Megamono has tested, you get one line that says so.
New workspaces pin Node 26 and use npm 11 by default (or the pnpm, Yarn, or Bun
you pick), Nx 23.3.1, and TypeScript 6. `megamono init` keeps an existing
workspace's npm 9, pnpm 8, Yarn 1.22, or Bun 1.1 or newer, Nx 17–24, and
TypeScript 5.2–6. A new workspace needs Yarn 2 or newer, because Yarn 1 can only
create one by installing a package globally.

| Node                                        | On your machine                               | In CI (`megamono:check --ci`) |
| ------------------------------------------- | --------------------------------------------- | ----------------------------- |
| Has known security problems                 | A warning that names the version to use       | An error                      |
| Past its end of life, such as 18.18+ and 20 | A warning; `create-megamono` stops below 22   | An error                      |
| Below 18.18                                 | An error, because Megamono doesn't run there  | An error                      |
| Pinned in the repository to one of these    | A warning that names the file and the version | An error                      |

The versions and dates ship in the package, and every message says how old they
are. The selected Nx release and application tools must support the active Node version. Read-only survey remains
available when mutation toolchains are not ready. Apple, Cargo, Cloudflare, extension, and Render inference plugins require Nx 18 or newer. CI verifies
packed packages against every supported Nx major and monitors Nx's `next` release in a
non-blocking canary.

New Tauri desktop applications require Rust 1.90 or newer. Their Cargo
requirements keep the core runtime on the matching JavaScript API minor and
the opener plugin on the exact matching npm version, following
[Tauri's version compatibility guidance](https://v2.tauri.app/develop/updating-dependencies/#sync-npm-packages-and-cargo-crates-versions).

## Local package validation

Build and publish every Megamono package to yalc, then run the local CLI from this checkout:

```bash
nvm use
pnpm run yalc:publish
pnpm exec create-megamono <name> \
  --directory=../<name> \
  --local-packages=yalc
```

Activate the repository's Node pin before publishing. pnpm checks the authoring
engine range before the script starts: Node 24.22.1 or newer. The publisher reuses the invoking pnpm CLI
so an older global pnpm cannot replace the selected repository version.

The guided flow selects applications, a named database adapter, web styling for
the app-owned onboarding billboard, optional local services, and finally whether
Springbar should configure the requested apps and services. Chakra is suggested
for a new workspace, while Emotion, Tailwind, Panda, StyleX, CSS Modules, and
inline styles are supported without becoming governance requirements. Automation
can provide the same decisions with positional `type`/`type:name` app descriptors
or the backward-compatible `--apps` list, plus `--styling`,
`--database-adapter`, `--database-name`, `--services`, and `--service-runner`.
`--springbar` is the concise opt-in alias for `--service-runner=springbar`.
Springbar owns the generated configuration; setup never starts services.

In a terminal, use arrow keys and Enter for the package manager, database
adapter, styling, router, and service runner. Services use a checkbox list:
Space toggles an option and Enter continues (an empty selection is allowed).
Applications use a repeatable list: select **Add application**, choose its type,
and enter a name (prefilled with the type). Add multiple instances of the same
type, edit their types/names, or remove them before continuing. The list shows
each app's directory. Repeated types suggest an unused name such as `extension-2`;
invalid names and duplicate directories can be corrected in the prompt.
You can also continue without applications. The next step offers **Set up
publishable packages?**, suggested on when there are no apps and off otherwise.
Add named TypeScript libraries (for example `core` and `client`), choose an npm
scope, and select restricted or public access. Restricted is the default. Nx
creates buildable libraries under `packages/<name>` with package exports;
Megamono discovers them when configuring release governance. These starters
are tagged for Node; review platform boundaries when targeting other runtimes.
Nothing is published during creation. Registry access, credentials, and the
release workflow still require review before publishing. Existing private app
support libraries are not converted into publishable packages.

For packages only, use `create-megamono toolkit --packages=core,client
--package-scope=acme --package-access=restricted --local-packages=yalc
--package-manager=pnpm --interactive=false`. Add `--apps=api` to combine packages
and apps, or `--apps= --packages=` for an empty governed workspace. The selected
package manager is independent of package publication access. Custom registries
can be configured afterward in repository-owned npm/publish configuration.

Positional `type:name` descriptors
and `--apps` remain available for scripts and skip the interactive app list.
Database names remain editable text. Flags skip their corresponding questions;
use `--interactive=false` for automation. Ctrl+C cancels before creation begins.

For existing initialized workspaces, use `megamono add springbar --dry-run`
to inspect candidates, then `megamono add springbar
--springbar-candidates=<names> --yes` to apply. `megamono init --springbar`
combines initial governance adoption with the same optional setup. Existing
`springbar.toml` files are preserved, and ambiguous candidates require explicit
selection. Springbar's MCP server and daemon must be available; Megamono does
not install Springbar or write an unvalidated fallback manifest.

```bash
create-megamono commune \
  site:marketing \
  extension:extension-grids \
  extension:extension-guides \
  api \
  web:admin \
  web
```

A bare type keeps the quick default name (`web` creates `apps/web`). A named
descriptor creates another instance (`web:admin` creates `apps/admin`), so any
application type can be repeated without adding one-off plural flags.

Install both global development commands from their yalc artifacts. The Root
build uses pnpm; this distribution-consumer check intentionally installs the
explicit CLI artifacts and optional hosted peer together with npm. pnpm 11
global installs would resolve the bootstrap CLI dependency from the registry
instead of reusing the local artifact:

```bash
pnpm run yalc:install-clis
command -v create-megamono
megamono --version
```

Initialize an existing Nx workspace with its yalc-linked local plugin:

```bash
yalc add @megamono/plugin --dev --no-pure
pnpm install
# Commit the local dependency link so workspace-init starts from a clean tree.

megamono init --survey --local-packages=yalc
megamono init --local-packages=yalc
```

The local-package mode requires the exact compatible versions of `@megamono/plugin` and any selected platform plugins to exist in the yalc store before workspace creation begins.

New pnpm workspaces receive a bounded `allowBuilds` policy before plugin or
application installation. Selecting Prisma also approves `@prisma/engines` and
`prisma`; other database selections do not receive those approvals. Existing
explicit decisions are retained, and build-script protection is not disabled.

Bootstrap verification uses the same explicit database project ID as generation
(`<scope>-<adapter>-<name>`). Formatting uses `nx format:write --all` because the
staging workspace has no Git history. Managed Prettier exclusions preserve Yalc
package bytes and package-manager lockfiles, independently of whether the
repository chooses to commit those files.

## Public validation releases

All ten packages publish publicly from `megamono-dev/megamono`. The manual release workflow derives publication behavior from a protected channel rather than accepting independent access, release type, or dist-tag values:

- `next` publishes `X.Y.Z-next.N` packages to npm's `next` dist-tag from `main` or a `release/*` branch and creates a GitHub release that isn't marked as the latest.
- `latest` publishes stable packages to npm's `latest` dist-tag from `main` only and creates the latest GitHub release. Promotion requires a clean checkout, matching published npm `next` versions, and a source tree identical to each package's registry-reported `gitHead`. Missing revision history or changed source requires another evaluated `next` release first.

For early builds, add `@next` to the package name, as in `npx create-megamono@next my-workspace`.

The fixed `megamono` release group contains the nine `@megamono/*` packages. `create-megamono` retains an independent version and tag while participating in the same guarded workflow. The workflow serializes every channel, reruns packed consumer fixtures, derives first-release behavior from Git tags, and publishes with npm trusted publishing rather than a long-lived token.

Create protected GitHub environments named `npm-next` and `npm-latest`. Permit `main` and `release/*` for `npm-next`; permit only `main` and require reviewers for `npm-latest`. Configure each npm package's trusted publisher for organization `megamono-dev`, repository `megamono`, and workflow `release.yml`. Leave the npm publisher's environment field unset so the one publisher can serve both protected GitHub environments.

Run `pnpm run release:check` and `pnpm run release:test` to verify registry, public access, repository metadata, MIT licensing, npm listing metadata, package documentation, release groups, channel/ref guards, and stable-promotion behavior locally. Packed-package validation also requires each tarball to include its license and README. Run
`pnpm run release:check-publishing` to verify the live GitHub visibility and
environment protections against `tools/publishing-policy.json`. The release
workflow runs this check before versioning.

The repository is public. `npm-next` allows `main` and `release/*`; `npm-latest`
allows only `main` and requires `ryanhefner` to review the deployment. Self-review
is allowed for this single-maintainer workflow; add a second maintainer before
enabling GitHub's prevent-self-review option.

The release workflow versions manifests without immediately committing or tagging,
synchronizes internal Megamono pins in both compatibility registries, rebuilds and
checks exports, then commits and tags the coherent release. Do not publish a
manually versioned package without also synchronizing its scaffold pins.
An exact version already recorded for local review is supported: if the manifests
and pins need no changes, the helper creates an empty release commit for the new
annotated tags. Existing release tags and unrelated checkout changes still block
the release.

### First publication and npm trust

The packages must exist on npm before their trusted publishers can be registered.
For the first publication, add a short-lived granular npm token as the
`NPM_BOOTSTRAP_TOKEN` environment secret in GitHub's `npm-next` environment.
Grant it package publish permissions covering the new `@megamono/*` packages and
`create-megamono`, with bypass 2FA enabled for unattended publication. Organization
management permissions alone do not grant package publishing access. Revoke the
token after configuring and validating trusted publishing.

The release workflow checks this credential before versioning. It exposes the
token only to first-release authentication and publication steps; subsequent
releases use OIDC. Both paths publish with provenance from the public repository.
When an existing release group adds a new npm package name, select the workflow's
`bootstrap_new_packages` input for its first `next` publication and provide
`NPM_BOOTSTRAP_TOKEN` in `npm-next` with permission to create that package. This
uses token authentication without resetting either group's release history;
ordinary subsequent releases continue to use OIDC. Bootstrap mode is rejected
for `latest`.

`@megamono/nx-nativephp` replaces `@megamono/nx-phpnative` and is a new npm name.
After its first publication, configure its trusted publisher for
`megamono-dev/megamono`, workflow `release.yml`, with direct `npm publish` allowed.
The old name's trusted publisher does not cover the new package. Keep the old
package available, and deprecate it with a pointer to the new name only after the
replacement can be installed. Users must update both their development dependency
and the plugin name in `nx.json`; NativePHP application targets remain unchanged.

The GitHub environments `npm-next` and `npm-latest` are already configured.
`GITHUB_TOKEN` and OIDC credentials are supplied automatically by GitHub.

Dispatch the first `next` release from clean, synchronized `main` after successful
CI, native-execution, and supported Nx compatibility checks. The example initial
version is `0.1.0-next.0` for all ten packages:

```sh
gh workflow run release.yml --ref main -f channel=next -f specifier=0.1.0-next.0
```

For `next`, the workflow checks release policy, builds, tests, lints, and validates
packed exports before publishing. After publication it verifies all ten exact
registry versions, dist-tags, source revisions, and tarball exports. It then runs
all thirteen packed-consumer gates, followed by the complete app-selection matrix
and five production/browser cases using packages installed from public npm.
Consumer verification never publishes to public npm.
The GitHub release for `next` is created only after these checks pass; stable promotion
requires that completed `next` release and its matching source revision. Stable
releases retain full pre-publication qualification and check published artifacts
plus representative registry consumers afterward.

`pnpm run release:qualify` and the manual `Release qualification` workflow still
run the full pre-publication suite using isolated local registries. They do not
require packages to exist on public npm. To repeat public consumer verification
from the exact release checkout, run:

```sh
RELEASE_CHANNEL=next pnpm run release:verify-published
```

Qualification first checks both installed patch sets, runs the tooling
consumer fixtures, and executes `pnpm run security:audit` across all dependency
classes at the low-severity threshold. An unaccepted advisory or registry failure
stops admission before builds or publication. The same audit also runs in CI.
No audit exception is active. The time-limited deepmerge exception was retired
after its advisory was withdrawn; see the
[December advisory audit](docs/audits/tooling-advisories-20261222.md).
`pnpm run tooling:review-minimatch`
prints actual installed consumer resolutions and bounded legacy API evidence;
it is an inventory, not an audit exception or release approval. See the
[tooling dependency audit](docs/audits/tooling-dependencies-20261103.md) for scope,
remediation evidence, and remaining qualification work.

`pnpm run tooling:test` prepares the immutable Magicast and minimatch-consumer
archives recorded in the provenance files, verifies their SHA-512 integrity,
and runs the repair tests against those original bytes. This preparation needs
registry access on a cold runner; a pnpm install does not populate npm's cache.
For an offline run, provide `MEGAMONO_MAGICAST_TARBALL` and
`MEGAMONO_MINIMATCH_TARBALL_DIR` containing the recorded archives. Supplied
archives receive the same integrity checks. Download failures or changed bytes
fail the gate; no tests are skipped.

These fixtures require macOS with Xcode, Rust/Cargo, and `git-filter-repo`, just
like the release workflow. The release workflow synchronizes both scaffold
compatibility registries when versions change.

If publication stops partway through, download the `release-state` artifact. Its
Git bundle preserves the release commit and tags even if they have not been
pushed yet. Inspect each package's exact registry version and finish the missing
publications from that recorded checkout. Never reset a published version or
reuse it for different bytes. If post-publication consumer checks fail, the
release commit and tags are already pushed, but no GitHub release is created;
fix the problem and publish a new `next` version before stable promotion.

Register the publisher for every package with the authenticated npm CLI. Review
any existing configuration with `npm trust list <package> --json` first; preserve
matching publishers and investigate conflicting entries before changing them.
For each of the ten package names, run:

```sh
npm trust github <package> --repository=megamono-dev/megamono --file=release.yml --allow-publish --yes --registry=https://registry.npmjs.org
npm trust list <package> --json --registry=https://registry.npmjs.org
```

The publisher must allow direct `npm publish`, not just staging, and its
environment remains unset to serve both protected channels. npm now supports
multiple publishers; this repository intentionally uses one workflow publisher
per package. Configure it immediately before the first OIDC `next` release:
unvalidated configurations expire after two days. Verify that release succeeds
with provenance before promoting to `latest`. See npm's
[trusted publishing guide](https://docs.npmjs.com/trusted-publishers/) and
[CLI trust reference](https://docs.npmjs.com/cli/v11/commands/npm-trust/).

## Example workspace

`tools/acme` builds acme, the example workspace at
[megamono.com/platforms](https://megamono.com/platforms), from scratch with
Megamono's generators. It needs macOS with Xcode, Rust and the network.

```sh
pnpm exec nx run @megamono/workspace:acme
pnpm exec nx run @megamono/workspace:acme-e2e
```

The first command packs this checkout, builds acme in a temporary folder and
checks its project graph and tests. The second also starts the API and the
daemon and checks that the web app and the Mac app reach them. Both put about
1.2 GB in your home folder and leave it there: Playwright's browsers (1.1 GB) and
the tools' own caches and settings.

Publishing acme is waiting: `megamono-dev/acme` doesn't exist yet, and no
workflow runs these commands. Once it does, they build acme from npm and put it
there. The last one only shows what would be pushed until you add `--push`:

```sh
node tools/acme/build.mjs --version=<version> --out=<folder>
node tools/acme/publish.mjs --from=<folder>
```

To add something to acme, start in `tools/acme/steps.mjs`.

## Specifications

The canonical implementation specifications live in [`docs/specs/megamono`](docs/specs/megamono).
