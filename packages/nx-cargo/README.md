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
| `test`, `lint`   | Yes    | Nx stores that they passed and what they printed, and no build files.      |
| `build`, `tauri` | No     | Cargo's own incremental build is faster than bringing a whole folder back. |

When nothing that a test depends on has changed, Nx repeats its last pass. That
works in every Git worktree of the repository, even a new one that has never
built the crate. A failure is never repeated: it runs again.

These changes run `test` and `lint` again:

- the files of the crate, or of a local crate it uses, including through `[patch]`;
- `Cargo.lock` and the workspace's `Cargo.toml`;
- `.cargo/config.toml` and `rust-toolchain.toml` at the root of the repository;
- the Rust version (`rustc -vV`), and variables such as `RUSTFLAGS`;
- the plugin's options, such as `features` and `profile`;
- for `lint`, `clippy.toml`.

If Nx can't see all of that, for example because Git ignores `Cargo.lock`, the
target isn't cached. Its description in `nx show project` says why.

### When to turn it off

Nx can't tell that a test reads something else. Turn caching off for tests that
use a database, the network, the clock, your own environment variables, files Git
ignores or settings in your home folder:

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

If a crate reads committed files outside its own folder, for example with
`include_str!("../../proto/a.txt")` or in a build script, you can keep caching.
Add those files to the crate's `default` inputs in `project.json`:

```json
{
  "namedInputs": {
    "default": ["{projectRoot}/**/*", "{workspaceRoot}/proto/**/*"]
  }
}
```

To run once without the cache, add `--skip-nx-cache`.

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
- If you've set `RUSTC_WRAPPER` yourself, it stays as it is.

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
that a changed `Cargo.lock` runs them again. CI runs this on macOS, Linux and Windows. The fixture does not
qualify Tauri packaging, SDKs, signing or device execution; a workflow definition
alone is not evidence of a passing run on a given OS.

When a package also exposes an npm script named `tauri`, configure `tauriTargetName` to a distinct name such as `tauri-build`; otherwise Nx's npm-script inference and this plugin would contribute the same target name. `create-megamono` uses `tauri-build` for generated Desktop apps.

</details>
