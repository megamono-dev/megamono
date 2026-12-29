# `@megamono/nx-apple`

Megamono keeps Nx monorepos organized for people and agents, with a clear place for every app, library and decision. Free and MIT licensed.

This plugin lets Nx build and test your Swift packages and Xcode projects alongside everything else, and creates new SwiftUI apps.

## When to use it

Use it when Swift packages or Xcode projects live in the same repo as your other projects, or when you want to add an app for one of Apple's platforms. Xcode and SwiftPM still do the building, and your project files stay as they are.

It needs a repo that uses [Nx](https://nx.dev) 18 or later. Nx is a tool that runs builds and tests across many projects. It works with or without the rest of Megamono. Swift packages need the Swift toolchain. Xcode projects need macOS and Xcode.

## Get started

```sh
npm install --save-dev @megamono/nx-apple
```

Add the plugin to the `plugins` you already have in `nx.json`:

```json
{ "plugins": ["@megamono/nx-apple"] }
```

Then find your app or package in the list, and build it:

```sh
npm exec -- nx show projects
npm exec -- nx run <project>:build
```

## What you get

| When your repo has            | You get these tasks (Nx calls them targets)                                |
| ----------------------------- | -------------------------------------------------------------------------- |
| A Swift package               | `build` and `test`, and `lint` if it has a SwiftLint config                |
| An Xcode project or workspace | `build`, `test` and `archive` for its shared scheme                        |
| An app this plugin created    | The same. With several platforms, also `build-ios`, `test-macos` and so on |

If a project has several shared schemes, [choose one or name a task for each](https://megamono.com/docs/platforms/apple#use-several-schemes). Local packages that your apps use become links between projects.

`megamono doctor` checks Xcode, its SDKs and Swift for these projects, and prints the command that fixes each problem.

## Create an app

This shows the plan for one SwiftUI app on iOS and macOS, with unit tests. Without `--dry-run`, it creates it:

```sh
npm exec -- nx g @megamono/nx-apple:application \
  --name=my-workspace-apple \
  --xcodeProjectName=Indie \
  --directory=apps/apple \
  --platforms=ios,macos \
  --displayName="My App" \
  --bundleIdentifier=com.example.app \
  --dry-run
```

You get `apps/apple/Indie.xcodeproj`. If you leave out `--xcodeProjectName`, Xcode uses the Nx name.

| `--platforms` | Runs on         | Minimum    |
| ------------- | --------------- | ---------- |
| `macos`       | Mac             | macOS 14   |
| `ios`         | iPhone and iPad | iOS 17     |
| `ipados`      | iPad only       | iPadOS 17  |
| `watchos`     | Apple Watch     | watchOS 10 |
| `tvos`        | Apple TV        | tvOS 17    |
| `visionos`    | Apple Vision    | visionOS 1 |

- **Platforms:** it's `macos` if you leave it out. For iOS, `--deviceFamily` can be `iphone`, `ipad` or `universal`.
- **Another minimum:** use `--deploymentTarget=18.0` with one platform. With several, each has its own, such as `--iosDeploymentTarget`.
- **Targets in Xcode:** the platforms share one. `--targetLayout=separate` makes one for each, with the same Swift files. A watchOS app always has its own.
- **Tasks:** `build`, `test` and `archive` use the first platform. Tests pick a simulator that you have installed, and `--destination` chooses another.
- **`megamono.apple.json`** lists the platforms, schemes and minimum versions. If you change the targets in Xcode, change it too.
- **Without signing:** `npm exec -- nx run <project>:archive --codeSigningAllowed=false` checks that an archive builds. It isn't one that you can ship.

It doesn't create widgets, share extensions or Safari extensions, and a watchOS app isn't a companion to an iPhone app. Signing, icons and capabilities are yours to set up.

## Pass more arguments to xcodebuild

`xcodebuildArgs` takes any flag without a setting of its own. This one sets how many test runners work at once:

```json
{
  "plugin": "@megamono/nx-apple",
  "options": {
    "scheme": "MyApp",
    "xcodebuildArgs": {
      "test": ["-parallel-testing-worker-count", "3"]
    }
  }
}
```

- The keys are `build`, `test` and `archive`. A task that you've named under `targets` takes a list instead, and doesn't get the ones above.
- Write each argument as its own entry. Entries aren't split on spaces.
- Swift packages don't use them, and neither does a `deploy` task.
- For the scheme, configuration, destination or build folder, use `scheme`, `configuration`, `destination` or `derivedDataPath`.

`megamono:check` reports a value of the wrong shape as `apple-target`, and those tasks are left out until it's fixed.

## What's cached

Nx stores what a build finishes, not the folder it was built in:

| Task              | What Nx stores                                                              |
| ----------------- | --------------------------------------------------------------------------- |
| `build` for Xcode | The products of the scheme, such as the `.app`, `.appex` or `.framework`    |
| Xcode tools       | The tool, and the bundles, frameworks and dynamic libraries beside it       |
| `build` for Swift | The package's executables and libraries, and the resource bundles they need |
| `archive`         | The `.xcarchive`                                                            |
| `test`, `lint`    | That it passed, and what it printed                                         |

Some builds run every time, for example when an app [shares a package library](https://megamono.com/docs/platforms/apple#apps-that-share-a-package-library) with a framework. [Builds that aren't cached](https://megamono.com/docs/platforms/apple#builds-that-arent-cached) has the reasons, and what to do when a build stops because Nx can't store it.

Each Git worktree has its own build folder, but SwiftPM downloads a package only once for all of them.

### Tasks you write yourself

**Don't let Nx put anything into a folder that Xcode or Swift builds in.** They can take an older app from the cache for the one they just built, and leave it there.

- **Use `@megamono/nx-apple:xcode`.** It builds in `.build` below its `derivedDataPath`, if its `outputs` are only part of that folder. Write the folder's path out in `outputs`. With a pattern such as `*` before it, an older app can stay.
- **`nx:run-commands` isn't safe** if it stores an app from its own DerivedData.
- **With a command of your own on a `build` task,** build in the folder that `products.from` names. It fails if the command builds in `products.to`. It isn't cached.
- **Give each build task its own `derivedDataPath`.** Two with the same one can store each other's apps.
- **With `outputs` of your own** that leave out the products, the build isn't cached. Those are often in `targetDefaults` in `nx.json`. To cache it all the same, set `outputs` for `build` in the project's `project.json` to `["{workspaceRoot}/<folder>/Build/Products"]`. The folder is `products.to` or `productsPath` in the task's options. If the entry in `targetDefaults` also sets `cache: true` and `inputs`, Nx caches the build without its products, and the build warns you.

### Products in another place

Some settings send the products to another folder. The build then passes, and warns you where to look:

- `SYMROOT` or `CONFIGURATION_BUILD_DIR`, also in an `.xcconfig` file.
- Arguments for a single run after `--`, such as `SYMROOT=out`, or `--product` for a Swift package. With `--scratch-path`, nothing is copied. `-- -c release` is fine.

If you do that every time, set `cache` to `false` for the task. Otherwise a build from the cache can leave you without the products. If older products could still be in the usual place, the build deletes them or names them.

## Learn more

- [Swift and Xcode](https://megamono.com/docs/platforms/apple): every option, Fastlane and caching
- [The app generator](https://megamono.com/docs/generators/apple-application)
- [Requirements](https://megamono.com/docs/getting-started/requirements)
- [New to Nx or monorepos? Start with the basics](https://megamono.com/docs/getting-started/new-to-nx)
- [Report an issue](https://github.com/megamono-dev/megamono/issues)

MIT licensed. See [LICENSE](./LICENSE).
