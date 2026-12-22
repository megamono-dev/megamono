---
id: 'plan-megamono-20261222-go-and-laravel-go'
type: 'plan'
status: 'backlog'
visibility: 'internal'
projects: ['megamono']
topics: ['plans', 'generators', 'integrations', 'graph', 'agents']
summary: 'Steps for spec 0022: the @megamono/nx-go plugin, then Laravel Go apps in @megamono/nx-laravel over it.'
date: '2026-12-22'
supersedes: null
references: ['spec-megamono-0022']
external_references: []
---

# Go and Laravel Go

## Outcome

Go modules are projects in the graph, with targets, tags and edges, through a new `@megamono/nx-go` plugin. Laravel Go apps build on it in `@megamono/nx-laravel`, as experimental. This plan builds `spec-megamono-0022`.

## Work

Each step is one ticket and one pull request. When a ticket lands, run the `plan-sync` skill and tick only that ticket's step.

- [ ] **MM-090 · Go (`@megamono/nx-go`).** The plugin: detection, dependencies from `go.mod` and `go.work`, targets, the `platform:go` tag, the blocking `fixtures/go/` lane, and the content for the Go platform page. Spec section: "Part 1".
- [ ] **MM-092 · Laravel Go.** The Go flavor in `@megamono/nx-laravel`: detection, targets, the `--flavor=go` generator, the `laravel-go-*` findings and its experimental lane. After MM-090. Spec section: "Part 2".

## Verification

- Every item under "Acceptance criteria" in `spec-megamono-0022` passes.
- `fixtures/go/` passes as a blocking lane, and its graph builds with networking disabled.
- Without `@megamono/nx-go`, a Laravel Go app reports `laravel-go-needs-go` and creates no project.
- PHP and Rust Laravel fixtures are unchanged.
