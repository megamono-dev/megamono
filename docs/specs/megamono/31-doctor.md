---
id: spec-megamono-0031
type: spec
status: accepted
visibility: internal
projects: [megamono]
topics: [bootstrap, health, integrations]
summary: Adds megamono doctor, a read-only check of every toolchain, service and env name the workspace's projects need, with the exact fix for each, driven by the project graph.
date: 2026-12-04
supersedes: null
references:
  [
    spec-megamono-0014,
    spec-megamono-0028,
    spec-megamono-0030,
    spec-megamono-0021,
    spec-megamono-0022,
    spec-megamono-0025,
  ]
external_references: []
---

# 31 — `megamono doctor`

## Premise

A new contributor clones a Megamono repo and needs to know what to install. In a mixed repo that could mean Node and a package manager, Xcode, Rust, PHP and Composer, Go, uv, Docker for Postgres, and the `laravel` CLI. Today the answer is spread across:

- `megamono verify dependencies`, which checks the active Node and package manager;
- the init preflight;
- each platform plugin's errors when a target first fails;
- the README, if someone wrote it.

`megamono doctor` gives one answer. It reads the project graph to learn which toolchains this repo actually needs, checks each one locally, and prints the exact fix. It never installs anything.

### Non-goals

- **No installing or switching versions.** Doctor names the command, such as `nvm use`, `rustup toolchain install 1.99` or `brew install uv`, and leaves it to you.
- **Nothing beyond what the repo needs.** A repo with no Apple projects never mentions Xcode.
- **No network,** except the opt-in runtime-data refresh in spec 0030.

## What it checks

Each check runs only when the graph shows a project that needs it:

| Needed when                   | Checks                                                                        | Version source                                                              |
| ----------------------------- | ----------------------------------------------------------------------------- | --------------------------------------------------------------------------- |
| Always                        | Node; the package manager from `packageManager` or the lockfile               | Spec 0030's policy, and the repo's pins                                     |
| `platform:apple`              | `xcodebuild`, `swift`, and the selected Xcode from `xcode-select -p`          | The projects' deployment targets; macOS only, skipped with a note elsewhere |
| `platform:rust`               | `cargo` and `rustc`                                                           | `rust-version` in `Cargo.toml`, and `rust-toolchain.toml` if present        |
| `platform:php`                | `php` and `composer`; Herd when a project uses the Herd runtime               | `require.php` in `composer.json`                                            |
| `platform:go`                 | `go`                                                                          | The `go` directive in `go.mod`                                              |
| `platform:python`             | `uv`, and a Python that satisfies `requires-python`                           | `pyproject.toml`                                                            |
| Laravel Rust or Go apps       | The `laravel` CLI                                                             | The CLI version pinned in the app's plan                                    |
| `services` in `megamono.json` | Docker (or the configured runner) is running; Springbar, when it's the runner | `megamono.json`                                                             |
| Env contracts (spec 0028)     | Required names present in local env files, by name only                       | The contracts                                                               |
| Ports                         | Each app's port in `megamono.json` is free                                    | `megamono.json`                                                             |

Each result is one of:

- **ok;**
- **missing**, with the install command;
- **wrong version**, with the version found, the version needed and the command to switch;
- **warning**, for example a vulnerable Node under spec 0030.

## Output

```
megamono doctor

  ok       Node 26.14.0 (pinned 26.14.0)
  ok       pnpm 11.4.2
  missing  uv        needed by: ml-embeddings, ml-eval
           → brew install uv   (or: curl -LsSf https://astral.sh/uv/install.sh | sh)
  version  rustc 1.95.0 < 1.99 needed by: acme-sync (Laravel Rust)
           → rustup update
  ok       Xcode 26.1
  missing  env  apps/api: DATABASE_URL
           → add it to apps/api/.env.local (see env.contract.json)

2 to fix. Run megamono doctor again when done.
```

- **`--json`:** emits the same results for Springbar, editors and agents.
- **`--project=<name>`:** limits the checks to what one project and its dependencies need.
- **Exit codes:** `0` when nothing needs fixing, `1` when something does. Warnings alone exit `0`.

## How it fits

- **Shared checks:** doctor uses the same checks as the init preflight and `verify dependencies`, through one shared module, so the three can't disagree. `verify dependencies` stays as the CI-oriented subset.
- **Plugin-provided checks:** each platform plugin contributes its checks through a small `doctorChecks` export. That way a new plugin, such as Go or Python, brings its own checks without Megamono's core knowing its toolchain.
- **Agents and docs:** the spec 0020 rules section points to `megamono doctor` as the first command when a task fails for environment reasons. The README template mentions it under "Get set up". The welcome page doesn't: whoever sees it first has just created the workspace, so there's nothing left to install.

## Open decisions

| ID  | Question                                                            | Default                                                              |
| --- | ------------------------------------------------------------------- | -------------------------------------------------------------------- |
| D1  | Should doctor offer `--fix` to run the install commands?            | No. Installing toolchains is the user's call, and varies by machine. |
| D2  | Can a runner such as Springbar run doctor before starting services? | Yes, through `--json`. Whether it does is up to the runner.          |

## Acceptance criteria

- **Only what's needed:** on a fixture with web, Apple, Rust, PHP, Go and Python projects, doctor checks exactly the toolchains those projects need. Removing the Apple project removes the Xcode check.
- **Fix commands:** a missing `uv`, an old `rustc` and a missing env name each produce the right message and fix command, and exit `1`.
- **Read-only:** doctor writes nothing and makes no network call. The test runs with networking disabled and a read-only workspace.
- **Consistency:** `--json` matches the text output. The init preflight and `verify dependencies` report the same Node and package-manager results as doctor for the same state.
