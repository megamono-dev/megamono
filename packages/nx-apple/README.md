# `@megamono/nx-apple`

Bring Swift packages, Xcode projects, and Xcode workspaces into your Nx project
graph. Run native build and test tasks alongside the rest of your repository
while keeping SwiftPM and Xcode as the native toolchain.

[Documentation](https://megamono.com/docs/platforms/apple) · [Requirements](https://megamono.com/docs/workflows/requirements)

## When to use it

Choose this plugin when your repository contains Swift or Xcode projects, or
when you want to add a SwiftUI app for iOS, iPadOS, macOS, watchOS, tvOS,
or visionOS to an existing Nx workspace. Local
Swift package and Xcode references become project dependencies in the Nx graph.

## Get started

From your existing Nx workspace root:

```sh
npm install --save-dev @megamono/nx-apple
```

Add the plugin to the existing `plugins` array in `nx.json`:

```json
{
  "plugins": ["@megamono/nx-apple"]
}
```

Discover projects, then inspect and run one. Replace `your-project` with a name
reported by `show projects`:

```sh
npm exec nx -- show projects
npm exec nx -- show project your-project
npm exec nx -- run your-project:build
npm exec nx -- run your-project:test
```

| Project                                 | Targets                                                             |
| --------------------------------------- | ------------------------------------------------------------------- |
| Swift package                           | `build`, `test`; `lint` when SwiftLint configuration is present     |
| Xcode project or workspace              | `build`, `test`, `archive`; select a scheme when several are shared |
| Project with a configured Fastlane lane | An explicit, non-cacheable deployment target                        |

## Create an Apple application

Preview one SwiftUI Xcode project for iOS and macOS, with unit tests and a
shared scheme:

```sh
npm exec nx -- generate @megamono/nx-apple:application \
  --name=my-workspace-apple \
  --xcodeProjectName=Indie \
  --directory=apps/apple \
  --platforms=ios,macos \
  --targetLayout=multiplatform \
  --displayName="My App" \
  --bundleIdentifier=com.example.app \
  --dry-run
```

Rerun without `--dry-run` to create it. Use Swift for package execution and macOS
with Xcode for Xcode applications. Review schemes, SDK destinations, signing,
and archive/export settings for your own application before release.

`--xcodeProjectName=Indie` creates `apps/apple/Indie.xcodeproj` and native
target/scheme `Indie`, while the Nx name remains `my-workspace-apple`.
The case-preserving native name is independent of the directory; omit it to
retain the Nx name for the native project. Separate layouts append platform
suffixes to native targets/schemes inside the same named Xcode project.

## What's cached

Nx stores what a build finishes, not the folder it was built in:

| Target            | What Nx stores                                                              |
| ----------------- | --------------------------------------------------------------------------- |
| `build` for Xcode | The products of the scheme, such as the `.app`, `.appex` or `.framework`    |
| Xcode tools       | The tool, and the bundles, frameworks and dynamic libraries beside it       |
| `build` for Swift | The package's executables and libraries, and the resource bundles they need |
| `archive`         | The `.xcarchive`                                                            |
| `test`, `lint`    | That it passed, and what it printed                                         |

Xcode and Swift build in a `.build` folder, in `.nx/apple/<project>` in each Git
worktree. After a build, the plugin copies its products out, and Nx stores and
restores the copies. For an app, that's to `Build/Products/<configuration>`, next to
`.build`. On a Mac, the copy takes no more space.

**Don't let Nx put anything into a folder that Xcode or Swift builds in.** They
can take an older app from the cache for the one they just built, and leave it
there.

- A target that you write with `@megamono/nx-apple:xcode` is safe. If its `outputs`
  are only part of its `derivedDataPath`, Xcode builds in `.build` below it. Write that
  folder's path out in `outputs`. With a pattern such as `*` before it, Xcode builds in
  the folder itself, and can keep an older app.
- A target that you write with `nx:run-commands` isn't safe. If it stores an app from its
  own DerivedData, Nx can still bring back an older app that Xcode then keeps. Use
  `@megamono/nx-apple:xcode` for it.
- If you replace the command of an inferred `build` target, build in the folder that
  `products.from` names. The target fails if the command builds in `products.to`.
  A command of your own isn't cached.
- Give each build target its own `derivedDataPath`. Two targets with the same one
  can store each other's apps.

**Some builds aren't cached.** They run every time, and leave their products in the
usual place. If a setting sends the products somewhere else,
[the build says where to look](#builds-that-put-their-products-somewhere-else). The
target's description says why it isn't cached, in `nx show project <project> --json`:

- `xcodebuildArgs` or `args` with a setting such as `-derivedDataPath`, `-xcconfig`,
  `SYMROOT` or `PRODUCT_NAME`. For a Swift package, `args` that the plugin doesn't
  know, or that build only a part, such as `--product`.
- An Xcode project that sets `SYMROOT`, `CONFIGURATION_BUILD_DIR` or a similar build
  setting.
- `outputs` of your own that leave out the products. That's often a `build` entry in
  `targetDefaults` in `nx.json`, such as `{projectRoot}/dist`. To cache an Xcode
  project all the same, set `outputs` for `build` in its `project.json` to
  `["{workspaceRoot}/<folder>/Build/Products"]`. The folder is `products.to` or
  `productsPath` in the target's options. If the entry also sets
  `cache: true` and `inputs`, Nx caches the build without its products, and the
  build warns you.
- A package library that Xcode keeps in its build folder. See the next section.

### Apps that share a package library

Xcode turns some package libraries into dynamic ones, and makes your app look for
them in `.build` first, even when the app has its own copy. An app from the cache
would then run with the library of a later build, so Nx mustn't store it. This
happens when:

- The package declares the library with `type: .dynamic`.
- An app and a framework that it links both use the same package library, or two of
  its frameworks do. The package doesn't have to say anything for that.

These are fine, and stay cached: an app and its app extension, because each gets its
own copy, and a local package with only a prebuilt framework.

You don't have to do anything if the plugin sees this in your project. The target
isn't cached, its description says why, and each build leaves the app in its usual
place. Archives are still cached.

The plugin can't see what's in a package from a URL, so a library from one that your
targets share turns caching off too. If the package only has a prebuilt framework, you
can cache the app: set `"cache": true` on the target in `project.json`. The build then
checks the app itself, and stops if it isn't safe to store.

Sometimes only the build shows the problem, for example when two packages use the same
third one, or when a package from a URL declares `type: .dynamic`. Then **the build
stops** with "Nx can't cache it", because a stored app could run with the wrong
library. Add what it prints to the project's `project.json`:

```json
{
  "targets": {
    "build": { "cache": false }
  }
}
```

It also stops if `targetDefaults` in `nx.json` sets both `cache: true` and `inputs`
for the target. The same setting fixes that.

To cache the app again, link the library only in the framework, and use it through
that. A library that its package declares with `type: .dynamic` turns caching off too,
and linking it in one place doesn't change that. If that package comes from a URL, the
plugin can't see it, so the build stops instead.

### Builds that put their products somewhere else

If a setting sends the products to another folder, the build passes and warns you
where to look for them:

- `SYMROOT` or `CONFIGURATION_BUILD_DIR`, also in an `.xcconfig` file. The plugin
  only copies what Xcode says it built.
- Arguments after `--` for a single run, such as `SYMROOT=out`, or `--product` for a
  Swift package. With `--scratch-path`, nothing is copied. `-- -c release` and
  `-- --configuration=release` are fine: Nx stores the release products.

If you do that every time, set `cache` to `false` for the target. Otherwise a build
from the cache can leave you without the products.

A build that passes doesn't leave an older product in the usual place without a word.
It deletes the ones it didn't make. If the plugin can't tell, as with `--product` or
`--arch` for a Swift package that isn't cached, it names the ones that could be older.

In a new worktree, or after a build comes back from the cache, the next build that
has to compile starts from what's in `.build`. So do tests.

Worktrees don't download the same Swift packages twice: SwiftPM keeps its
downloads in one place for your whole account. Each worktree has its own checkout
of them.

## Requirements and help

This is a workspace development dependency. It can be used with Nx without
adopting the core Megamono workspace modules or creating a hosted account.
Examples use npm; retain your workspace's established package manager.

See [requirements and compatibility](https://megamono.com/docs/workflows/requirements)
for supported Node/Nx versions and platform tools, and the
[package guide](https://megamono.com/docs/platforms/apple) for the full workflow.
The package exports `doctorChecks`, so `megamono doctor` checks Xcode, its SDKs and Swift for
these projects, and prints the command that fixes each problem.

For problems, [report an issue](https://github.com/megamono-dev/megamono/issues).

MIT licensed. See [LICENSE](./LICENSE).

## Advanced reference

<details>
<summary>Configuration, execution details, and maintainer qualification</summary>

Nx 18–24 project inference and dependency edges for Swift packages, Xcode projects, and Xcode workspaces.

```json
{
  "plugins": [
    {
      "plugin": "@megamono/nx-apple",
      "options": {
        "scope": "my-workspace",
        "scheme": "MyApp",
        "configuration": "Debug",
        "destination": "platform=macOS"
      }
    }
  ]
}
```

Discovery precedence is workspace, project, then Swift package within one directory. SwiftPM metadata supplies local package edges, Xcode project files supply `XCLocalSwiftPackageReference` edges, and workspace XML supplies project edges.

The workspace adoption survey also lists Xcode projects and top-level Xcode
workspaces, including portfolios without a `Package.swift`. Embedded
`project.xcworkspace` files are not separate projects. This is static discovery,
not qualification of schemes, signing, archive/export settings, or CI behavior;
retain existing native CI until each selected target is verified on macOS.

Swift package inspection uses isolated temporary SwiftPM cache, configuration, security, and scratch paths. Read-only Nx graph and health commands therefore do not write into a developer's global SwiftPM directories, and inference failures are emitted as bounded diagnostics rather than unbounded subprocess output.

Swift packages receive `build` and `test` targets. A `lint` target appears only when `.swiftlint.yml` or `.swiftlint.yaml` opts the project into SwiftLint. Xcode build, test, and archive targets use the sole shared scheme automatically; zero or multiple shared schemes require an explicit `scheme` option and produce an actionable diagnostic otherwise. Setting `fastlaneLane` adds a non-cacheable deploy target.

`derivedDataPath` is relative to the workspace root, so Nx can find the finished products in it and restore them to the same place. If the plugin finds more than one Xcode project, each one gets a folder of its own in it, with the project's name. A Swift package always does. Logs and test results are in its `.build` folder.

Repositories with several shared schemes can map each one to an independently named Nx target. `project` is optional and may select the discovered Xcode name, root, or manifest when the plugin covers multiple projects:

```json
{
  "plugin": "@megamono/nx-apple",
  "options": {
    "targets": {
      "build-direct": {
        "action": "build",
        "scheme": "MyApp Mac Direct"
      },
      "archive-app-store": {
        "action": "archive",
        "scheme": "MyApp Mac App Store",
        "configuration": "Release"
      },
      "test-ios": {
        "action": "test",
        "scheme": "MyApp",
        "destination": "platform=iOS Simulator,name=iPhone 17"
      }
    }
  }
}
```

#### Extra xcodebuild arguments

`xcodebuildArgs` passes any other flag to `xcodebuild`. Set it by action (`build`, `test` or `archive`) for the default targets, and as a list on a named target. This one sets how many test runners run at once:

```json
{
  "plugin": "@megamono/nx-apple",
  "options": {
    "scheme": "MyApp",
    "xcodebuildArgs": {
      "test": ["-parallel-testing-worker-count", "3"]
    },
    "targets": {
      "test-ios": {
        "action": "test",
        "scheme": "MyApp iOS",
        "destination": "platform=iOS Simulator,name=iPhone 17",
        "xcodebuildArgs": ["-parallel-testing-worker-count", "2"]
      }
    }
  }
}
```

- Write each argument as its own entry. Entries aren't split on spaces.
- They go just before the action, and changing them changes the target's cache key.
- Named targets don't inherit the arguments for the default targets.
- Swift packages don't use them, and a named `deploy` target can't, because it runs Fastlane.
- Use `scheme`, `configuration`, `destination` and `derivedDataPath` for those settings instead of repeating their flags here. Nx looks for the finished products in `derivedDataPath`.

`megamono:check` reports a value of the wrong shape as `apple-target`. On a named target, that target is left out. In the plugin's own options, the default `build`, `test`, `archive` and `deploy` targets are all left out until it's fixed.

### Application generator

The `application` generator creates SwiftUI app targets, XCTest targets, and shared schemes that the plugin immediately infers as one Nx project:

```sh
npm exec nx -- generate @megamono/nx-apple:application \
  --name=my-workspace-apple \
  --directory=apps/apple \
  --displayName="My Workspace" \
  --bundleIdentifier=com.my-workspace.apple \
  --scope=my-workspace
```

Existing callers that omit `platforms` retain the macOS 14 default. Explicit
platforms select these baselines:

| Platform   | SDK                           | Default minimum | Device family              |
| ---------- | ----------------------------- | --------------- | -------------------------- |
| `ios`      | iOS + iOS Simulator           | iOS 17          | iPhone and iPad by default |
| `ipados`   | iOS + iOS Simulator           | iPadOS 17       | iPad only                  |
| `macos`    | macOS                         | macOS 14        | Mac                        |
| `watchos`  | watchOS + watchOS Simulator   | watchOS 10      | Apple Watch                |
| `tvos`     | tvOS + tvOS Simulator         | tvOS 17         | Apple TV                   |
| `visionos` | visionOS + visionOS Simulator | visionOS 1      | Apple Vision               |

Use `--deviceFamily=iphone|ipad|universal` for iOS. iPadOS is a device-family
selection on the iOS SDK; it does not create a second operating-system SDK.
`ios,ipados` normalizes to one universal iOS target. For a single platform,
`--deploymentTarget=18.0` overrides its minimum. Multiple platforms use
`--iosDeploymentTarget`, `--macosDeploymentTarget`, `--watchosDeploymentTarget`,
`--tvosDeploymentTarget`, and `--visionosDeploymentTarget` independently.

```sh
npm exec nx -- generate @megamono/nx-apple:application \
  --name=reader --directory=apps/reader \
  --platforms=ios,macos,visionos --targetLayout=multiplatform
```

The default `multiplatform` layout shares a native target and sources across
selected compatible platforms, with SDK-conditional device families, test-host
paths, and macOS-only settings. `--targetLayout=separate` creates a target,
bundle identifier suffix, test target, and scheme per platform in the same
Xcode project, while sharing Swift source files. watchOS always gets its own
standalone target, including when other platforms share a multiplatform target.
The generated view applies its minimum window size only on macOS.

`megamono.apple.json` records platforms, scheme mapping, device families and
minimum versions for inference. Keep it aligned with the Xcode project when
customizing targets. The plugin watches this file; malformed configuration or
missing schemes produces diagnostics instead of silently selecting macOS.

Generated projects use the `@megamono/nx-apple:xcode` executor. Builds use a
generic simulator destination, tests select an available installed simulator by
UDID and device family, and archives use generic physical-device destinations
with Release configuration. macOS uses `platform=macOS`. No device model is
hard-coded. Tests fail with an actionable message when no compatible runtime
is installed. An explicit `--destination` overrides selection.

The first selected platform supplies `build`, `test`, and `archive`. A project
with several platforms also receives `build-ios`, `test-ios`, `archive-ios`,
`build-macos`, and equivalent targets for its selected platforms. Each platform
has isolated derived data and archive output. Existing single-SDK iOS, watchOS,
tvOS, and visionOS Xcode projects with one shared scheme also receive
platform-aware execution. Ambiguous imported workspaces and portfolios retain
their explicit scheme/destination configuration contract.

```sh
npm exec nx -- run reader:build
npm exec nx -- run reader:test
npm exec nx -- run reader:archive --codeSigningAllowed=false
```

`codeSigningAllowed=false` is useful for unsigned build qualification; it does
not produce an App Store-ready signed release. Install the desired simulator
runtimes through Xcode, and configure signing, icons, capabilities and release
admission for your product.

The generator refuses to overwrite a populated directory, emits deterministic
files, preserves existing configured plugin options, and tags the project with
`platform:apple`. Platform SDK selection does not change Megamono's architectural
platform tag.

### Extensions and watch companions

The maintained scaffold covers application targets and standalone watchOS apps.
Widgets, share extensions, Safari Web Extensions, and an embedded watch
companion require additional native targets, embedding, capabilities, signing,
and product-specific behavior. They are separate follow-up generator work;
selecting `watchos` does not silently turn it into an iOS companion. An existing
WXT `extension` app remains a separate browser surface and is not automatically
converted or packaged as a Safari Web Extension.

Apple documents the supported shared-target model in
[Configuring a multiplatform app](https://developer.apple.com/documentation/xcode/configuring-a-multiplatform-app-target)
and the standalone/companion distinction in
[Setting up a watchOS project](https://developer.apple.com/documentation/watchos-apps/setting-up-a-watchos-project).

### Platform qualification

With the platform SDKs installed, compile all six platform selections and the
shared/separate target layouts, including their unit-test bundles:

```sh
npm exec nx -- run nx-apple:e2e-platforms
```

This also checks the inferred platform/executor contracts and retains the
qualification report under `tmp/apple-platforms`. It does not claim simulator
test execution, physical-device testing, signing or App Store readiness. The
bootstrap repository additionally provides `create-megamono:e2e-apple-local-registry`
for the macOS creation path and `create-megamono:e2e-apple-ios-local-registry`
for a fresh pnpm iOS workspace with build/test and unsigned archive verification.
`create-megamono:e2e-apple-named-local-registry` verifies that `Indie.xcodeproj`
and its native scheme coexist with the workspace's original Nx project name.
The npm fixture requires the npm version recorded in the compatibility registry;
use a Node toolchain containing that npm version if your Node install bundles
an older npm. Nx prepends the active Node executable's directory to `PATH`, so
overriding only npm's path is insufficient. Run the two registry fixtures sequentially, since they
stamp the shared candidate build identities before local publication.

### Portfolio validation

The opt-in portfolio e2e discovers a real Xcode project through the compiled plugin, runs its inferred targets, verifies the archive, confirms the portfolio worktree did not change, and removes only its unique ignored `.nx` output directory after success.

```sh
NX_APPLE_PORTFOLIO_ROOT=/path/to/portfolio \
NX_APPLE_PORTFOLIO_MANIFEST=apps/apple/App.xcodeproj/project.pbxproj \
NX_APPLE_PORTFOLIO_SCHEME=App \
npm exec nx -- run nx-apple:e2e-portfolio
```

Optional variables select `NX_APPLE_PORTFOLIO_DESTINATION`, `NX_APPLE_PORTFOLIO_CONFIGURATION`, and a comma-separated `NX_APPLE_PORTFOLIO_TARGETS`. The defaults are `platform=macOS`, `Debug`, and `build,test,archive`.

</details>
