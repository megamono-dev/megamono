---
name: plan-sync
description: Synchronize an explicitly identified active implementation plan with completed work, changed sequencing, blockers, and remaining steps.
---

# Plan Sync

Use this skill only when the user asks to update or reconcile an active plan.

Locate the plan through `docs/INDEX.md`, then compare it with the current implementation, tests, and relevant decisions. Update factual progress, ordering, blockers, and next steps without rewriting the plan's original intent. Preserve stable IDs and references.

For a plan from `megamono add feature`, mark a "Build" step done once that library has more than its starter files: source beyond `src/index.ts`, its first test and the one function it started with. Mark the "Wire into" step done once the app imports the feature, which shows as an edge from the app to the library in the Nx project graph. A dependency in `package.json` without an import isn't enough.

Only non-terminal plans may be edited directly. Do not mark a plan completed or aborted, move it to archives, or invent a branch state. Terminal transitions belong to `megamono-docs:archive` and require explicit user direction. Once a plan's status is completed or aborted, the `docs-archive-terminal` fix in `megamono tidy` moves it to the archive.

For routing examples, read [references/triggers.md](references/triggers.md).
