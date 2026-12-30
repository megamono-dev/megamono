# `create-megamono`

Megamono keeps Nx monorepos organized for people and agents, with a clear place for every app, library and decision. Free and MIT licensed.

This package creates a new Nx monorepo, with your apps, shared code, docs and checks already set up.

## When to use it

Use it to start a new repo with apps, packages to publish, or both. It sets the repo up with [Nx](https://nx.dev), a tool that runs builds and tests across many projects. You run it once, with nothing to install first.

**Already have a repo?** Use [`@megamono/cli`](https://megamono.com/docs/cli) instead. It [looks at your repo first](https://megamono.com/docs/getting-started/adoption), and changes only what you approve.

You need Node 22 or later, on macOS or Linux. Native apps also need their platform's tools, such as Xcode for Apple. The [requirements](https://megamono.com/docs/getting-started/requirements) list them all.

## Get started

Run this from the folder where you keep your projects:

```sh
npx create-megamono my-workspace
```

It asks which apps you want and what to call them, then about packages, a database, styling and local services. When it's done, look around:

```sh
cd my-workspace
npm exec -- nx show projects
```

If you added a site, start it and open the address it prints:

```sh
npm exec -- nx run my-workspace-site:serve
```

## Choose everything up front

Options with more than one word accept dashes or camelCase. The examples and `--help` use dashes.

Flags skip their questions, and `--interactive=false` skips the rest. Add `--dry-run` to see the plan without creating anything:

```sh
npx create-megamono my-workspace \
  --apps=web,api \
  --database-adapter=prisma \
  --database-name=core \
  --services=postgres,redis \
  --service-runner=none \
  --package-manager=npm \
  --interactive=false \
  --dry-run
```

To name your apps, list each one as `type:name`:

```sh
npx create-megamono studio site:marketing api web:admin web
```

The types are `web`, `site`, `api`, `worker`, `mobile`, `desktop`, `apple`, `android` and `extension`. For packages without an app:

```sh
npx create-megamono toolkit \
  --packages=core,client \
  --package-scope=acme \
  --package-access=public \
  --package-manager=npm \
  --interactive=false
```

`--package-access=public` only sets who will be able to install the packages. Nothing gets published.

The [`create-megamono` page](https://megamono.com/docs/cli/create-megamono) explains every flag, and `npx create-megamono --help` lists them.

### Package managers

The new repo uses npm unless you choose `pnpm`, `yarn` or `bun` with `--package-manager`. Yarn has to be version 2 or later. With Yarn 1, it stops before it writes anything and says what to run. With Yarn 4, start with `yarn dlx create-megamono my-workspace --package-manager=yarn`.

It never installs a package globally.

## Create an Apple app

One Xcode project can cover several of Apple's platforms:

```sh
npx create-megamono indie-int apple \
  --apple-project-name=Indie \
  --apple-platforms=ios,macos \
  --package-manager=pnpm \
  --database-adapter=none \
  --interactive=false
```

This creates `apps/apple/Indie.xcodeproj`, with SwiftUI code and unit tests. In Nx, the project is `indie-int-apple`, with a task for each platform:

```sh
cd indie-int
pnpm exec nx run indie-int-apple:build-ios
pnpm exec nx run indie-int-apple:test-macos
```

You need macOS and Xcode to build it, and an iOS simulator to run the iOS tests.

| Flag                    | What it sets                                                                                                             |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| `--apple-platforms`     | Any of `ios`, `ipados`, `macos`, `watchos`, `tvos` and `visionos`, for every Apple app. It's `macos` if you leave it out |
| `--apple-project-name`  | The name in Xcode, without `.xcodeproj`. The folder and the Nx name stay the same                                        |
| `--apple-target-layout` | `multiplatform` shares one target. `separate` makes one for each platform. A watchOS app always has its own              |
| `--apple-device-family` | `universal`, `iphone` or `ipad`, for iOS. `ipados` on its own means iPad only                                            |

You can also give the platforms with the app: `apple:ios+macos` is one app in `apps/apple`, and `apple:reader:ios+macos` names it. For two separate apps, use `apple:phone:ios apple:desktop:macos`.

## What it does and doesn't do

It creates the repo, installs its packages and checks the result. The repo records its Node version in `.nvmrc`, and the oldest one it accepts in `engines` in `package.json`. If you use nvm, run `nvm use` once you're in the folder.

It doesn't deploy or publish anything, start a service or run a database migration. You don't need an account. Look over the example environment files and the database settings before you connect anything real.

## If it stops partway

It works in a folder called `megamono-<name>-staging`, and moves it into place only when every step has worked. If a step fails, `MEGAMONO-RECOVERY.md` in that folder says why. Fix the problem, then continue from the same place:

```sh
npx create-megamono my-workspace --resume
```

If you used `--directory`, add it again. [If it stops partway](https://megamono.com/docs/cli/create-megamono#if-it-stops-partway) says when you have to start over.

## Learn more

- [Every flag and app type](https://megamono.com/docs/cli/create-megamono)
- [Where things go in your new repo](https://megamono.com/docs/getting-started/repository-structure)
- [Start with packages only](https://megamono.com/docs/getting-started/packages-only)
- [Add an app later](https://megamono.com/docs/generators/app)
- [New to Nx or monorepos? Start with the basics](https://megamono.com/docs/getting-started/new-to-nx)
- [Report an issue](https://github.com/megamono-dev/megamono/issues)

MIT licensed. See [LICENSE](./LICENSE).
