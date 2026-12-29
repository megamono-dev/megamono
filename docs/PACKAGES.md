# Working on the packages

For people who change Megamono's packages. What the packages do for their users is
in each package's README and at [megamono.com/docs](https://megamono.com/docs).

## Commands

Run a package's tasks through Nx, for example for `@megamono/plugin`:

```sh
pnpm exec nx run @megamono/plugin:typecheck
pnpm exec nx run @megamono/plugin:test
pnpm exec nx run @megamono/plugin:lint
pnpm exec nx run @megamono/plugin:build
```

To try the command line tools from this checkout, run `pnpm run yalc:install-cli`. It
also installs `@playstack/client-auth`, which the hosted commands need, if your Yalc
store has it. The other commands work without it.

## The package READMEs

They all have the same shape, from [the writing guide](WRITING.md#readmes): name,
standard description, one sentence, "When to use it", "Get started" and "Learn more".
Option tables and background go on the docs site.

Keep three headings as they are, because other pages link to them: "What's cached" in
`@megamono/nx-apple`, "Tests and your `.env`" in `@megamono/nx-laravel`, and "Build
scripts on pnpm 11" in `@megamono/plugin`.

## Add a generator that changes projects

Wrap it in `updatesAgentsMap` from `packages/plugin/src/lib/agents/generator.ts`,
and pass the projects in its plan to `planAgentsMap` before the dry run returns.
A platform package uses its own `src/lib/agents-map.ts`, which does nothing in a
workspace without `@megamono/plugin`. A test fails for a generator that isn't
wrapped, unless `generator.spec.ts` lists it with a reason.

## List a generator or an action

`packages/plugin/availability.json` says which generator names are available, held
back or reserved. This command writes the published `generators.json` and
`executors.json` from it, with only the entries marked `available`:

```sh
pnpm exec nx run @megamono/plugin:sync-collections
```

In code, `getGeneratorAvailability` and `assertGeneratorAvailable` give the reason
that a name is held back. The full `emails` generator is one of those, until its
templates and sending to people in several languages have been tested.

## Add a fix to tidy

1. Add `packages/plugin/src/lib/tidy-engine/fixes/<fix-id>.ts`, and export a `TidyFix`:
   its `id`, its `group`, the finding `codes` it resolves, and a `plan` function.
2. In `plan`, return `{ safe: true, summary, apply }` when there's one right
   answer, `{ safe: false, next }` when a person has to choose, or `undefined`
   when the fix doesn't apply. `apply` changes the tree it's given, never the
   disk. List each file it deletes or moves in `deletes` or `moves`.
3. If neither check nor health reports the problem, add a `find` function that
   returns the findings.
4. If the fix writes a file that's generated from something other fixes change,
   add a `follow` function that writes it again. Return the findings that are
   left when it can't write the file.
5. Add one line to the list in `fixes/index.ts`.
6. Add a `describe('<fix-id>')` block with a fixture to `tidy.spec.ts`. A test
   fails if a fix has none.

A new `group` works with `--only` without any other change.

## Add a check to doctor

An Nx plugin brings its own checks by exporting `doctorChecks` from its package:

1. Copy `packages/plugin/src/lib/doctor-types.ts` into the plugin. Megamono's own
   packages list their copy in `tools/sync-shared-files.mjs`.
2. Write a `DoctorCheck`: an `id`, the `platform:` tag it's for, the `manifests`
   that mark such a project, and a `run` function that gets those projects.
3. In `run`, start tools only with `context.run`, which has the time limit and
   turns downloads off. Return a result for each thing you check, or a note when
   the check can't apply on this system.
4. Put a version or path from a file into a command only through `plainVersion` or
   `shellPath`, and give each system the command that the tool's own documentation
   has for it.
5. Export it: `export const doctorChecks: readonly DoctorCheck[] = [goCheck];`

Doctor uses it once the repository lists the plugin in `nx.json`. A check with the
same `id` as one of Megamono's replaces it.

`workspace-init`, `megamono:verify-dependencies` and doctor all call
`src/lib/toolchain-checks.ts` for Node and the package manager. Init carries on with
any pnpm of the right major, and warns about what the other two report as a problem.

## Tests against packed packages

These pack the packages and use them in a temporary repository. Most need the network.

| Task                                             | What it covers                                                                                                                                                             |
| ------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@megamono/plugin:e2e-portfolio-compatibility`   | Adopting a mixed repository on Nx 22.2, TypeScript 5.9 and pnpm 11                                                                                                         |
| `@megamono/plugin:e2e-android`                   | The Android generator, its dry run and the Nx graph                                                                                                                        |
| `@megamono/plugin:e2e-webpack-evidence`          | The Webpack helper, with lazy loading in Node                                                                                                                              |
| `@megamono/plugin:e2e-email-preview-consumer`    | `emails-adopt`, with Chakra Email and Playstack capture                                                                                                                    |
| `@megamono/plugin:e2e-playstack-yalc`            | `content-lib`, `playstack-lint` and `playstack-skills` with npm and pnpm, with Playstack from Yalc                                                                         |
| `@megamono/cli:e2e-isolated-yalc-survey`         | That a survey changes nothing: not the repository, the Yalc store or Yalc's own list of installs. Uses Nx 22.7.8 and 23.3.1, and keeps its logs in `tmp/survey-isolation/` |
| `@megamono/cli:e2e-playstack-yalc`               | Setting up Playstack from Yalc                                                                                                                                             |
| `nx-apple:e2e-platforms`                         | All six Apple platforms in both target layouts, with their unit test bundles. Keeps its report in `tmp/apple-platforms`                                                    |
| `nx-apple:e2e-portfolio`                         | A real Xcode project that you name. See below                                                                                                                              |
| `create-megamono:e2e-apple-local-registry`       | Creating a macOS app                                                                                                                                                       |
| `create-megamono:e2e-apple-ios-local-registry`   | A new pnpm repository with an iOS app: build, test and an unsigned archive                                                                                                 |
| `create-megamono:e2e-apple-named-local-registry` | An `Indie.xcodeproj` beside the original Nx project name                                                                                                                   |
| `nx-cargo:e2e-native-execution`                  | Cargo build, test and Clippy in a path with spaces, a lint failure, the cache, and Tauri's arguments with a stand-in CLI                                                   |
| `nx-nativephp:e2e-php-consumer`                  | Both PHP plugins, after a normal install and after `npm ci`. Doesn't need PHP                                                                                              |

A pass covers what the table says, and no more. None of these prove that signing,
real devices, app stores or a deployment work.

- **Android:** set `MEGAMONO_ANDROID_NATIVE_E2E=true`, `JAVA_HOME` and `ANDROID_HOME`
  to build an APK too, and run its JVM test and Android Lint. It never installs onto a
  device. The native execution workflow does this on macOS, Linux and Windows.
- **Apple, from a local registry:** run these one at a time, because each one stamps
  the same build. The npm one needs the npm version in the compatibility registry.
  Nx puts the folder of the running Node first on `PATH`, so use a Node that comes
  with that npm.
- **Expo:** the packed runs cover SDK 54 with Nx 23.3.1, and SDK 57.0.34 with Nx
  23.2.1. They run Doctor, the web, iOS and Android exports, TypeScript and the
  generated unit test. Other SDKs, and native and cloud builds, need runs of their own.
- **NativePHP:** it uses Nx 23.3.1. Set `MEGAMONO_TEST_NX_VERSION` to `22.2.3` or
  `24.0.4` for the other versions, which the compatibility workflow also runs.

### Try a real Xcode project

This finds the project through the built plugin, runs its tasks and checks the
archive. It also checks that the project's own repository didn't change:

```sh
NX_APPLE_PORTFOLIO_ROOT=/path/to/repo \
NX_APPLE_PORTFOLIO_MANIFEST=apps/apple/App.xcodeproj/project.pbxproj \
NX_APPLE_PORTFOLIO_SCHEME=App \
pnpm exec nx run nx-apple:e2e-portfolio
```

`NX_APPLE_PORTFOLIO_DESTINATION`, `NX_APPLE_PORTFOLIO_CONFIGURATION` and
`NX_APPLE_PORTFOLIO_TARGETS` are optional. They're `platform=macOS`, `Debug` and
`build,test,archive` if you leave them out.

### Try NativePHP with real Laravel apps

```sh
node packages/nx-nativephp/e2e/consumer.mjs --composer --resolve
```

This also downloads Laravel and works out the Composer dependencies of a desktop and
a mobile app, without installing them or running their scripts. Set
`MEGAMONO_TEST_PHP` to PHP 8.4 or later, and `MEGAMONO_TEST_COMPOSER` to Composer. It
doesn't change the PHP that Herd uses. The last recorded run, on September 6, 2026,
used Laravel 13 and PHP 8.4.13. When you upgrade, compare the PHP version with
[NativePHP Mobile's own manifest](https://github.com/NativePHP/mobile-air/blob/4.3.2/composer.json).

## Workarounds to remove

- **WXT 0.21.4** adds its import transform even with `imports: false`, so the
  extension template turns it off in the `config:resolved` hook. Try again without the
  hook when you raise the WXT version. See
  [WXT's auto-imports](https://wxt.dev/guide/essentials/config/auto-imports).
- **Chakra 3.37** has a wrong `cornerShape` type, so generated apps and themes skip
  type checks of dependencies. Remove that once Chakra has fixed it.
