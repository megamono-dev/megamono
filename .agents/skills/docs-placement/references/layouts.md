# Docs layouts

`docs.layout` in `megamono.json` decides where specs and plans go. These paths start at `docs.root`, which is `docs` unless the repository changed it.

| `docs.layout`         | Specs                               | Plans                                   |
| --------------------- | ----------------------------------- | --------------------------------------- |
| `nested`, or left out | `docs/specs/<project>/NN-<slug>.md` | `docs/plans/<project>/<date>-<slug>.md` |
| `flat`                | `docs/specs/<project>-NN-<slug>.md` | `docs/plans/<project>-<date>-<slug>.md` |

For a project called `notes`:

- **Nested:** `docs/specs/notes/00-sync-contract.md` and `docs/plans/notes/20260823-ship-sync.md`.
- **Flat:** `docs/specs/notes-00-sync-contract.md` and `docs/plans/notes-20260823-ship-sync.md`.

In both layouts:

- The project in the ID (`spec-notes-0000`) matches the folder or prefix, and is listed in `projects`.
- The number belongs to the project, so two projects can each have a `00`.
- Archived documents use the same pattern under `docs/archives/`.
- Decisions, research, audits and reports have no project folder or prefix.

The `docs-spec` and `docs-plan` generators read the setting and write the right path. To switch a repository, preview `megamono-docs:relayout --to=<layout>`. Never move the files by hand: the target also updates their links.
