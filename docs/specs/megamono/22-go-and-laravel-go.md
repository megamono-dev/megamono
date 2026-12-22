---
id: spec-megamono-0022
type: spec
status: accepted
visibility: internal
projects: [megamono]
topics: [generators, integrations, graph, agents]
summary: Adds @megamono/nx-go for Go modules and workspaces, and Laravel Go applications to @megamono/nx-laravel as a layer over it, with a new platform:go tag and an experimental compatibility lane.
date: 2026-12-04
supersedes: null
references:
  [
    spec-megamono-0000,
    spec-megamono-0003,
    spec-megamono-0006,
    spec-megamono-0020,
    spec-megamono-0021,
  ]
external_references: []
---

# 22 — Go and Laravel Go (`@megamono/nx-go`, `@megamono/nx-laravel`)

## Premise

Laravel Go is a full-stack web framework for Go, built on `net/http`. It covers:

- routing, validation and middleware;
- models as generic structs, and migrations;
- queues and durable workflows;
- Inertia with React, Vue or Svelte;
- Reverb broadcasting.

The same `laravel` CLI that makes PHP and Rust apps creates it with `laravel new <name> --go`. Its docs say it's in beta (0.x), and pre-1.0 releases may break APIs and configuration.

Unlike Laravel Rust (spec 0021), there's nothing in Megamono to layer onto:

- **No Go support:** Megamono has no Go inference at all. `spec-megamono-0003` lists Go as "documented, demand-driven": `go.mod` `replace` directives and `go.work` carry the graph, but Go's own tooling is fast enough that the pain is smaller.
- **Laravel Go is the demand:** it gives Go a concrete reason to exist in a Megamono repo, next to the web app, API and Rust daemon.

So this spec has two parts:

1. **`@megamono/nx-go`:** a small, general Go plugin. It finds modules, wires local dependencies into the graph and gives each module `build`, `test` and `lint` targets. It's useful on its own, for Go APIs, CLIs and workers.
2. **A Go variant of `@megamono/nx-laravel`:** layered on `nx-go` exactly as the Rust variant is layered on `nx-cargo`.

### Non-goals

- **No Go code generation** beyond the Laravel app generator. `go mod init` is one command; Megamono adds nothing to it.
- **No build caching for Go.** Go's own build cache is better at this; Go targets stay uncached.
- **No container or deployment targets.** The roadmap's "container build and registry push" stays a separate, later spec.
- **No Laravel Go inside a shared `go.work`** (see "Laravel Go").

## Part 1: `@megamono/nx-go`

### Detection

`createNodes` on `**/go.mod`. It skips `vendor/`, `node_modules/`, `testdata/`, `.git/` and anything under a project's build output, using the same ownership filter as Composer and Cargo.

- **Root:** each `go.mod` is one project, rooted at its folder.
- **Name:**
  - `project.json` wins when present;
  - otherwise the last segment of the module path;
  - otherwise `go-<root>` when that segment collides with another project's name.
- **Application or library:** a module is an application when its root package is `package main`, or when it has `cmd/*/main.go`. Otherwise it's a library.
- **Tags:**
  - applications get `platform:go`, `type:app`, `scope:<scope>` and `visibility:internal`;
  - libraries get `platform:go`, `type:util` and `scope:<scope>`;
  - the scope comes from the plugin option, defaulting to `shared`, matching `nx-cargo`.
- **Technologies:** `["go"]`.

### Dependencies

`createDependencies` adds static edges from:

- `replace` directives in `go.mod` that point at a local path inside the workspace;
- `use` entries in a root `go.work`, between modules that `require` each other.

It never resolves remote modules or runs `go list` against the network. Edges are computed from the files alone, so the graph builds offline.

### Targets

All run through a new `@megamono/nx-go:run` executor, with no shell interpolation, uncached, from the module root.

| Target       | Runs                                                                                                                 |
| ------------ | -------------------------------------------------------------------------------------------------------------------- |
| `build`      | `go build ./...`                                                                                                     |
| `test`       | `go test ./...`                                                                                                      |
| `lint`       | `go vet ./...`                                                                                                       |
| `tidy-check` | `go mod tidy -diff`. Reports drift without changing files.                                                           |
| `binary`     | `go build -o {workspaceRoot}/.nx/go/<project>/<name> <main package>`. Applications only; outputs `.nx/go/<project>`. |

Target names can be changed through plugin options, as in `nx-cargo`.

### Tag taxonomy

`spec-megamono-0006` gains `platform:go`.

- **Rule:** a `platform:go` project imports only `platform:go` projects or platform-neutral non-JavaScript assets. Go can't import JavaScript or Rust libraries, so the structural check reports such an edge as an error.
- **Inference:** a Go module that serves a web front end isn't `platform:web`; its front end is a separate project, or lives inside the app (Laravel Go).

## Part 2: Laravel Go in `@megamono/nx-laravel`

### What the framework gives us

Checked against Laravel's docs on Dec 4, 2026.

| Fact                                                                                              | Consequence                                                              |
| ------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------ |
| Needs Go 1.27 or later, Node.js LTS and Git                                                       | Setup checks versions before running                                     |
| `laravel new <name> --go` scaffolds Inertia, React, TypeScript, Tailwind and Vite Plus            | Setup runs it in a staging folder, as for PHP and Rust                   |
| The Go module name is always `app`                                                                | Two apps collide in a shared `go.work` and in name inference             |
| `bootstrap/app.go` sets up drivers, health (`/up`) and routing; routes live in a `routes` package | Detection evidence                                                       |
| `laravel dev` runs the app, a queue worker and Vite Plus, at `http://127.0.0.1:8000`              | Continuous `dev` target; the port follows `megamono.json` once confirmed |
| `laravel migrate`, `laravel route:list` and `laravel list`                                        | `migrate` and `routes` targets                                           |
| Production: `npm run build`, then `go build -o app .`                                             | `assets`, then `binary`                                                  |
| Tests use `go test`, with a fresh database per test, through real routes                          | `nx-go`'s `test` target is enough                                        |
| New apps ship `AGENTS.md`, `CLAUDE.md` (`@AGENTS.md`) and `.agents/skills/` with seven skills     | Same handling as Laravel Rust (spec 0021)                                |
| The `go.laravel.com` module bundles Markdown docs matched to the `go.mod` version                 | Agents can read the right docs offline; the project note points at them  |

### Detection

A `go.mod` counts as Laravel Go when all of these hold:

- its module is `app`;
- it requires a `go.laravel.com/...` module;
- `bootstrap/app.go` exists.

The Laravel plugin then adds `laravel` to `technologies`, records `metadata['megamono:laravel']` as `{ flavor: 'go', cli, frameworkVersion }`, and adds its targets. It never changes `nx-go`'s tags. Without `nx-go`, it reports `laravel-go-needs-go` and creates no project.

### Targets

Added on top of `nx-go`'s:

| Target       | Runs                                 | Notes                                                                                       |
| ------------ | ------------------------------------ | ------------------------------------------------------------------------------------------- |
| `dev`        | `laravel dev`                        | `continuous: true`                                                                          |
| `migrate`    | `go run . migrate`                   | Confirmed by the fixture; falls back to `laravel migrate`                                   |
| `routes`     | `go run . route:list`                | As above                                                                                    |
| `assets`     | `npm run build`                      | Outputs `public/build`                                                                      |
| `assets-ssr` | `npm run build:ssr`                  | Only when the script exists                                                                 |
| `check`      | `npm run check`                      |                                                                                             |
| `binary`     | `go build -o .nx/go/<project>/app .` | Overrides `nx-go`'s `binary` so it matches Laravel's documented build. Depends on `assets`. |

The front end's `package.json` gets the same treatment as for Laravel Rust: it isn't a workspace package and has its own `npm-install` target (spec 0021).

### Naming and `go.work`

- **Names come from the generator:** it writes `project.json` with `<scope>-<name>`. An adopted app without one gets `laravel-go-unnamed` from the check.
- **Never in a shared `go.work`:** two modules with the path `app` can't share a Go workspace. The generator never adds a Laravel Go app to `go.work`, and the check reports `laravel-go-go-work` as an error when one is listed.
- **Sharing Go code:** a Laravel Go app can still depend on the repo's own Go libraries through a `replace` directive to a local path. `nx-go` turns that into a graph edge.

### Generator

`megamono add app laravel --flavor=go`, or `nx g @megamono/nx-laravel:application --flavor=go`. It uses the same staged plan and setup as spec 0021, with `flavor: "go"`. The database option edits `bootstrap/app.go`'s driver import and `.env.example`, following Laravel's docs, then runs `go mod tidy`.

### Agent files

Same as spec 0021:

- the Megamono project note is appended below Laravel's `AGENTS.md`;
- no `CLAUDE.md` pointer is written over Laravel's;
- the app's `.agents/skills/` are project-scoped under the amendment to spec 0020.

The project note also tells agents that the docs matching the pinned framework version ship inside the `go.laravel.com` module.

## Compatibility lanes

| Lane         | Fixture                                                                                      | Blocking?                                                                  |
| ------------ | -------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------- |
| `go`         | `fixtures/go/`: a `go.work` with a CLI, a library and a `replace` edge                       | Yes, from the first release of `nx-go`. Go modules are stable.             |
| `laravel-go` | `fixtures/laravel-go/`: setup against a pinned `laravel` CLI, Go 1.27, Node LTS and Postgres | No, until Laravel Go reaches 1.0 and passes three consecutive CLI versions |

Docs: `/docs/platforms/go` is new. `/docs/platforms/laravel` gains a Go section with an "Experimental" badge.

## Open decisions

| ID  | Question                                                                                  | Default                                                                                                                                                                      |
| --- | ----------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| G1  | Build our own `nx-go`, or depend on the community `@nx-go/nx-go` plugin?                  | Our own, small and offline. It has to emit Megamono's tags, health findings and project notes, which a third-party plugin won't. Revisit if it grows past the targets above. |
| G2  | Ship Laravel Go while it's in beta?                                                       | Yes, as experimental, as for Laravel Rust (R1)                                                                                                                               |
| G3  | Is `go mod tidy -diff` acceptable as a lint-style check, given it needs Go 1.23 or later? | Yes. Laravel Go already needs 1.27.                                                                                                                                          |

## Acceptance criteria

- **Plain Go:** in the `go` fixture, three modules become three projects, with the right tags, `build`, `test`, `lint`, `tidy-check` and `binary` targets, and graph edges from `replace` and `go.work`. The graph builds with networking disabled.
- **Laravel Go:** a Laravel Go app created by `setup` is one project with `nx-go`'s targets plus the Laravel targets, named from `project.json`, with `technologies` including `go` and `laravel`.
- **Errors:**
  - adding the app to `go.work` produces `laravel-go-go-work`;
  - removing `nx-go` produces `laravel-go-needs-go`;
  - a Go project importing a JavaScript library fails the structural check.
- **Tasks:** `test`, `routes`, `assets` and `binary` succeed in the fixture; `dev` starts and answers `/up`.
- **Agent files:** the project note sits below Laravel's `AGENTS.md`, and two Laravel apps produce no duplicate-skill finding.
- **No regressions:** PHP and Rust Laravel fixtures are unchanged.

## External references

- <https://laravel.com/go>
- <https://laravel.com/go/docs/installation>
- <https://laravel.com/blog/laravel-rust-and-laravel-cloud-for-every-framework>
- <https://go.dev/ref/mod>
