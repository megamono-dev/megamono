---
id: 'plan-megamono-20261222-dev-containers'
type: 'plan'
status: 'backlog'
visibility: 'internal'
projects: ['megamono']
topics: ['plans', 'bootstrap', 'integrations', 'ci']
summary: "The step for spec 0033: a managed dev container generated from the repository's platforms, pins and services."
date: '2026-12-22'
supersedes: null
references: ['spec-megamono-0033']
external_references: []
---

# Dev containers

## Outcome

A repository can have a dev container that matches its platforms, pins and services, and stays current. This plan builds `spec-megamono-0033`.

## Work

Each step is one ticket and one pull request. When a ticket lands, run the `plan-sync` skill and tick only that ticket's step.

- [ ] **MM-099 · Dev containers.** The generated `.devcontainer/`, its freshness finding and tidy fix, and the Apple notice. After MM-082 and MM-084.

## Verification

- Every item under "Acceptance criteria" in `spec-megamono-0033` passes.
- An ejected container is never rewritten.
