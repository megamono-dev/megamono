---
id: 'plan-megamono-20261222-codeowners-from-scopes'
type: 'plan'
status: 'backlog'
visibility: 'internal'
projects: ['megamono']
topics: ['plans', 'architecture', 'ci', 'docs', 'lint']
summary: 'The step for spec 0027: a managed CODEOWNERS section generated from scope tags and an owners map.'
date: '2026-12-22'
supersedes: null
references: ['spec-megamono-0027']
external_references: []
---

# CODEOWNERS from scopes

## Outcome

`CODEOWNERS` is generated from scopes and stays current, and hand-written rules keep working. This plan builds `spec-megamono-0027`.

## Work

Each step is one ticket and one pull request. When a ticket lands, run the `plan-sync` skill and tick only that ticket's step.

- [ ] **MM-095 · CODEOWNERS.** The `owners` map, the generated section at the top of `CODEOWNERS`, its findings and its tidy fixes. After MM-082 and MM-083.

## Verification

- Every item under "Acceptance criteria" in `spec-megamono-0027` passes.
- A repository without `owners` gets no section and no findings.
