---
id: spec-megamono-0033
type: spec
status: accepted
visibility: internal
projects: [megamono]
topics: [bootstrap, integrations, ci]
summary: Adds a managed, ejectable dev container generated from the workspace's platforms, pins and services, using Dev Container Features, with the honest limit that Apple builds stay on macOS.
date: 2026-12-04
supersedes: null
references:
  [
    spec-megamono-0014,
    spec-megamono-0028,
    spec-megamono-0030,
    spec-megamono-0031,
  ]
external_references: []
---

# 33 — Dev containers

## Premise

`megamono doctor` (spec 0031) tells you what to install. A dev container installs it for you:

- **one environment:** opening the repo in a container-capable editor or a cloud workspace gives every toolchain the repo needs, at the versions it pins, with its services running;
- **useful for agents:** it gives agents a reproducible sandbox.

Megamono already knows everything a dev container needs:

- the platforms in use;
- the Node and package-manager pins (spec 0030);
- each language's version requirements;
- the services and ports in `megamono.json`.

So the container can be generated rather than hand-written, and kept current.

### Non-goals

- **No Apple builds in the container.** Xcode only runs on macOS. The container leaves out Apple targets, and says so (see "Apple").
- **No production images.** That's `megamono verify container`'s territory and the deploy specs'.
- **No editor-specific settings** beyond a short list of recommended extensions.

## What's generated

A managed artifact, `devcontainer.config` (`.devcontainer/devcontainer.json`), plus `.devcontainer/compose.yaml` when `megamono.json` has services. It's ejectable like every managed file.

```jsonc
{
  "name": "acme",
  "dockerComposeFile": "compose.yaml",
  "service": "workspace",
  "features": {
    "ghcr.io/devcontainers/features/node:1": { "version": "26.14.0" },
    "ghcr.io/devcontainers/features/rust:1": { "version": "1.99" },
    "ghcr.io/devcontainers/features/go:1": { "version": "1.27" },
    "ghcr.io/devcontainers/features/php:1": {
      "version": "8.4",
      "installComposer": true,
    },
    "ghcr.io/devcontainers-extra/features/uv:1": {},
  },
  "forwardPorts": [44791, 44793, 44794],
  "postCreateCommand": "npm install -g pnpm@11.4.2 && pnpm install --frozen-lockfile",
  "postStartCommand": "megamono doctor",
}
```

- **Features:** one per platform found in the graph, using the official Dev Container Features where they exist. Each feature ID and option is confirmed by the fixture before release.
- **Versions:**
  - Node from spec 0030's pin;
  - Rust from `rust-toolchain.toml` or `rust-version`;
  - Go from `go.mod`;
  - PHP from `composer.json`;
  - Python from `requires-python`.
- **Ports:** every port in `megamono.json`.
- **Services:** `compose.yaml` runs each service in `megamono.json` (Postgres at the required major, for example) next to the workspace container. When Springbar is the runner on macOS, the container uses Compose instead, and says so in a comment.
- **After create:** installs the package manager at the version in `packageManager` (without relying on Corepack, which newer Node releases no longer bundle), then installs dependencies. After start, runs `megamono doctor`, so a broken container explains itself.
- **Env:** the container reads `.env.local` and the other files from the env contract's `files` (spec 0028). It never bakes values into the image.

## Keeping it current

The container is re-rendered by `megamono:agents`, the same sync target as the map and CODEOWNERS, whenever:

- a platform is added or removed;
- a pin changes;
- services or ports change.

`megamono:check` reports `devcontainer-stale`, and tidy fixes it.

## Apple

When the graph has `platform:apple` projects:

- **Excluded targets:** the container's `postCreateCommand` adds an Nx exclusion so `nx affected` and `run-many` inside the container skip `tag:platform:apple`.
- **A notice:** the container prints one line: "Apple projects build on macOS only; run them from your Mac."

Doctor reports the same.

## Open decisions

| ID  | Question                                                                                      | Default                                                                                                 |
| --- | --------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| K1  | Should new workspaces get a dev container by default?                                         | No. It's offered in `create-megamono` and `init` as an option, because many teams don't use containers. |
| K2  | Should the uv feature come from a community feature collection, or a Megamono-maintained one? | Community, pinned by digest, until an official one exists                                               |

## Acceptance criteria

- **Builds:** on a fixture with web, Rust, Go, PHP and Python projects and Postgres, the generated container builds with the Dev Containers CLI. `megamono doctor` inside it reports nothing to fix, and `nx run-many -t test` passes.
- **Apple:** adding an Apple project leaves the container building, excludes Apple targets, and prints the notice.
- **Freshness:** changing the Node pin makes `devcontainer-stale` appear, and tidy fixes it. An ejected container is never rewritten.
- **No values:** the generated files contain no env values.

## External references

- <https://containers.dev/implementors/json_reference/>
- <https://containers.dev/features>
