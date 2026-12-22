---
id: spec-megamono-0035
type: spec
status: draft
visibility: internal
projects: [megamono]
topics: [ci, nx, integrations]
summary: Prepares Megamono's CI module to offer Nx Cloud CI as an optional provider next to GitHub Actions, gated until Nx Cloud CI leaves private beta and documents its configuration, without ever requiring Nx Cloud.
date: 2026-12-04
supersedes: null
references:
  [
    spec-megamono-0002,
    spec-megamono-0014,
    spec-megamono-0030,
    spec-megamono-0031,
  ]
external_references: []
---

# 35 — Nx Cloud CI as an optional provider

## Premise

Nx has announced Nx Cloud CI, which "runs your whole pipeline itself". No GitHub Actions are required, though Nx says it's "built for compatibility and easy migration". Nx reports large speed-ups from caching and task packing.

As of Dec 4, 2026:

- **Private beta:** Nx Cloud CI is in private beta.
- **Undocumented:** its configuration format and supported runner platforms aren't documented publicly.
- **Not in the generator:** Nx's own `ci-workflow` generator still lists only GitHub, CircleCI, GitLab, Azure and Bitbucket Pipelines.

Megamono's CI module generates a GitHub Actions workflow (`megamono-ci.yml`). It follows the affected-CI convention: full history, `nrwl/nx-set-shas`, then `nx affected`.

Megamono's public promise is that it doesn't need Nx Cloud. That promise stays. This spec makes room for Nx Cloud CI as a choice, and defines what has to be true before Megamono offers it.

### Non-goals

- **Not a default:** GitHub Actions stays the default and the reference.
- **No Nx Cloud account handling:** connecting a workspace stays Nx's own `nx-cloud` flow.
- **Nothing before release:** no implementation work starts until the gate below is met.

## The provider setting

`megamono.json`:

```json
{ "ci": { "provider": "github" } }
```

- **Values in v1:** `github` (the default, as today) and `nx-cloud`. The enum is designed so GitLab can follow.
- **Generation:** the CI module renders the provider's files from one internal pipeline description.
- **One pipeline description:** checkout with full history; install with the repo's package manager and pins (spec 0030); `megamono:check --ci`; `nx affected -t lint typecheck test build`, with Apple targets routed to macOS runners; health on schedule.

That keeps both providers equivalent, and makes switching a re-render, not a rewrite.

## Gate

`nx-cloud` becomes selectable only when all of these hold. Each is recorded in this spec when it's met:

1. Nx Cloud CI is generally available, or in a public beta anyone can join.
2. Its pipeline configuration is documented publicly, with a stable file location and schema.
3. Its runners support the toolchains Megamono repos use, for example through custom images, or the gaps are documented:
   - Linux with Node, Rust, Go, PHP and uv;
   - **macOS for Apple projects.** If it isn't supported, the generated pipeline must keep Apple jobs on GitHub Actions' macOS runners. That split must be supported, or `nx-cloud` is refused for repos with `platform:apple` projects.
4. A fixture runs the Megamono pipeline end to end on it.

Until then:

- **Survey and doctor** (spec 0031) detect an existing Nx Cloud connection (`nxCloudId` in `nx.json`) and Nx Agents config (`.nx/ci-config.yaml`), and leave both alone.
- **The CI module** never removes or conflicts with them.

## Docs and messaging

- **FAQ and docs** keep "Megamono doesn't need Nx Cloud".
- **CI docs page:** once the gate is met, it adds an "Nx Cloud CI (optional)" section covering:
  - what it does;
  - which toolchains it supports;
  - how to switch with `ci.provider`;
  - how to switch back.

## Open decisions

| ID  | Question                                                                                | Default                                                                 |
| --- | --------------------------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| Q1  | Should Megamono offer to join the beta, or link to it, before the gate is met?          | No. It mentions nothing until the gate is met.                          |
| Q2  | Should a split pipeline (Nx Cloud CI for Linux, GitHub Actions for macOS) be supported? | Yes, if Nx Cloud CI lacks macOS. It's the honest setup for Apple repos. |

## Acceptance criteria

- **Today:** a repo connected to Nx Cloud, with Nx Agents config, adopts Megamono without either being changed. Doctor reports the connection as information.
- **One pipeline:** `ci.provider: github` renders the same workflow as today, byte for byte. The renderer is driven by the shared pipeline description, with fixture snapshots.
- **After the gate:**
  - `ci.provider: nx-cloud` renders the documented configuration;
  - the fixture passes;
  - switching back to `github` restores the workflow exactly;
  - Apple repos get the split, or a clear refusal.

## External references

- <https://nx.dev/nx-cloud-ci-beta>
- <https://nx.dev/blog/five-things-faster-cheaper-ci>
- <https://nx.dev/docs/getting-started/setup-ci.md>
