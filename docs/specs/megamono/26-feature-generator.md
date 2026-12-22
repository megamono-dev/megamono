---
id: spec-megamono-0026
type: spec
status: accepted
visibility: internal
projects: [megamono]
topics: [generators, docs, lifecycle, agents]
summary: Adds megamono add feature, which creates a feature library, a draft spec and a backlog plan in one change, already linked to each other and to the app that will use them.
date: 2026-12-04
supersedes: null
references:
  [
    spec-megamono-0004,
    spec-megamono-0006,
    spec-megamono-0020,
    spec-megamono-0024,
  ]
external_references: []
---

# 26 — Feature generator (`megamono add feature`)

## Premise

Starting a feature in a Megamono repo takes three separate steps:

1. a library (`megamono add library <name> --type=feature`);
2. a spec (`docs-spec`);
3. a plan (`docs-plan`).

Each step is correct on its own, but nothing links them. The spec doesn't name the library, the plan doesn't point at the spec, and the library has no idea either exists. Drift-check and plan-sync then have to guess the connections.

Plain Nx can make the library. Only Megamono knows about specs and plans. Making all three at once, already linked, is the clearest case of Megamono doing something Nx can't.

### Non-goals

- **No feature code.** The library gets the same starter its type already gets.
- **Not every library needs a spec.** `megamono add library` stays as it is.
- **No changes to the app's code.** Even for Nest, the generator lists the import to add rather than editing the app module.

## Interface

```
megamono add feature <name> --app=<project> [--scope=<scope>] [--with=ui,data] [--no-docs]
nx g @megamono/plugin:feature <name> --app=<project>
```

| Option      | Meaning                                                                         | Default                                               |
| ----------- | ------------------------------------------------------------------------------- | ----------------------------------------------------- |
| `name`      | Feature name, in kebab case                                                     | Required                                              |
| `--app`     | The app that will use it. Sets the scope, the platform and the spec's projects. | Required, unless `--scope` and `--platform` are given |
| `--scope`   | Architectural scope                                                             | The app's scope                                       |
| `--with`    | Also create `ui` and/or `data` libraries for the feature                        | None                                                  |
| `--no-docs` | Skip the spec and the plan                                                      | Off                                                   |
| `--title`   | The spec's title                                                                | The name, in sentence case                            |

## What it creates

One change set, previewable with `--dry-run`:

1. **The feature library**, through the existing library generator, with `type:feature`, the app's scope and platform.
   - **Nest:** under `nestFeatureLibraries` with a Nest app, it follows the `@<workspace>/nest-<feature>` naming from `spec-megamono-0006`.
   - **`--with`:** adds the `ui` and `data` libraries beside it, typed and tagged so the dependency rules allow the feature to import them.
2. **A draft spec**, through `docs-spec`:
   - **Location:** the path follows `docs.layout` (spec 0024).
   - **Projects:** lists the app and every new library.
   - **Body:** a "Where the code lives" section names the libraries and their import paths.
3. **A backlog plan**, through `docs-plan`, referencing the spec's ID. It has a first step for each library and a last step, "Wire into `<app>`", that names the exact import to add.
4. **A pointer in the library's README** to the spec and the plan, by ID.
5. **A re-rendered agent map** (spec 0020), so the new projects and their spec show up straight away.

## Links that stay true

- **Drift-check** reads the spec's `projects` and "Where the code lives" section, so it checks the right code without guessing.
- **Plan-sync** marks the plan's library steps done once each library has more than its starter files, and the wiring step done once the app imports the feature.
- **Tidy** (spec 0023) reports a feature library whose spec is missing or retired as a decision, never a fix.

## Open decisions

| ID  | Question                                                                          | Default                                                                               |
| --- | --------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| F1  | Should a feature be allowed without an app, for a library meant for several apps? | Yes, with `--scope` and `--platform`; the spec then lists only the libraries          |
| F2  | Should the generator edit the app's Nest module, or only list the import?         | Only list it in v1. Editing someone's app module is the step most likely to surprise. |

## Acceptance criteria

- **One command, one change:** `megamono add feature billing --app=acme-api` creates the Nest feature library, a draft spec listing `acme-api` and the library, and a backlog plan referencing the spec, all in one change. `--dry-run` writes nothing.
- **Validity:** the new spec and plan pass `megamono-docs:validate` in both `nested` and `flat` layouts. The library passes the structural check.
- **`--with`:** `--with=ui,data` adds both libraries with tags that satisfy the dependency rules.
- **Links:**
  - drift-check on the new spec reports nothing;
  - plan-sync marks the library step done after real code is added, and the wiring step done after the app imports the feature.
- **`--no-docs`:** creates only the libraries, identical to running `megamono add library` directly.
