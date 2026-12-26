---
id: 'plan-megamono-20261222-feature-generator'
type: 'plan'
status: 'backlog'
visibility: 'internal'
projects: ['megamono']
topics: ['plans', 'generators', 'docs', 'lifecycle', 'agents']
summary: 'The step for spec 0026: megamono add feature, which creates a feature library, a draft spec and a backlog plan together.'
date: '2026-12-22'
supersedes: null
references: ['spec-megamono-0026']
external_references: []
---

# Feature generator

## Outcome

`megamono add feature` creates a library, a draft spec and a backlog plan in one change, already linked. This plan builds `spec-megamono-0026`.

## Work

Each step is one ticket and one pull request. When a ticket lands, run the `plan-sync` skill and tick only that ticket's step.

- [x] **MM-094 · Feature generator.** `megamono add feature` and its docs page under Generators. After MM-051, so new projects show up in the map, and MM-083, so it writes the configured docs layout.

## Verification

- Every item under "Acceptance criteria" in `spec-megamono-0026` passes.
- The command works in both docs layouts, and `--dry-run` writes nothing.
