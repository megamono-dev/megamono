---
id: spec-megamono-0032
type: spec
status: accepted
visibility: internal
projects: [megamono]
topics: [graph, docs, agents]
summary: Adds megamono explain, a read-only plain-language summary of a project or the whole workspace, built from the graph, megamono.json, docs, owners, env contracts and health, as text, Markdown or JSON.
date: 2026-12-04
supersedes: null
references:
  [
    spec-megamono-0004,
    spec-megamono-0020,
    spec-megamono-0027,
    spec-megamono-0028,
    spec-megamono-0031,
  ]
external_references: []
---

# 32 — `megamono explain`

## Premise

To understand one project in a Megamono repo, you have to put together:

- `nx show project`, for targets;
- the graph, for what it imports and what imports it;
- `megamono.json`, for its port and services;
- `docs/INDEX.md`, for its specs and plans;
- CODEOWNERS (spec 0027), for owners;
- its env contract (spec 0028);
- the latest health report.

People do this when they join a team. Agents do it at the start of almost every task, and often get part of it wrong.

`megamono explain` puts it together in one read-only answer.

### Non-goals

- **No model calls:** the summary is assembled from data, not written by a model.
- **No writes.** Explain changes nothing.
- **No replacement for `nx show project`:** explain links to it for the full target configuration.

## Interface

```
megamono explain <project> [--format=text|md|json]
megamono explain                       # the whole workspace
```

## A project

```
acme-api · app · node · scope:acme · internal
apps/api · Nest · port 44791 · owners @acme/product

Depends on    acme-nest-billing (feature), shared-ui (ui), acme-prisma-primary (data)
Used by       acme-web (via HTTP, declared in spec-acme-api-0001)
Tasks         build, serve (continuous), test, lint, e2e → acme-api-e2e
Services      postgres (Springbar)
Env           DATABASE_URL*, SENTRY_DSN, STRIPE_SECRET_KEY*        (* required)
Docs          spec-acme-api-0000 Billing portal (accepted)
              plan-acme-api-20260901-billing-portal (in progress, updated 12 days ago)
Health        1 finding: spec drift against spec-acme-api-0000 → drift-check
Notes         apps/api/AGENTS.md
```

**Each line comes from exactly one source:**

- the first two lines: the graph and `megamono.json`;
- Depends on and Used by: graph edges, typed by the other project's `type:` tag;
- Tasks: target names, with their `metadata.description` in `--format=md`;
- Env: names only;
- Docs: index entries whose `projects` include the project;
- Health: the most recent saved report in `.megamono/health.json`, never a fresh run.

"Used by" also lists relationships declared in accepted specs (`architecture.allowed_dependencies`) that aren't import edges, marked as declared.

## The workspace

With no project, `explain` prints a one-screen overview:

- the scopes, and the projects in each, by type;
- the platforms in use;
- the services;
- the docs counts: accepted specs, in-progress plans and open decisions;
- the latest health summary;
- the commands to start with: `megamono doctor`, the `dev` targets, and `megamono explain <project>`.

## Formats

- **`text`:** for terminals, as above.
- **`md`:** the same content as Markdown, with links to files. Meant for pasting into issues, and for agents.
- **`json`:** every field, for editors, Springbar and tools.

All three render from the same data model.

## Agents

- **Rules:** spec 0020's rules section adds "Run `megamono explain <project> --format=md` before changing a project you haven't worked on."
- **Project notes:** these stay as the place for hand-written, project-specific guidance. Explain links to them, and never repeats them.

## Open decisions

| ID  | Question                                                                  | Default                                                        |
| --- | ------------------------------------------------------------------------- | -------------------------------------------------------------- |
| X1  | Should explain show git activity (last change, top contributors)?         | Last change date only. Contributor lists invite the wrong use. |
| X2  | Should health findings come from a fresh run when no saved report exists? | No. Explain says "No health report yet; run megamono health."  |

## Acceptance criteria

- **Sources:** on a fixture workspace, `explain acme-api` lists the exact dependencies, dependents, targets, port, services, env names, docs and owners from their sources. Each field is checked against its source in the test.
- **Formats:** `--format=json` contains every field shown in text. `--format=md` links resolve.
- **Workspace overview:** `explain` with no project prints the overview and fits in 40 lines for a 40-project fixture.
- **Read-only:** explain writes nothing, makes no network call, and never prints an env value.
