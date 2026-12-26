---
name: drift-check
description: Compare implemented repository behavior with accepted specifications and decisions, then report concrete contract drift without editing intent documents.
---

# Drift Check

Use this skill for an explicit implementation-versus-contract review.

Read the relevant accepted specs and decisions, inspect resolved Nx projects and graph edges, and run the narrowest applicable deterministic checks such as docs validation, `megamono:check`, or repository health. Distinguish implementation drift, stale documentation, and intentionally deferred work.

When a spec has a "Where the code lives" section, start with the projects in its `projects` list and the folders and import paths in that section. Report a listed project, folder or import path that no longer exists, and an app that the section says uses the feature but doesn't import it. If the spec is still a draft, that app hasn't been wired up yet, so it isn't drift.

Report evidence by document ID, file, target, or graph edge. Do not silently edit specs or decisions, and do not treat draft or retired intent as an active contract. Recommend a decision when implementation and accepted intent genuinely need reconciliation. For a managed skill that's behind the installed plugin, use the `managed-refresh` fix in `megamono tidy`; for a stale docs index, use `docs-index`.

For routing examples, read [references/triggers.md](references/triggers.md).
