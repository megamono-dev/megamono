---
id: spec-megamono-0023
type: spec
status: accepted
visibility: internal
projects: [megamono]
topics: [health, lifecycle, generators, agents]
summary: Adds megamono tidy, which turns health and check findings into a reviewed plan, applies only the deterministic, reversible fixes on --yes, and leaves the rest as named decisions.
date: 2026-12-04
supersedes: null
references:
  [
    spec-megamono-0004,
    spec-megamono-0006,
    spec-megamono-0008,
    spec-megamono-0011,
    spec-megamono-0014,
    spec-megamono-0020,
  ]
external_references: []
---

# 23 — Tidy (`megamono tidy`)

## Premise

Megamono already finds problems well, but fixing them is up to you:

- **The `megamono:health` target:** runs five checks: dependency alignment, spec drift, stale plans, orphaned libraries and integration template drift. A weekly workflow opens or updates a GitHub issue with what it finds. The `megamono health` command doesn't run it today: it runs `megamono:check` only (see T4).
- **`megamono:check`:** reports structure, tag, boundary, docs and managed-file findings.
- **The `init` survey:** reports what adoption would change, without writing anything.

The fixes are scattered:

- `megamono-docs:index`, `megamono-docs:archive` and `megamono-docs:prune-reports` each fix one kind of docs problem;
- `megamono:agents` (spec 0020) re-renders the `AGENTS.md` map;
- `workspace-init` refreshes managed files;
- most findings have no command at all, only a message.

So a weekly issue with fifteen findings means fifteen separate trips through the docs. Most of them are mechanical.

`megamono tidy` closes that loop. It gathers every finding, sorts each into a fix it can apply safely or a decision that needs you, shows the plan, and applies only the safe fixes when you pass `--yes`. Health finds problems; tidy fixes the ones that don't need a person.

### Non-goals

- **No new checks.** Tidy fixes what health and check already find. A problem nobody reports isn't tidy's job.
- **No code changes.** Tidy never edits, moves or deletes source files, and never rewrites imports.
- **No intent changes.** Tidy never edits an accepted spec or decision. It never changes a plan's status, except archiving a plan that is already terminal.
- **No other tools' files.** Tidy never deletes or rewrites files owned by Nx, Laravel, editors or agent tools, even when they cause a finding.
- **No model calls.** Every fix is deterministic.

## Interface

```
megamono tidy [--only=<groups>] [--yes] [--json] [--allow-dirty]
nx run megamono:tidy [--yes]
```

- **Reads both:** tidy gathers findings from `megamono:check` and `megamono:health`.
- **Default:** survey and plan only; writes nothing.
- **`--yes`:** applies the safe fixes in one change set, then re-runs check and health to confirm what's left.
- **`--only`:** limits the run to groups: `docs`, `agents`, `managed`, `tags`, `reports`.
- **`--json`:** emits the plan as data, for the health workflow, CI and agents.
- **Clean tree required:** `--yes` refuses to run with uncommitted changes unless `--allow-dirty` is passed, so the result is always one reviewable diff.

It is a generator under the hood (`@megamono/plugin:tidy`), so `--dry-run` and the usual plan output come for free. The CLI and the `megamono:tidy` target are thin wrappers.

## The fix registry

Each fix is a named action tied to the finding codes it resolves. Whether a fix is safe depends on the fix, not on the finding. A finding with no safe fix becomes a decision, and the plan names the command, skill or document that helps with it.

### Safe fixes (applied with `--yes`)

| Fix                     | Resolves                                                                                                                                                                                     | What it does                                                                                                                                                     |
| ----------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `docs-index`            | A stale `docs/INDEX.md` or archive index                                                                                                                                                     | Runs the index renderer, as `megamono-docs:index` does                                                                                                           |
| `docs-archive-terminal` | `docs-plan-location`, for plans already `completed` or `aborted` but not archived                                                                                                            | Moves them to `docs/archives/` with the existing archive executor, records the reason "Terminal status" on an aborted plan that has none, and updates references |
| `docs-prune-expired`    | Reports past `docs.reportRetentionDays`                                                                                                                                                      | Deletes them through the existing prune executor. The plan lists every file. These are generated observations, never hand-written docs.                          |
| `agents-map`            | `agents-map-stale`, `agents-instructions-outdated`, `agents-notes-stale` (spec 0020)                                                                                                         | Re-renders the pristine managed sections                                                                                                                         |
| `managed-refresh`       | Managed files that are pristine but outdated                                                                                                                                                 | Re-applies the current template. Edited or ejected files are left alone.                                                                                         |
| `tags-infer`            | Tag cardinality findings where the missing value is unambiguous: `platform:` from a platform plugin, `type:app` from `projectType: application`, or `visibility:internal` on an untagged app | Adds only that tag to `project.json` or `package.json`. It never guesses `scope:`.                                                                               |
| `topics-extend`         | `docs-topic-vocabulary`, for a topic already used by an accepted document                                                                                                                    | Adds the topic to `megamono.json` `topics.extend`                                                                                                                |

Every safe fix is:

- **idempotent:** a second run plans nothing;
- **reversible:** reverting the commit undoes it completely;
- **non-destructive:** within the workspace, the only deletions are expired reports.

### Decisions (never applied)

| Finding                                                                 | The plan says                                                                                                          |
| ----------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| Boundary violations (`module-boundaries`, platform rules)               | The import to move, and the structure-review skill                                                                     |
| Missing `scope:` tags                                                   | The candidate scopes from the project's path and neighbors                                                             |
| Orphaned libraries                                                      | The library, its last change, and the archive-review skill. Never deleted.                                             |
| Dependency alignment                                                    | The versions in conflict, and the dependency-review skill                                                              |
| Spec drift                                                              | The spec and the code that disagree, and the drift-check skill                                                         |
| Stale in-progress plans                                                 | The plan and its last update, and the plan-sync skill                                                                  |
| Broken document references                                              | The reference, and the closest match by ID                                                                             |
| Duplicate skills, other tools' skill copies, Gemini context (spec 0020) | The files, and the tool that owns them                                                                                 |
| Edited managed files                                                    | The `workspace-eject` command, if you mean to keep the edit and the file can be ejected; otherwise restore it from Git |
| Stale public review dates                                               | The document, and the visibility-recheck skill                                                                         |

## The plan

The plan's text output reads like a short review:

```
megamono tidy · 14 findings

Will fix with --yes (9)
  docs-index            docs/INDEX.md is out of date
  docs-archive-terminal 2 completed plans → docs/archives/
  docs-prune-expired    3 reports older than 84 days
  agents-map            AGENTS.md map is out of date
  tags-infer            apps/admin: add visibility:internal

Needs you (5)
  module-boundaries     apps/site imports libs/api-client (node) → structure-review
  scope missing         libs/forms: scope:acme or scope:shared?
  orphaned library      libs/legacy-auth: unused since Aug 2026 → archive-review
  spec drift            spec-acme-0000 vs apps/site/src/pages/pricing.tsx → drift-check
  stale plan            plan-…-billing-portal: no update in 41 days → plan-sync
```

`--json` emits the same plan, with each item's finding code, fix ID or skill, files and a `safe` flag.

## Health and CI

- **Fixable findings:** each health finding gains `fixable: "<fix id>"` when a safe fix exists.
- **The weekly issue:** it opens with "`megamono tidy --yes` fixes N of M", then lists the decisions, so the issue shows at a glance what needs a person.
- **No automatic fixing:** the health workflow never runs tidy. Any automation stays opt-in through a later workflow that opens a pull request.
- **Profiles:** follow health's (`development`, `migration`, `ci`, `release`). For example, the `migration` profile treats `tags-infer` as a decision, so adopted repos review every tag.

## Agents

- **AGENTS.md:** spec 0020's rules section gains one line: run `megamono tidy` before finishing structural work, and apply it only if the plan is what you expect.
- **Skills:** the review skills already point at their findings. Each gains a sentence naming the tidy fix that resolves its safe cases.
- **No new skill:** the plan is the interface.

## Docs

- `/docs/cli/tidy`: the command, the fix registry and examples.
- `/docs/actions/tidy`: the `megamono:tidy` target.
- The health page links to both, and explains that health finds problems and tidy fixes the safe ones.

## Open decisions

| ID  | Question                                                                | Default                                                                                                                                                                           |
| --- | ----------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| T1  | Should `docs-prune-expired` count as safe, given that it deletes files? | Yes. Reports are generated observations with a retention period, and the plan lists every file.                                                                                   |
| T2  | Should `tags-infer` be safe outside the `migration` profile?            | Yes, but only for the three unambiguous cases                                                                                                                                     |
| T3  | Should a later workflow open a weekly tidy pull request automatically?  | Not in v1. Revisit after the issue wording has run for a month.                                                                                                                   |
| T4  | Should `megamono health` run the five health checks, as its name says?  | Yes. It runs `megamono:check`, then `megamono:health`, with the same `--profile`, and reports both. This amends spec 0018's command table; the exit code is the worse of the two. |

## Acceptance criteria

- **Planning:**
  - on a fixture seeded with one finding for each safe fix and each decision, `megamono tidy` writes nothing and lists them all in the right group;
  - `--json` matches the text plan.
- **Applying:**
  - `--yes` applies exactly the safe fixes in one change set, then check and health report only the decisions;
  - a second `--yes` plans nothing.
- **Refusals:**
  - with uncommitted changes, `--yes` refuses, unless `--allow-dirty` is passed;
  - tidy never touches source files, accepted specs or decisions, edited or ejected managed files, or files owned by other tools (a fixture asserts their hashes are unchanged).
- **The health command:** on a fixture with an orphaned library, `megamono health` reports it, as `nx run megamono:health` does.
- **Health issue:** the weekly issue shows the "fixes N of M" line, with counts that match the plan.
