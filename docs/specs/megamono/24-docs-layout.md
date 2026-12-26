---
id: spec-megamono-0024
type: spec
status: accepted
visibility: internal
projects: [megamono]
topics: [docs, lint, lifecycle]
summary: Makes the project folder under docs/specs and docs/plans configurable (nested or flat), enforces the chosen layout, and adds a reversible move between the two.
date: 2026-12-04
supersedes: null
references: [spec-megamono-0004, spec-megamono-0011, spec-megamono-0023]
external_references: []
---

# 24 — Docs layout: nested or flat

## Premise

`spec-megamono-0004` puts specs and plans in a folder per project: `docs/specs/<project>/` and `docs/plans/<project>/`. That suits a repo with several products or teams: each finds its own specs, and generated indexes can be split by project.

It's more structure than a one-product repo needs. A repo for a single app called `notes` gets `docs/specs/notes/` holding every spec, and the extra folder adds nothing.

Two facts make this cheap to change:

- **IDs already carry the project:** `spec-<project>-NNNN` and the plan IDs. References use IDs, never paths, so a spec can move without breaking anything that points at it.
- **The folder is enforced nowhere:** the `docs-spec` and `docs-plan` generators write the project folder, but the validator only checks the top-level type folder (`docs-type-location`). Today a spec in the wrong project folder passes.

## The setting

`megamono.json`:

```json
{ "docs": { "layout": "nested" } }
```

| Value    | Specs                               | Plans                                   |
| -------- | ----------------------------------- | --------------------------------------- |
| `nested` | `docs/specs/<project>/NN-<slug>.md` | `docs/plans/<project>/<date>-<slug>.md` |
| `flat`   | `docs/specs/<project>-NN-<slug>.md` | `docs/plans/<project>-<date>-<slug>.md` |

- **Project prefix in flat filenames:** two projects' `00-` specs can't collide, and a folder listing still groups by project.
- **Scope of the setting:** only specs and plans are affected. Decisions, research, audits and reports are already flat.
- **Archives** mirror the active layout.
- **Defaults:**
  - **Existing repos:** a missing `layout` means `nested`, so nothing moves on upgrade.
  - **New workspaces:** `create-megamono` and `workspace-init` write `flat` when the workspace starts with one product scope, and `nested` when it starts with two or more.

## Enforcement

A new validator rule, `docs-project-location`, applies in `megamono-docs:validate` and `megamono:check`. It's a warning while `docs.layout` is absent, so an upgrade can't fail a build over a layout nobody chose. Once `docs.layout` is set to either value, it's an error.

**Nested:**

- the file sits in `docs/specs/<p>/`, where `<p>` is the project in its ID;
- `<p>` is also in the front matter's `projects`.

**Flat:**

- the file sits directly in `docs/specs/`;
- its name starts with the project in its ID;
- there are no subfolders.

**Both layouts:**

- the ID's project must be in `projects`, so "this spec belongs to `notes`" is checkable without folders;
- generated per-project indexes are written in nested mode only. Flat mode relies on `docs/INDEX.md`, which already has a Projects column.

## Generators

`docs-spec` and `docs-plan` read `docs.layout` and write the matching path. Their numbering already scopes by project ID, so flat mode needs no new numbering.

## Switching

A new target, `megamono-docs:relayout --to=flat|nested`:

- **Moves:** every spec and plan, active and archived, with `git mv`, so history follows the file.
- **Updates:** `docs.layout`, the indexes, and relative Markdown links between documents.
- **Default run:** plans only, listing every move; `--yes` applies them.
- **Undo:** reversible by running it with the other value.

It's also a tidy fix (spec 0023) for one case: when `docs.layout` disagrees with where the files actually are, tidy plans the relayout as a decision, never a safe fix.

## Agents

The `docs-placement` skill and the spec 0020 rules section read `docs.layout`, and state the path pattern the repo uses. Agents never have to infer it from existing files.

## Open decisions

| ID  | Question                                                                          | Default                                             |
| --- | --------------------------------------------------------------------------------- | --------------------------------------------------- |
| L1  | Should a new workspace pick the layout from its scope count?                      | Yes: one scope means flat, two or more means nested |
| L2  | Should tidy suggest nested once a flat repo has specs for three or more projects? | Yes, as a decision only                             |

## Acceptance criteria

- **Default:** a repo without `docs.layout` validates exactly as today, plus a `docs-project-location` warning for misplaced files. Its exit codes don't change.
- **Generators:** in flat mode they write flat paths and number per project.
- **Validation:** with `docs.layout` set, a nested file in flat mode fails, and so does a flat file in nested mode.
- **Relayout:**
  - in both directions, it moves every file with `git mv`, keeps every ID and reference resolving, and leaves `megamono-docs:validate` passing;
  - a second run plans nothing.
- **Agent guidance:** the skill's output and the `AGENTS.md` rules both show the configured pattern.
