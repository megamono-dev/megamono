---
id: 'plan-megamono-20261222-env-contract'
type: 'plan'
status: 'backlog'
visibility: 'internal'
projects: ['megamono']
topics: ['plans', 'architecture', 'lint', 'integrations']
summary: 'The step for spec 0028: a per-project contract of environment variable names, and the checks that use it.'
date: '2026-12-22'
supersedes: null
references: ['spec-megamono-0028']
external_references: []
---

# Env contract

## Outcome

Each project lists the environment variable names it needs, and checks compare code, examples and local files with that list without printing a value. This plan builds `spec-megamono-0028`.

## Work

Each step is one ticket and one pull request. When a ticket lands, run the `plan-sync` skill and tick only that ticket's step.

- [ ] **MM-096 · Env contract.** Contracts, the checks, `megamono env check`, generator support, and the tidy fix for `.env.example`. After MM-082 and MM-084.

## Verification

- Every item under "Acceptance criteria" in `spec-megamono-0028` passes.
- No output contains a value from an env file.
