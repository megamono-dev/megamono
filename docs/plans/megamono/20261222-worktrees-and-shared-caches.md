---
id: 'plan-megamono-20261222-worktrees-and-shared-caches'
type: 'plan'
status: 'backlog'
visibility: 'internal'
projects: ['megamono']
topics:
  ['plans', 'git', 'nx', 'cargo', 'apple', 'health', 'lifecycle', 'agents']
summary: 'Steps for spec 0036: smaller Apple cache entries, shared Rust results, and the megamono worktree and megamono cache commands.'
date: '2026-12-22'
supersedes: null
references: ['spec-megamono-0036']
external_references: []
---

# Worktrees and shared caches

## Outcome

Several worktrees of one repository share the task cache, and a new one is ready to run after one command. This plan builds `spec-megamono-0036`.

## Work

Each step is one ticket and one pull request. When a ticket lands, run the `plan-sync` skill and tick only that ticket's step.

- [ ] **MM-101 · Leaner Apple cache entries and shared Rust builds.** The `outputs` and caching changes in `@megamono/nx-apple` and `@megamono/nx-cargo`, the `worktrees.rust` and `worktrees.apple` settings, and the migration that explains the one-time Apple cache miss. After MM-088. Spec section: "Rust and Apple build state".
- [ ] **MM-102 · `megamono worktree` and `megamono cache`.** The `cache` and `worktrees` settings, both commands with their `--json` plans, the findings in doctor, health, tidy and explain, the agent guidance lines, and the Worktrees docs page. After MM-082 and MM-084.

## Verification

- Every item under "Acceptance criteria" in `spec-megamono-0036` passes.
- MM-101 covers acceptance criteria 4 to 6, and MM-102 covers 1 to 3 and 7 to 10.
