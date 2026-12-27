# `create-megamono`

Create a new Megamono workspace: an Nx monorepo with conventions,
documentation, and governance configured from the first commit.

[Getting started](https://megamono.com/docs/cli/create-megamono) ·
[Repository structure](https://megamono.com/docs/workflows/repository-structure) ·
[Requirements](https://megamono.com/docs/workflows/requirements)

## When to use this package

Start here when you want a new repository containing applications, publishable
TypeScript packages, or both. The guided setup creates the Nx workspace and
configures the local Megamono plugin. You do not need to install a global CLI first.

For an existing Nx workspace, use
[`@megamono/cli`](https://megamono.com/docs/cli) and the
[adoption workflow](https://megamono.com/docs/workflows/adoption) instead.

## Create your first workspace

Use Node 22 or newer and run `create-megamono` with npm. Generated workspaces
pin the recommended Node 26 version in `.nvmrc`:

```sh
npx create-megamono my-workspace
```

The default package manager for the new workspace is npm; pnpm, Yarn, and Bun are
also supported through `--package-manager`. Yarn has to be version 2 or newer;
with Yarn 1, creation stops before it writes anything and says what to run. With
Yarn 4, start with `yarn dlx create-megamono my-workspace --package-manager=yarn`.
Creation never installs a package globally. Local workspace creation does not require a hosted account
or Playstack.

Creation installs the exact Nx baseline with matching Nx plugins and verifies
the installed versions before generating applications. The workspace records
its Node version in `.nvmrc` and the oldest it accepts in `engines.node`; run `nvm use` after entering
the repository when using nvm. Source export conditions use the workspace's
scope rather than Nx's `@org/source` placeholder.

The guided flow selects named applications, optional publishable TypeScript
packages, a database adapter, web styling, and local services. Springbar can
optionally configure the requested apps and services; setup never starts them.
Use arrow keys and Enter for menus, and Space to toggle services.

After setup, explore the generated projects:

```sh
cd my-workspace
npm exec nx -- show projects
```

Use a reported project name with `npm exec nx -- show project <project>` to see
its targets, then run the appropriate development target. Native applications
need their platform toolchains. Review generated environment examples and
database configuration before connecting services.

## Choose a starting shape

Create a web application and API without the guided prompts:

```sh
npx create-megamono my-workspace \
  --apps=web,api \
  --database-adapter=prisma \
  --database-name=core \
  --services=postgres,redis \
  --service-runner=none \
  --package-manager=npm \
  --interactive=false
```

Use positional `type:name` descriptors for a marketing site and several apps:

```sh
npx create-megamono studio site:marketing api web:admin web
```

Or start a toolkit with publishable packages and no applications:

```sh
npx create-megamono toolkit \
  --packages=core,client \
  --package-scope=acme \
  --package-access=public \
  --package-manager=npm \
  --interactive=false
```

Package creation does not publish anything. Add `--dry-run` to preview a setup.
Use `npx create-megamono --help` for the full command reference.

## Create an iOS-first Apple workspace

Create one Xcode project for iOS and macOS:

```sh
npx create-megamono indie-int apple \
  --apple-project-name=Indie \
  --apple-platforms=ios,macos \
  --apple-target-layout=multiplatform \
  --apple-device-family=universal \
  --package-manager=pnpm \
  --database-adapter=none \
  --interactive=false
```

This creates `apps/apple/Indie.xcodeproj`, with native target/scheme `Indie`
and Nx project `indie-int-apple`. The selected SwiftUI platforms and unit tests
stay in this one Xcode project. Build with
`pnpm exec nx run indie-int-apple:build-ios` or
`pnpm exec nx run indie-int-apple:build-macos`, test with the corresponding
`test-ios` or `test-macos` target, or open its `.xcodeproj` in Xcode.
Use macOS with Xcode and an installed iOS simulator runtime for native execution.

`--apple-platforms` accepts `ios,ipados,macos,watchos,tvos,visionos`. iOS defaults
to iPhone and iPad; `ipados` selects iPad only. The default without a platform
choice remains macOS. Platform shorthands such as `apple:ios` and
`apple:ios+macos` also keep the app named `apple` under `apps/apple`; selecting
another platform does not create another app directory.
`apple:reader:ios+macos` explicitly selects a named app with several platforms;
`apple:phone:ios apple:desktop:macos` creates separate application projects.
An explicit global `--apple-platforms` selection applies to every Apple app.

`--apple-project-name` preserves the requested case for the native project,
targets, schemes and default display name. It does not rename the app directory
or Nx project. Supply the base name, such as `Indie`, without `.xcodeproj`.

`--apple-target-layout=multiplatform` shares supported platforms in one target;
`separate` creates one native target per platform inside each app's Xcode
project. watchOS always receives its own standalone target. Interactive creation
asks for platforms and, for multiple selections, the target layout. `--dry-run`
prints the actual platform flags passed to each generator.

## Options

| Option                  | Values                                                                                                        |
| ----------------------- | ------------------------------------------------------------------------------------------------------------- |
| `--apps`                | `web`, `api`, `worker`, `mobile`, `desktop`, `apple`, `android`, `site`, `extension`; optional `:name` suffix |
| `--packages`            | Comma-separated TypeScript library names under `packages/`                                                    |
| `--package-scope`       | npm scope for generated libraries                                                                             |
| `--package-access`      | `restricted` (default), `public`; creation does not publish                                                   |
| `--database-adapter`    | `none`, `prisma`, `drizzle`                                                                                   |
| `--database-name`       | Database project name                                                                                         |
| `--styling`             | `chakra`, `emotion`, `tailwind`, `panda`, `stylex`, `css-modules`, `inline`                                   |
| `--apple-platforms`     | `ios`, `ipados`, `macos`, `watchos`, `tvos`, `visionos`; comma-separated                                      |
| `--apple-project-name`  | Case-preserving native name, such as `Indie`; defaults to the Nx project name                                 |
| `--apple-target-layout` | `multiplatform` (default), `separate`                                                                         |
| `--apple-device-family` | `universal`, `iphone`, `ipad`; iOS/iPadOS only                                                                |
| `--router`              | `pages` (default), `app`                                                                                      |
| `--services`            | `postgres`, `redis`, `clickhouse`, `typesense`                                                                |
| `--service-runner`      | `none`, `springbar`                                                                                           |
| `--springbar`           | Shortcut for `--service-runner=springbar`                                                                     |
| `--package-manager`     | `npm`, `pnpm`, `yarn`, `bun`                                                                                  |
| `--directory`           | Target directory for the new workspace                                                                        |
| `--interactive=false`   | Disable guided prompts                                                                                        |
| `--dry-run`             | Print the plan without creating a workspace                                                                   |
| `--resume`              | Continue a failed creation from its staging directory with the recorded options                               |
| `--help`                | Show usage and options                                                                                        |

Use `--apps=` to create without applications and `--packages=` to skip
publishable libraries. Pass app descriptors positionally or through `--apps`,
not both. See the [requirements guide](https://megamono.com/docs/workflows/requirements)
for the scaffold baseline, supported package managers, and platform-specific tools.

## What happens during creation

Megamono builds the workspace from a reviewed plan and configures its applications,
libraries, and repository tooling. Service configuration is optional. It does not
deploy applications, publish packages, start services, or run database migrations.
Application behavior, environment values, credentials, and release approval stay
with your repository.

Creation runs in a `megamono-<name>-staging` directory next to the destination
and moves it into place only after every step succeeds. When a step fails, the
staging directory keeps `MEGAMONO-RECOVERY.md` and `.megamono-create-state.json`.
Rerun `create-megamono <name> --resume` from the same directory (add the original
`--directory` if you used one) to rerun the failed step and continue with the
recorded options; completed steps are skipped. Pass only the name, `--directory`
and `--dry-run` with `--resume`. A failure before any step completed, or state
recorded by a different create-megamono version, cannot be resumed; remove the
staging directory and start over.

## Related packages

- [`@megamono/cli`](https://megamono.com/docs/cli) — the `megamono` command for working with an existing workspace
- [`@megamono/plugin`](https://megamono.com/docs/generators) — workspace-local generators, conventions, and checks
- [Platform plugins](https://megamono.com/docs/platforms) — native projects, Workers, browser extensions, Render, and PHP

For help, use the [documentation](https://megamono.com/docs) or
[report an issue](https://github.com/megamono-dev/megamono/issues).

## License

MIT © Ryan Hefner
