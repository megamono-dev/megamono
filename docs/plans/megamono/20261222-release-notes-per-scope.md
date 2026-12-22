---
id: 'plan-megamono-20261222-release-notes-per-scope'
type: 'plan'
status: 'backlog'
visibility: 'internal'
projects: ['megamono']
topics: ['plans', 'release', 'git', 'graph', 'docs']
summary: 'The step for spec 0034: megamono notes, which builds release notes for each scope from commit history.'
date: '2026-12-22'
supersedes: null
references: ['spec-megamono-0034']
external_references: []
---

# Release notes per scope

## Outcome

`megamono notes` says what changed in one product since a given point, for apps as well as published packages. This plan builds `spec-megamono-0034`.

## Work

Each step is one ticket and one pull request. When a ticket lands, run the `plan-sync` skill and tick only that ticket's step.

- [ ] **MM-098 · Release notes per scope.** The `megamono notes` command.

## Verification

- Every item under "Acceptance criteria" in `spec-megamono-0034` passes.
- Without `--write` or `--tag`, the command writes nothing.
