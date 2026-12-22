---
id: spec-megamono-0029
type: spec
status: accepted
visibility: internal
projects: [megamono]
topics: [dependencies, health, release]
summary: Adds megamono upgrade, which surveys available updates across npm, Nx, Cargo, SwiftPM, Composer, Go and uv with each tool's own report, plans them by policy, and applies one ecosystem at a time with affected checks.
date: 2026-12-04
supersedes: null
references:
  [
    spec-megamono-0008,
    spec-megamono-0021,
    spec-megamono-0022,
    spec-megamono-0023,
    spec-megamono-0025,
  ]
external_references: []
---

# 29 — Upgrades across languages (`megamono upgrade`)

## Premise

A Megamono repo can hold npm, Cargo, SwiftPM, Composer, Go and uv dependencies in one place. Each ecosystem has its own update command, its own lockfile and its own idea of "safe".

- **What exists today:** health's dependency-alignment check finds one dependency at different versions across projects within an ecosystem. Nothing helps actually upgrade.
- **What people do instead:**
  - run six tools by hand;
  - or let Dependabot or Renovate open dozens of separate pull requests that each pass CI alone;
  - or both.

`megamono upgrade` gives one survey, one plan and one way to apply it. It uses each ecosystem's own report command, and checks each step against the project graph.

### Non-goals

- **No replacement for Renovate or Dependabot.** If one is configured, `upgrade` defaults to report-only for the ecosystems it covers (see "Coexistence").
- **No majors without you.** Major versions are always decisions, with the changelog linked.
- **No editing source code** to fix breaking changes. That's what Nx migrations and the maintainers' upgrade guides are for.

## Interface

```
megamono upgrade [--ecosystems=npm,nx,cargo,swift,composer,go,uv] [--level=patch|minor] [--yes] [--json]
```

- **Default:** survey and plan only. It needs network access to the registries, and says so up front.
- **`--yes`:** applies the plan one ecosystem at a time, as described below.
- **`--level`:** caps automatic updates. Defaults to the policy in `megamono.json`, or `minor` if there isn't one.

## Survey

Each ecosystem is surveyed with its own tool. The command is shown in the plan, so you can run it yourself.

| Ecosystem                           | Report                                                                                                                                                                                            | Applies with                                                           |
| ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------- |
| npm packages, with pnpm, npm or Bun | `pnpm outdated --format json`, `npm outdated --json` or `bun outdated`                                                                                                                            | `pnpm update`, `npm update` or `bun update`, within the planned ranges |
| npm packages, with Yarn             | Yarn 2 and later has no `outdated` command, so versions come from `yarn npm info <package> --json`, compared with the lockfile. Yarn 1 uses `yarn outdated --json`. Both confirmed by the fixture | `yarn up <package>@<range>`, or `yarn upgrade` on Yarn 1               |
| Nx and `@megamono/*`                | The installed version against the latest on the release channel                                                                                                                                   | `nx migrate <version>`, then `nx migrate --run-migrations`             |
| Cargo                               | `cargo update --dry-run` for lockfile-compatible updates; newer versions outside the declared requirements are listed as majors                                                                   | `cargo update`                                                         |
| SwiftPM                             | `swift package update --dry-run` (confirmed per toolchain by the fixture)                                                                                                                         | `swift package update`                                                 |
| Composer                            | `composer outdated --direct --format=json`                                                                                                                                                        | `composer update <packages> --with-dependencies`                       |
| Go                                  | `go list -m -u -json all`                                                                                                                                                                         | `go get <module>@<version>`, then `go mod tidy`                        |
| uv                                  | `uv tree --outdated` (confirmed by the fixture)                                                                                                                                                   | `uv lock --upgrade-package <name>`, then `uv sync --locked`            |

Nx-family packages always go through `nx migrate`, never a plain npm update, so their code migrations run.

## Plan

Updates are grouped as:

1. **Safe:** within `--level` and within declared ranges, needing only a lockfile change. Applied with `--yes`.
2. **Alignment:** brings projects on different versions of one dependency onto the same version. Applied with `--yes` when every project's range allows it; otherwise a decision. It reuses health's dependency-alignment data.
3. **Decisions:** majors, changes to declared ranges, ignored packages and anything blocked by a peer dependency. Each lists the changelog or release notes URL from the registry.

A policy is optional:

```json
{
  "upgrades": {
    "level": "minor",
    "ignore": ["react-native"],
    "groups": { "nx": ["nx", "@nx/*", "@megamono/*"] }
  }
}
```

## Applying

With `--yes`, one ecosystem at a time, in the order nx, npm, cargo, swift, composer, go, uv:

1. **Update:** run the ecosystem's apply command for that ecosystem's safe and alignment updates.
2. **Check:** run `nx affected -t lint typecheck test build` against the change.
3. **On success:** commit, so each ecosystem's update is its own commit in one branch.
4. **On failure:** revert that ecosystem's change, record the failing projects in the plan, and continue with the next ecosystem.

The run ends with a summary: what was applied, what was reverted and why, and the decisions left.

## Coexistence

- **Renovate or Dependabot configured:** `upgrade` reports those ecosystems but doesn't apply them unless `--force-ecosystem=<name>` is given, so two bots don't fight over one lockfile.
- **Health:** the weekly report gains "Updates available: N safe, M decisions", with the command to run.

## Open decisions

| ID  | Question                                                                 | Default                                                                                  |
| --- | ------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------- |
| U1  | Should a scheduled workflow run `upgrade --yes` and open a pull request? | Not in v1. Same reasoning as tidy (T3).                                                  |
| U2  | Should alignment updates count as safe when ranges allow them?           | Yes                                                                                      |
| U3  | Should `--level` default to `minor` or `patch`?                          | `minor` for npm and uv; `patch` for Cargo pre-1.0 crates, where minor versions can break |

## Acceptance criteria

- **Package managers:** the npm survey and apply steps pass on pnpm, npm, Yarn and Bun fixtures.
- **Survey:** on a fixture with each ecosystem, the plan lists safe, alignment and decision updates correctly, and shows the report command used for each ecosystem.
- **Applying:**
  - `--yes` applies one ecosystem at a time, with one commit each;
  - a deliberately breaking update in one ecosystem is reverted while the others are kept;
  - majors are never applied.
- **Nx:** Nx-family packages are upgraded through `nx migrate`, and their migrations run.
- **Coexistence:** with Renovate configured for npm, npm is report-only unless forced.
- **Network:** with networking disabled, the survey fails clearly per ecosystem, and changes nothing.

## External references

- <https://doc.rust-lang.org/cargo/commands/cargo-update.html>
- <https://docs.astral.sh/uv/concepts/projects/dependencies/>
