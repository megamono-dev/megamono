# `@megamono/nx-cargo`

Make Rust packages and Cargo workspaces part of your Nx project graph. Build,
test, and lint Rust projects through Nx while retaining Cargo manifests,
features, and native commands.

[Documentation](https://megamono.com/docs/platforms/cargo) · [Requirements](https://megamono.com/docs/workflows/requirements)

## When to use it

Choose this plugin when Rust libraries, CLIs, or Tauri apps live beside other
projects in an Nx workspace. It discovers existing Cargo packages and local path
dependencies; it does not scaffold a new Rust package or replace Cargo.

## Get started

Install the plugin at your workspace root. Have Cargo and the Rust
toolchain available; the `lint` target uses Clippy.

```sh
npm install --save-dev @megamono/nx-cargo
```

Add the plugin to your existing `nx.json` registrations:

```json
{
  "plugins": ["@megamono/nx-cargo"]
}
```

Each Cargo workspace member becomes an Nx project. A virtual Cargo workspace
root does not become an extra project. Find a package and inspect its targets:

```sh
npm exec nx -- show projects
npm exec nx -- show project your-project
npm exec nx -- run your-project:build
npm exec nx -- run your-project:test
npm exec nx -- run your-project:lint
```

Replace `your-project` with a reported project name.

| Target  | Runs                                               |
| ------- | -------------------------------------------------- |
| `build` | Cargo build for the selected package               |
| `test`  | Cargo tests for the selected package               |
| `lint`  | Cargo Clippy for the selected package              |
| `tauri` | Build integration for a detected Tauri application |

## Configure Cargo and Tauri

Plugin options select features, target triples, profiles, lockfile enforcement,
and target names. Tauri uses the application's declared local Node CLI when
available, with a Cargo subcommand fallback for Cargo-only setups. If the app
already has an npm script named `tauri`, choose another `tauriTargetName`, such
as `tauri-build`.

Signing, notarization, and release packaging stay with your application.

## What's cached

| Target           | Cached | Why                                                                        |
| ---------------- | ------ | -------------------------------------------------------------------------- |
| `test`, `lint`   | Yes\*  | Nx stores that they passed and what they printed, and no build files.      |
| `build`, `tauri` | No     | Cargo's own incremental build is faster than bringing a whole folder back. |

When nothing that a test depends on has changed, Nx repeats its last pass. A
failure is never repeated: it runs again. With Nx 23 or later, a pass counts in
every Git worktree of the repository, even a new one that has never built the
crate. That needs the default cache folder, so no `cacheDirectory` in `nx.json`.

\* With Nx 22.7, and with the previews of 23.0, `test` and `lint` run every time.
The Nx daemon of those versions keeps environment variables that you no longer
set, such as `RUSTFLAGS`, so Nx could repeat a pass from before a change. If you
set `cache: true` and your own `inputs` for them, in `targetDefaults` or a
project's settings, Nx caches them there all the same, with that risk.

These changes run `test` and `lint` again:

- any file in the folder of the crate, or of a local crate it uses, including
  through `[patch]`. Projects inside those folders count too;
- a source file or readme that `Cargo.toml` names in another folder, with the
  rest of a source file's folder;
- `Cargo.lock` and the workspace's `Cargo.toml`;
- Cargo's config: `.cargo/config.toml` at the root of the repository, above it and
  in your home folder, with the files it includes or names;
- the Rust version, and variables that start with `CARGO`, `RUST` or `CLIPPY`,
  such as `RUSTFLAGS`. Those for tokens, folders and output don't count;
- the plugin's options, such as `features` and `profile`;
- for `lint`, `clippy.toml` in the folder of one of those crates or above it.

A crate at the root of the repository runs again after any change in it.

If you share a remote cache, people and CI share a pass only when their Rust
version, those variables and the Cargo config in their home folders are the same.
Any change to that config counts, even a new token in it. To keep tokens out, put
them in Cargo's `credentials.toml`, which isn't part of this.

The plugin doesn't cache a target when it can't be sure of the result. The
target's description says why. To read it, run
`npm exec nx -- show project your-project`, which opens a page in your browser.
These are the reasons:

- Nx is 22.7 or a preview of 23.0, or the plugin can't tell its version;
- Git or `.nxignore` ignores `Cargo.lock`, a crate that's used, or a source file
  that `Cargo.toml` names, such as `src/lib.rs`;
- a crate that's used is outside the repository, or a source file is a link;
- `Cargo.lock` doesn't match `Cargo.toml` yet;
- `targetDefaults`, `project.json` or `package.json` changes the target's `inputs`,
  `options` or command. To cache such a target, set its `cache` and `inputs`
  yourself;
- the path to this plugin has a space or a special character. That can only
  happen when it isn't in `node_modules` at the root of the repository.

### When to turn it off

Nx can't tell that a test reads something else. Turn caching off for tests that
use a database, the network, the clock, your own environment variables or files
that Git or `.nxignore` ignores. Those can be a web build that a Tauri app embeds,
or a generated module: with `mod generated;` and an ignored `generated.rs`, a
change in that file doesn't run the tests again.

```json
{
  "plugin": "@megamono/nx-cargo",
  "options": { "cacheTest": false }
}
```

`"cacheLint": false` does the same for Clippy. To turn it off for one crate, put
this in the `project.json` beside its `Cargo.toml`:

```json
{ "targets": { "test": { "cache": false } } }
```

`targetDefaults` in `nx.json` wins over the plugin. If it sets both `cache: true`
and `inputs` for `test` or `lint`, Nx uses only those inputs and can repeat a pass
that's out of date. The target's description then says so. Remove those `inputs`.

Before Nx 19.5, `targetDefaults` only reaches a crate that has its own
`project.json` or `package.json`. The description then says "Maybe cached". To turn
caching off for every crate on those versions, use the plugin's options above.

If code reads committed files outside its crate, for example with
`include_str!("../../proto/a.txt")`, `#[path]`, a symbolic link or a build script,
you can keep caching. Add those files to the crate's `default` inputs in
`project.json`. This replaces `default` from `nx.json`, so keep what yours has:

```json
{
  "namedInputs": {
    "default": [
      "{projectRoot}/**/*",
      "sharedGlobals",
      "{workspaceRoot}/proto/**/*"
    ]
  }
}
```

To run once without the cache, add `--skip-nx-cache`. Do that when you pass your
own `--args`, too. If that run fails, the older pass is still stored, and a normal
run can repeat it. Turn caching off for that project until it passes.

## Share compiled crates between worktrees

Each worktree builds in its own `.nx/cargo/<project>` folder, so a new one
compiles every dependency again. [sccache](https://github.com/mozilla/sccache)
can share them. Install it, then add this to `megamono.json`:

```json
{ "worktrees": { "rust": "sccache" } }
```

- It shares the crates you download. Your own crates still compile in each
  worktree, because their paths differ.
- If sccache isn't installed, everything builds as usual, with one warning for
  each run. Older versions of Nx print it for each task.
- If you've set a compiler wrapper yourself, with `RUSTC_WRAPPER` or in Cargo's
  config, it stays as it is.

## Requirements and help

This is a workspace development dependency. It can be used with Nx without
adopting the core Megamono workspace modules or creating a hosted account.
Examples use npm; retain your workspace's established package manager.

See [requirements and compatibility](https://megamono.com/docs/workflows/requirements)
for supported Node/Nx versions and platform tools, and the
[package guide](https://megamono.com/docs/platforms/cargo) for the full workflow.
The package exports `doctorChecks`, so `megamono doctor` checks `cargo` and `rustc` for
these projects, and prints the command that fixes each problem.

For problems, [report an issue](https://github.com/megamono-dev/megamono/issues).

MIT licensed. See [LICENSE](./LICENSE).

## Advanced reference

<details>
<summary>Configuration, execution details, and maintainer qualification</summary>

Nx 18–24 project inference and dependency edges for Cargo workspaces and standalone Rust packages.

```json
{
  "plugins": [
    {
      "plugin": "@megamono/nx-cargo",
      "options": {
        "buildTargetName": "build",
        "testTargetName": "test",
        "lintTargetName": "lint",
        "tauriTargetName": "tauri",
        "scope": "my-workspace"
      }
    }
  ]
}
```

The plugin runs `cargo metadata --format-version 1 --no-deps` once per Cargo workspace, creates one Nx project per workspace member, and emits static edges for local path dependencies. A virtual workspace root does not become a project. Tauri packages are recognized from their configuration and rooted above `src-tauri`.

Inferred Cargo commands always include `--package`. Optional plugin settings add `target`, `features`, `allFeatures`, `noDefaultFeatures`, `profile`, and an isolated `targetDir` to those commands. Target names can be changed with the four `*TargetName` options above.

Missing Cargo installations and invalid manifests are reported through `getCargoDiagnostics()` while valid independent workspaces continue to load.

For a Tauri project that declares `@tauri-apps/cli`, the inferred `tauri` target resolves its local Node entrypoint from the owning app and forwards the package plus isolated target directory to Cargo. It never downloads a CLI or uses a global npm shim. A Cargo-only Tauri project falls back to the `cargo tauri` subcommand.

### Execution and release boundaries

Targets use `@megamono/nx-cargo:run` with a tool and argument array, not shell
quoting. Paths with spaces and shell metacharacters remain single arguments on
Windows, Linux and macOS. `locked: true` and `allTargets: true` add `--locked` and
`--all-targets` to Cargo build/test/Clippy; `denyWarnings: true` adds `-- -D warnings`
to Clippy only. Defaults do not imply strict release lint. Tauri release flags,
signing, and notarization remain repository-owned tasks.

`build` and `tauri` stay `cache: false`. Their `outputs` name the finished
binaries, `cdylib` and `staticlib` files for the selected profile and target
triple, and Tauri's `bundle` folder. If you turn caching on for one, Nx stores
those files and not the target folder. First check its build scripts, SDK, linker
and environment, which aren't inputs. Do not cache signed or notarized release
artifacts without a separate signing and provenance policy. Your own explicit Nx
targets and cache settings stay as they are.

`npm exec nx -- run nx-cargo:e2e-native-execution` packs the plugin and installs
it into a disposable consumer, runs actual inferred Cargo build/test/Clippy from
a path with spaces, verifies lint failure, and probes local Tauri argv with a
synthetic CLI. It also checks that `test` and `lint` come back from the cache, and
that a changed `Cargo.lock` or `RUSTFLAGS` runs them again, and that deleting a
source file affects only its own project. CI runs this on macOS, Linux and Windows. The fixture does not
qualify Tauri packaging, SDKs, signing or device execution; a workflow definition
alone is not evidence of a passing run on a given OS.

When a package also exposes an npm script named `tauri`, configure `tauriTargetName` to a distinct name such as `tauri-build`; otherwise Nx's npm-script inference and this plugin would contribute the same target name. `create-megamono` uses `tauri-build` for generated Desktop apps.

</details>
