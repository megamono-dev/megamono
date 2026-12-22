---
id: 'plan-megamono-20261222-upgrades-across-languages'
type: 'plan'
status: 'backlog'
visibility: 'internal'
projects: ['megamono']
topics: ['plans', 'dependencies', 'health', 'release']
summary: 'The step for spec 0029: megamono upgrade, one survey, plan and apply step for every ecosystem in the repository.'
date: '2026-12-22'
supersedes: null
references: ['spec-megamono-0029']
external_references: []
---

# Upgrades across languages

## Outcome

`megamono upgrade` surveys updates in every ecosystem a repository uses, plans them, and applies the safe ones one ecosystem at a time. This plan builds `spec-megamono-0029`.

## Work

Each step is one ticket and one pull request. When a ticket lands, run the `plan-sync` skill and tick only that ticket's step.

- [ ] **MM-097 · `megamono upgrade`.** npm, Nx, Cargo, SwiftPM and Composer first. The Go and uv sections land with or after MM-090 and MM-093, behind the same interface. After MM-080 and MM-088.

## Verification

- Every item under "Acceptance criteria" in `spec-megamono-0029` passes.
- The "Upgrading" docs page covers the command.
