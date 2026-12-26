---
id: spec-megamono-0021
type: spec
status: accepted
visibility: internal
projects: [megamono]
topics: [generators, integrations, cargo, agents]
summary: Adds Laravel Rust applications to @megamono/nx-laravel as a layer over @megamono/nx-cargo, with a staged generator, Laravel targets, and an experimental compatibility lane.
date: 2026-12-04
supersedes: null
references:
  [
    spec-megamono-0000,
    spec-megamono-0003,
    spec-megamono-0006,
    spec-megamono-0020,
  ]
external_references: []
---

# 21 — Laravel Rust (`@megamono/nx-laravel`, over `@megamono/nx-cargo`)

## Premise

Laravel released the first beta of Laravel Rust on Dec 1, 2026. It's a full-stack web framework built on Axum and Tokio, and Laravel says it's near feature parity with Laravel PHP. Laravel expects to call it stable after six to eight weeks of feedback.

An app compiles to one binary. It brings its own:

- Inertia front end, using React, TypeScript, Tailwind and Vite Plus;
- migrations, queues and a scheduler;
- Reverb WebSockets.

One `laravel` CLI creates Laravel apps in PHP, Rust or Go (`laravel new <name> --rust`).

Megamono already covers most of this:

- **Discovery:** a Laravel Rust app is a Cargo package with a binary, so `@megamono/nx-cargo` finds it today. It tags it `platform:rust` and `type:app`, and gives it `build`, `test` and `lint` targets.
- **What's missing:**
  - recognizing that the package is a Laravel app;
  - the Laravel-specific targets (`laravel dev`, migrations, routes, front-end assets);
  - a generator that creates one safely;
  - fixing three collisions: the package name, the front end's `package.json`, and the app's own agent files.

This spec adds a Rust variant to `@megamono/nx-laravel`, layered on `@megamono/nx-cargo`. It doesn't create a new package. One Laravel plugin serving one `laravel` CLI keeps the generator, the setup executor and the docs in one place.

### Non-goals

- **No Laravel Rust code generation:** Megamono doesn't wrap `make:*` or edit routes, models or migrations. The app's own CLI and skills own that.
- **No deployment:** Laravel Cloud and self-hosted binaries stay outside Megamono, as for Render and Cloudflare today.
- **No Laravel Rust inside a shared Cargo workspace** (see "Standalone crates").
- **No support before the stable release** beyond an experimental lane.

## What the framework gives us

Checked against Laravel's docs on Dec 4, 2026. The fixture lane re-checks it on every CLI version bump.

| Fact                                                                                                                                         | Source                    | Consequence                                                                                   |
| -------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------- | --------------------------------------------------------------------------------------------- |
| Needs Rust 1.99 or later, Node.js LTS and Git                                                                                                | Installation              | The setup executor checks the versions first and stops with the command to fix them           |
| `laravel new <name> --rust` creates `.env`, installs front-end dependencies and compiles the app                                             | Installation              | Setup runs this in a staging folder, the same way PHP apps are set up today                   |
| The Cargo package's library is always named `app`                                                                                            | Installation              | Two apps can't be told apart by package name (see "Naming")                                   |
| `Cargo.toml`, `build.rs`, `src/`, `database/migrations`, `resources/`, `tests/`, `package.json` and `vite.config.ts` all sit at the app root | Structure                 | Cargo and npm manifests share one project root                                                |
| Build output: `target/`, `public/build/`, `bootstrap/ssr/` and `node_modules/`                                                               | Structure                 | These become target outputs and are kept out of inference                                     |
| `laravel dev` runs the server, a queue worker and Vite together, at `http://127.0.0.1:8000`                                                  | Installation, Development | A continuous `dev` target. The port comes from `megamono.json` once the override is confirmed |
| `npm run dev:server`, `dev:queue` and `dev:vite` run each process alone                                                                      | Development               | Optional split targets for Springbar                                                          |
| `laravel migrate`, `laravel route:list` and `laravel list`, with `cargo run -- <command>` when the CLI isn't installed                       | Installation, Development | Command targets prefer `cargo run --` so CI doesn't need the `laravel` CLI                    |
| Tests run with `cargo test`; `cargo nextest run` also works                                                                                  | Testing                   | `nx-cargo`'s `test` target is enough                                                          |
| `npm run build`, `npm run build:ssr` and `npm run check`                                                                                     | Installation              | `assets`, `assets-ssr` and `check` targets                                                    |
| A production build is `cargo run --release` or `cargo build --release`                                                                       | Installation, Development | A `build-release` target that depends on `assets`                                             |
| New apps ship built-in agent skills                                                                                                          | Announcement              | Spec 0020 has to account for agent files inside a project                                     |
| Pre-1.0 releases may break APIs and configuration                                                                                            | Installation              | Experimental lane, with the CLI version pinned in the plan                                    |

## Design

### Detection

The Laravel plugin adds a `createNodes` entry for `**/Cargo.toml`. A manifest counts as Laravel Rust when all of these hold:

- the package depends on the `laravel` crate (exact crate name to be confirmed by the fixture);
- the package has a `bin` target;
- `src/app.rs` exists next to it.

It skips everything under `target/`, `node_modules/`, `vendor/` and `.megamono-laravel-*`, using the same ownership filter as Composer projects.

For a match, it contributes only what `nx-cargo` doesn't:

- **technologies:** `metadata.technologies` gains `laravel`;
- **plugin metadata:** `metadata['megamono:laravel']` records `{ flavor: 'rust', cli, crateVersion }`;
- **targets:** the Laravel targets below.

It never changes tags. `nx-cargo` owns `platform:rust`, `type:app` and `visibility:*`.

`nx-cargo` stays required for Laravel Rust. Without it, the Laravel plugin reports `laravel-rust-needs-cargo` in survey and check, and creates no project.

### Targets

Added on top of `nx-cargo`'s `build`, `test` and `lint`:

| Target                                | Runs                                          | Notes                                                                                                                                                         |
| ------------------------------------- | --------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `dev`                                 | `laravel dev`                                 | `continuous: true`. Uses the port from `megamono.json` once the CLI's port option is confirmed; until then the port is 8000 and the check reports a conflict. |
| `dev-server`, `dev-queue`, `dev-vite` | `npm run dev:server`, `dev:queue`, `dev:vite` | `continuous: true`. Lets Springbar run each process separately.                                                                                               |
| `migrate`                             | `cargo run -- migrate`                        | Never cached. Needs a database.                                                                                                                               |
| `routes`                              | `cargo run -- route:list`                     | Lets agents read the routes without starting the server.                                                                                                      |
| `assets`                              | `npm run build`                               | Outputs `public/build`.                                                                                                                                       |
| `assets-ssr`                          | `npm run build:ssr`                           | Outputs `bootstrap/ssr`. Only present when the app's `package.json` defines `build:ssr`.                                                                      |
| `check`                               | `npm run check`                               | Front-end formatting, linting and types.                                                                                                                      |
| `build-release`                       | `cargo build --release`                       | Depends on `assets`. Uses `nx-cargo`'s target directory, so the release binary lands under `.nx/cargo/<project>`.                                             |

All commands go through the existing `@megamono/nx-laravel:command` executor, with a new `cargo` tool and no shell interpolation. Cargo builds stay uncached and `test` is cached by result, as in `nx-cargo` (spec 0036).

### The front end's `package.json`

The app root holds a `package.json` with its own scripts and lockfile, installed by `laravel new`.

- **Not a workspace package:** the generator does not add it to the repo's workspace globs, so Nx's script inference doesn't create a second `build` target over Cargo's. The app's front end keeps its own lockfile and `node_modules`.
- **Install target:** `npm-install` runs `npm install` in the app root, and `assets`, `check` and the `dev-*` targets depend on it.
- **Already a workspace package:** an adopted repo may have listed the app in its workspace globs. The check then reports `laravel-rust-js-workspace` with two ways out: exclude the app root, or rename the script targets.

### Naming

Every Laravel Rust package is named `app`. Two things follow:

- **Names come from the generator:** it writes `project.json` with `<scope>-<name>`, as PHP apps do today. That name overrides the inferred one.
- **Adopted apps without `project.json`:** survey proposes one. Until it exists, the check reports `laravel-rust-unnamed`, because `nx-cargo` would call the project `app`, or `app-<root>` when there are two.

### Standalone crates

Cargo rejects two workspace members with the same package name, and every Laravel Rust app is named `app`. So:

- **No shared Cargo workspace:** the generator never adds a Laravel Rust app to a root `[workspace]`. Each app keeps its own `Cargo.lock` and `target/`, which is also what `laravel dev`'s file watcher expects.
- **Detected membership:** if a root Cargo workspace already lists one as a member, the check reports `laravel-rust-cargo-workspace` as an error, naming the member to remove.
- **Sharing Rust code is still allowed:** a Laravel Rust app can depend on the repo's own Rust libraries through path dependencies. `nx-cargo` turns those into graph edges, and the usual `platform:rust` rules apply.

### Generator

`megamono add app laravel --flavor=rust`, or `nx g @megamono/nx-laravel:application --flavor=rust`.

1. **Plan:** the generator writes `project.json` and the scaffold plan (`megamono-laravel.json`, schema version 2), adding `flavor: "rust"` and `cliVersion`. It runs nothing. Schema version 1 plans keep working.
2. **Setup:** the `setup` target:
   - checks Rust 1.99 or later, Node LTS and the `laravel` CLI version;
   - runs `laravel new <name> --rust` in a staging folder outside the workspace;
   - copies the result in only if the destination still holds just the plan files.

   This is the same no-overwrite contract as today.

3. **After setup:**
   - writes the app's port into `megamono.json`;
   - adds `migrate` to the services Springbar starts when a database is configured;
   - re-renders the agent map (spec 0020).

Options:

| Option     | Values                        | Default                                                                                                |
| ---------- | ----------------------------- | ------------------------------------------------------------------------------------------------------ |
| `flavor`   | `php`, `rust`, `go`           | `php`                                                                                                  |
| `database` | `postgres`, `sqlite`, `mysql` | `postgres` (Laravel's default)                                                                         |
| `ssr`      | `true`, `false`               | `false`                                                                                                |
| `reverb`   | `true`, `false`               | `false`. Enables the Cargo feature and adds a continuous `reverb` target (`cargo run -- reverb:start`) |

Changing the database edits `Cargo.toml` features (`database-postgres`, `database-sqlite` or `database-mysql`) and `.env.example`, as Laravel's docs describe. It never edits `.env`.

### Agent files inside the app

A new Laravel Rust app ships its own agent guidance. Laravel Go does this with `AGENTS.md`, `CLAUDE.md` and `.agents/skills/` at the app root; Rust is expected to match, and the fixture confirms it.

- **Project note:** the spec 0020 note is a managed section appended to the app's existing `AGENTS.md`. Laravel's text stays above the delimiters and belongs to the app.
- **`CLAUDE.md`:** no pointer is written when one already exists, which Laravel's `@AGENTS.md` will.
- **Skill checks:** the app's `.agents/skills/` are project-scoped (amendment to spec 0020 below).

### Compatibility lane

Laravel Rust is a beta, so it gets its own CI lane, separate from the release gate.

- **Fixture:** `fixtures/laravel-rust/`, a Megamono workspace that runs `setup` against a pinned `laravel` CLI and asserts:
  - the inferred project has the Laravel targets plus `nx-cargo`'s;
  - the project name comes from `project.json`;
  - `test`, `routes`, `assets` and `build-release` succeed;
  - the agent note lands below Laravel's `AGENTS.md` text;
  - `megamono:check --ci` passes.
- **Runner:** Linux, with Rust 1.99, Node LTS and Postgres as a service. The 3-minute cold build is cached through Cargo's registry and `target/` cache.
- **Status:** non-blocking until Laravel Rust reaches 1.0 and the lane has passed on three consecutive CLI versions. Then it joins the release gate.
- **Docs:** `/docs/platforms/laravel` gains a Rust section with an "Experimental" badge naming the pinned CLI version.

## Amendment to spec 0020

Skill checks treat `.agents/skills/` inside a project root as belonging to that project:

- **Identical copies across projects** (two Laravel apps shipping the same skill) are not a finding.
- **A project skill named like a root skill** is a warning.

The discovery table gains a row for nested skill folders: Grok Build reads them at any depth, and OpenCode reads them from the working directory up to the root.

## Open decisions

| ID  | Question                                                              | Default                                                                             |
| --- | --------------------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| R1  | Ship Rust support while Laravel Rust is in beta, or wait for 1.0?     | Ship as experimental, behind `--flavor=rust`, with the lane non-blocking            |
| R2  | Can `laravel dev` take a port, so `megamono.json` controls it?        | Fixture confirms. If not, run `dev-*` separately with `APP_URL` and Vite's port set |
| R3  | Should the app's front end join the repo's package manager workspace? | No. It keeps its own lockfile (see "The front end's `package.json`")                |

## Acceptance criteria

- **Discovery:** a Laravel Rust app created by `setup` shows up as one Nx project with `nx-cargo`'s targets plus every target in "Targets", a name from `project.json`, and `technologies` including `rust` and `laravel`.
- **Errors:**
  - removing `@megamono/nx-cargo` from `nx.json` produces `laravel-rust-needs-cargo`, not a half-configured project;
  - adding the app to a root Cargo workspace produces `laravel-rust-cargo-workspace`.
- **No overwrites:** setup refuses to run when the destination holds anything besides the plan files, and leaves no staging folder behind on failure.
- **Tasks:** `test`, `routes`, `assets` and `build-release` succeed in the fixture; `dev` starts and answers `/up`.
- **Agent files:** the project note is appended below Laravel's `AGENTS.md` text, with no `CLAUDE.md` written. Two Laravel apps in one fixture produce no duplicate-skill finding.
- **PHP apps unchanged:** existing PHP Laravel fixtures produce the same graph and targets as before.

## External references

- <https://laravel.com/blog/introducing-laravel-for-rust>
- <https://laravel.com/blog/laravel-rust-and-laravel-cloud-for-every-framework>
- <https://laravel.com/rust/docs/installation>
- <https://laravel.com/rust/docs/structure>
- <https://laravel.com/rust/docs/development>
- <https://laravel.com/rust/docs/testing>
