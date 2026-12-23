---
id: 'plan-megamono-20261222-docs-layout'
type: 'plan'
status: 'backlog'
visibility: 'internal'
projects: ['megamono']
topics: ['plans', 'docs', 'lint', 'lifecycle']
summary: 'The step for spec 0024: a nested or flat layout for specs and plans, enforced, with a reversible move between them.'
date: '2026-12-22'
supersedes: null
references: ['spec-megamono-0024']
external_references: []
---

# Docs layout

## Outcome

A repository chooses nested or flat docs, the validator enforces the choice, and one target moves between them. This plan builds `spec-megamono-0024`.

## Work

Each step is one ticket and one pull request. When a ticket lands, run the `plan-sync` skill and tick only that ticket's step.

- [x] **MM-083 · Nested or flat docs.** The `docs.layout` setting and its schema, validation in both modes, `docs-spec` and `docs-plan` writing the right paths, and the `megamono-docs:relayout` target.

## Verification

- Every item under "Acceptance criteria" in `spec-megamono-0024` passes.
- The `docs-placement` skill's references show both patterns.
