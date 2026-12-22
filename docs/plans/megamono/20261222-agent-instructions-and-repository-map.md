---
id: 'plan-megamono-20261222-agent-instructions-and-repository-map'
type: 'plan'
status: 'backlog'
visibility: 'internal'
projects: ['megamono']
topics: ['plans', 'agents', 'skills', 'generators', 'health']
summary: 'Steps for spec 0020: the managed rules and repository map in AGENTS.md, project notes, skill discovery checks and the docs page.'
date: '2026-12-22'
supersedes: null
references: ['spec-megamono-0020', 'spec-megamono-0000']
external_references: []
---

# Agent instructions and repository map

## Outcome

`AGENTS.md` in a Megamono workspace tells an agent the rules, what is in the repository and which commands to run, and `megamono:check` reports it when it falls behind. This plan builds `spec-megamono-0020`.

## Work

Each step is one ticket and one pull request. When a ticket lands, run the `plan-sync` skill and tick only that ticket's step.

- [ ] **MM-050 · Rules and map renderer.** A standalone render module in `@megamono/plugin`, and `workspace-init` writing the `agents.instructions` and `agents.map` sections in place of the Affected CI-only section. Includes the size budgets and the per-scope form for large workspaces. Spec sections: "The rules section" and "The repository map".
- [ ] **MM-051 · `megamono:agents` and freshness.** The `agents-sync` executor with `--check`, generators re-rendering the map, the `agents-map-stale` and `agents-instructions-outdated` findings, and the `spec-drift` health fingerprints. After MM-050. Spec section: "Keeping it current".
- [ ] **MM-052 · Project notes.** `AGENTS.md` sections and `CLAUDE.md` pointers in platform projects, the `agents.projectNotes` setting, the lists each platform plugin supplies, and the Notes column in the map. After MM-050 and MM-051. Spec section: "Project-level notes".
- [ ] **MM-053 · Skill discovery checks.** Skill-name checks across every directory in the discovery table, by real path, with the `skill-duplicate-copy`, `skill-duplicate-name` and `agents-gemini-context` findings and a fixture for each tool. Spec section: "Skill discovery across agent tools".
- [ ] **MM-054 · Megamono's own repository.** This repository's `AGENTS.md` moved off the legacy marker, hand-written guidance above the managed sections, the duplicate Nx skills resolved, and the generator list in `spec-megamono-0000` brought up to date. After MM-050, MM-051 and MM-053. Spec section: "Megamono's own repository".
- [ ] **MM-055 · "Working with agents" docs page.** The page on megamono.com, written against what MM-051 built. Spec section: "The docs page".

## Verification

- Every item under "Acceptance criteria" in `spec-megamono-0020` passes.
- Snapshots for npm, pnpm, Yarn and Bun match byte for byte, and rendering twice gives no diff.
- `megamono:check --ci` passes in this repository with both sections current and no `skill-duplicate-*` findings.
- The docs page's commands match the released CLI, and its discovery table shows the date it was checked.
