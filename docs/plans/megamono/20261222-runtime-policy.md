---
id: 'plan-megamono-20261222-runtime-policy'
type: 'plan'
status: 'backlog'
visibility: 'internal'
projects: ['megamono']
topics: ['plans', 'bootstrap', 'dependencies', 'release', 'health']
summary: 'Steps for spec 0030: a minimum Node version with no maximum, security data that ships in the package, and the workflow that refreshes it.'
date: '2026-12-22'
supersedes: null
references: ['spec-megamono-0030']
external_references: []
---

# Runtime policy

## Outcome

Megamono runs on any Node from its minimum up, warns about vulnerable and end-of-life versions, and never pins a repository to one. This plan builds `spec-megamono-0030`.

## Work

Each step is one ticket and one pull request. When a ticket lands, run the `plan-sync` skill and tick only that ticket's step.

- [ ] **MM-080 · Runtime policy.** The `runtimePolicy` data in place of the capped ranges, one shared check, `engines` with a minimum and no maximum, `.nvmrc` set to the recommended version, and the compatibility lane.
- [ ] **MM-081 · Runtime data refresh.** The scheduled workflow that opens a data-only pull request, and `megamono:check --refresh-runtime-data`. After MM-080. Spec section: "Keeping it current".

## Verification

- Every item under "Acceptance criteria" in `spec-megamono-0030` passes.
- A test fails the build if a published package gets an upper bound in `engines`.
- Given a new security release in its fixture input, the workflow opens a pull request that changes only `compatibility.json`.
