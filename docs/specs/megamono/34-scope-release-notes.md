---
id: spec-megamono-0034
type: spec
status: accepted
visibility: internal
projects: [megamono]
topics: [release, git, graph, docs]
summary: Adds megamono notes, which builds release notes per scope from conventional commits mapped to projects through the graph, for apps as well as published packages, as Markdown or JSON.
date: 2026-12-04
supersedes: null
references: [spec-megamono-0004, spec-megamono-0006, spec-megamono-0027]
external_references: []
---

# 34 — Release notes per scope (`megamono notes`)

## Premise

- **What exists today:** Megamono's release module configures a fixed Nx release group for publishable packages. Nx release writes changelogs for those packages.
- **What's missing:** most of a product repo isn't published packages. It's apps that deploy, such as the site, the web app, the API, the Mac app and the Rust daemon. They have no versions to bump, so they get no notes.

Teams still need to answer "what changed in the Acme product since the last deploy?", and in a repo with several products, they need one answer per product.

Scopes are the product boundary in Megamono, and the graph knows which files belong to which project. Release notes can be built per scope from history alone.

### Non-goals

- **No versioning or publishing:** Nx release keeps doing that for packages.
- **No deploy tracking:** where the "since" reference comes from is up to you (a tag, a deploy SHA, a date).
- **No rewriting of commit messages:** notes are only as good as the commits. Malformed commits are reported, not fixed.

## Interface

```
megamono notes [--scope=<scope>] [--from=<ref>] [--to=<ref>] [--format=md|json] [--write]
```

| Option    | Default                                                                                  |
| --------- | ---------------------------------------------------------------------------------------- |
| `--scope` | Every scope with changes                                                                 |
| `--from`  | The latest tag matching `<scope>@*`, else the latest release tag, else 30 days ago       |
| `--to`    | `HEAD`                                                                                   |
| `--write` | Off. With it, prepends the notes to `docs/releases/<scope>.md`; without it, prints them. |

## How commits map to scopes

1. **Changed files:** list the files each commit changed, from `git log` over the range.
2. **Owning project:** map each file to its project through the graph's project roots. Files outside any project, such as root config, go to a "Workspace" section shown under every scope's notes.
3. **Scopes:** a commit belongs to each scope of the projects it touched. A change to a `scope:shared` library also appears under every scope whose apps depend on it, marked "via shared-ui", so a product's notes include shared changes that reach it.
4. **Grouping:** within a scope, group by Conventional Commit type (Features, Fixes, Performance, then Other), with breaking changes first and marked.

```markdown
## acme · Dec 4, 2026 (abc1234…def5678)

### Breaking

- api: remove v1 webhooks endpoint (#412)

### Features

- web: account switcher (#398)
- api: billing portal sessions (#405) · via acme-nest-billing

### Fixes

- site: footer links on phones (#401) · via shared-ui
```

## Where notes go

- **`docs/releases/<scope>.md`:** a running file per scope, written with `--write`. It's content-level material (spec 0004's corpus direction rule): publishable, not a lifecycle document, and it doesn't need front matter.
- **`--format=json`:** feeds a site changelog, a release email, or a GitHub release body.
- **Tags:** `megamono notes --tag` creates the `<scope>@<date>` tag at `--to`, so the next run picks up from there.

## Checks

- **Malformed commits:** commits in the range that aren't Conventional Commits are listed at the end under "Unclassified", with their subjects, never dropped.
- **Commit linting:** `megamono:check` gains an optional `commits: conventional` setting. With it on, CI flags new non-conforming commit subjects on pull requests.

## Open decisions

| ID  | Question                                                          | Default                                                                     |
| --- | ----------------------------------------------------------------- | --------------------------------------------------------------------------- |
| S1  | Should shared-library changes appear under every dependent scope? | Yes, marked "via". Otherwise product notes silently miss changes users see. |
| S2  | Should `--write` also update a website's changelog?               | No. That stays a site concern; the JSON format exists for it.               |

## Acceptance criteria

- **Mapping:** on a fixture repo with two scopes, a shared library and a known commit history, `megamono notes` produces the expected per-scope notes, including "via" entries, a Workspace section and an Unclassified list.
- **Ranges:** `--from` defaults resolve in the documented order. `--tag` creates the tag, and the next run starts from it.
- **Output:** `--format=json` matches the Markdown content. `--write` prepends without changing earlier entries.
- **Read-only by default:** without `--write` or `--tag`, the command writes nothing.

## External references

- <https://www.conventionalcommits.org/en/v1.0.0/>
