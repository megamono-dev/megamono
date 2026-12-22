---
id: spec-megamono-0027
type: spec
status: accepted
visibility: internal
projects: [megamono]
topics: [architecture, ci, docs, lint]
summary: Generates a managed CODEOWNERS section from scope tags and an owners map in megamono.json, covering project roots and each scope's docs, and reports it when stale.
date: 2026-12-04
supersedes: null
references:
  [
    spec-megamono-0004,
    spec-megamono-0006,
    spec-megamono-0014,
    spec-megamono-0023,
    spec-megamono-0024,
  ]
external_references: []
---

# 27 — CODEOWNERS from scopes

## Premise

Every Megamono project carries exactly one `scope:` tag, and the dependency rules are built around scopes. A scope is already a team boundary in everything except code review. CODEOWNERS is still written by hand, so it drifts as projects are added and moved.

This spec generates CODEOWNERS from the scopes, keeps it current, and leaves hand-written rules alone.

### Non-goals

- **No team management:** Megamono doesn't create GitHub teams or check that the handles exist (see "Checks").
- **No branch protection:** requiring code-owner review is a repository setting Megamono doesn't change.
- **GitHub only in v1.** GitLab's sectioned CODEOWNERS is an open decision.

## The owners map

`megamono.json`:

```json
{
  "owners": {
    "default": ["@acme/maintainers"],
    "scopes": {
      "acme": ["@acme/product"],
      "billing": ["@acme/billing"],
      "shared": ["@acme/platform"]
    },
    "paths": {
      "docs/decisions/": ["@acme/maintainers"]
    }
  }
}
```

- **`default`:** owns anything no other rule covers.
- **`scopes`:** owners per scope tag.
- **`paths`:** optional extra rules for folders that aren't projects.

The section only exists once someone adds an `owners` key. Megamono never invents owners.

## What's generated

A managed section (`ci.codeowners`) in `.github/CODEOWNERS`, between `# megamono owners start` and `# megamono owners end`:

```
# megamono owners start
*                          @acme/maintainers
/apps/site/                @acme/product
/apps/api/                 @acme/product
/libs/nest-billing/        @acme/billing
/libs/ui/                  @acme/platform
/docs/specs/acme/          @acme/product
/docs/specs/billing/       @acme/billing
/docs/decisions/           @acme/maintainers
# megamono owners end
```

- **One line per project root,** with the owners of its scope.
- **Docs:**
  - in a nested layout (spec 0024), one line per project folder under `docs/specs/` and `docs/plans/`, owned by that project's scope;
  - in a flat layout, one line per filename prefix (`/docs/specs/acme-*`);
  - both follow the same scope mapping.
- **Ordering inside the section:** `default` comes first, then lines sorted by path depth and then alphabetically. In GitHub, the last matching line wins, so deeper paths come later and take precedence.
- **Where the section goes:** at the **top** of the file. Hand-written lines go below it and are left alone. Because the last match wins, a hand-written line always refines or overrides the generated base, never the other way round. A generated `*` line can't override hand-written rules.

## Keeping it current

- **Re-rendering:** the section re-renders with `megamono:agents` (spec 0020's sync target), and from every generator that adds a project.
- **`megamono:check` reports:**
  - `codeowners-stale` when the section differs from its render;
  - `scope-without-owner` as a warning, for a scope with projects but no entry and no `default`;
  - `codeowners-overlap` as information, when a hand-written line below the section overrides a generated path, so the override is visible rather than accidental;
  - `codeowners-order` as an error, when the managed section isn't at the top of the file.
- **Tidy:** `codeowners-stale` and `codeowners-order` (moving the section to the top) are safe tidy fixes (spec 0023); the warnings are decisions.

## Checks Megamono can't do offline

Whether a handle or team exists, and whether it has write access, can only be checked through GitHub's API. CI may run an optional `megamono:check --codeowners-online` with a token. Locally, Megamono checks syntax only. GitHub itself flags unknown owners in the CODEOWNERS view.

## Open decisions

| ID  | Question                                                                                         | Default                             |
| --- | ------------------------------------------------------------------------------------------------ | ----------------------------------- |
| C1  | Generate GitLab's `[Section]` format as well?                                                    | Not in v1. GitHub's format only.    |
| C2  | Should accepted decisions (`docs/decisions/`) default to `default` owners rather than per scope? | Yes. Decisions usually span scopes. |

## Acceptance criteria

- **Generation:**
  - a fixture with three scopes and an owners map produces the section above, ordered as described;
  - lines outside the section are unchanged, and a hand-written line below the section wins for its path in GitHub's evaluation;
  - running sync twice gives no diff.
- **Freshness:** adding a project with a generator updates the section in the same change. Adding one by hand produces `codeowners-stale`, which tidy fixes.
- **Findings:**
  - a scope with no owner gives `scope-without-owner`;
  - a hand-written override gives `codeowners-overlap`, as information;
  - a section moved below hand-written lines gives `codeowners-order`, which tidy fixes.
- **Layouts:** both `nested` and `flat` docs layouts produce the right docs lines.
- **No owners key:** a repo without `owners` gets no section and no findings.

## External references

- <https://docs.github.com/en/repositories/managing-your-repositorys-settings-and-features/customizing-your-repository/about-code-owners>
