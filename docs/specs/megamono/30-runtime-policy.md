---
id: spec-megamono-0030
type: spec
status: accepted
visibility: internal
projects: [megamono]
topics: [bootstrap, dependencies, release, health]
summary: Replaces Megamono's capped Node and package-manager ranges with a minimum and no maximum, plus shipped security data that warns on vulnerable or end-of-life Node, errors on pinned bad versions in CI, and never lets Megamono move a repo onto one.
date: 2026-12-04
supersedes: null
references:
  [
    spec-megamono-0000,
    spec-megamono-0002,
    spec-megamono-0014,
    spec-megamono-0018,
    spec-megamono-0023,
    spec-megamono-0029,
  ]
external_references: []
---

# 30 — Runtime policy: open-ended Node, with security data

Target release: 0.1.0, with the other "works in the repo you already have" changes.

## Premise

Megamono's Node checks are strict in the wrong direction. Read on Dec 21, 2026 from `megamono-dev/megamono`; `next-2` is the newest branch, and `main` doesn't have its changes yet:

| Where                                                                                                         | `main`                                           | `next-2`                                                                                                      |
| ------------------------------------------------------------------------------------------------------------- | ------------------------------------------------ | ------------------------------------------------------------------------------------------------------------- |
| New workspaces (`compatibility.json` `toolchains.node`, written to the root `engines`)                        | `>=24 <25`                                       | `>=24 <25 \|\| >=26 <27`                                                                                      |
| New workspace pin (`runtimePins.node`, written to `.nvmrc`)                                                   | `24.22.1`                                        | `24.22.1`                                                                                                     |
| Adoption (`adoptionToolchains.node`, read by the init preflight and the CLI's adoption check)                 | `>=18.18 <25`                                    | `>=18.18 <25 \|\| >=26 <27`                                                                                   |
| Every published package's `engines.node`                                                                      | `>=18.18 <25`                                    | `>=18.18 <25 \|\| >=26 <27` (22 and up for the Laravel and NativePHP plugins; 24 or 26 for `create-megamono`) |
| Package managers (`maximumMajorExclusive`, and `toolchains` and `adoptionToolchains` in `compatibility.json`) | pnpm and npm below 12, Yarn below 5, Bun below 2 | The same                                                                                                      |

Against Node's own schedule (endoflife.date, updated Dec 2, 2026):

- **Node 26** has been the active LTS since October 2026. `next-2` had to be patched to accept it, and still refuses 27.
- **Node 18 and 20** are past end of life, and adoption accepts them with no warning.

Every new Node major means a Megamono patch before anyone can upgrade, while unsupported runtimes pass. Node is historically very backward compatible. The upper bound buys almost nothing, and the floor isn't tied to security at all.

Node's schedule is also changing:

- **From 27.x:** one major a year in April, and every release becomes LTS.
- **Node 26** is the last release under the old model.

A policy based on support status rather than version numbers survives that change unchanged.

## Policy

Four rules, all driven by data shipped in the package.

1. **A minimum, no maximum.** The minimum is the oldest Node line still in security support, so `>=22` as of today. There is no upper bound anywhere: not in `compatibility.json`, not in generated `engines`, not in published packages, not in code.
2. **Newer than tested is information, not an error.** A major above `testedThrough` gets one line: "Node 27 is newer than Megamono has tested (26). Report problems at …". Nothing refuses to run.
3. **Known-bad versions are flagged:**
   - **Vulnerable:** below the minimum secure patch for its line, for example 24.22.0 when the line's `minimumSecure` is newer.
   - **End of life:** a line past its EOL date.
   - **Denied:** a specific version or range on the deny list, with a reason (a security advisory or a broken release).
4. **Megamono never moves you onto a bad version.** Generators, `--toolchainNode`, `--toolchainPin` and `megamono upgrade` (spec 0029) refuse to write a vulnerable, end-of-life or denied version into `.nvmrc`, `.node-version`, `engines` or any other pin. Each names the nearest safe version instead.

### Severity

| Situation                                                               | Locally                                                       | `megamono:check --ci`, and the `ci` and `release` health profiles |
| ----------------------------------------------------------------------- | ------------------------------------------------------------- | ----------------------------------------------------------------- |
| Running Node below the minimum, but 18.18 or later, in an existing repo | Warning, naming the recommended version                       | Error                                                             |
| Creating a workspace on Node below the minimum                          | Error, naming the recommended version                         | Error                                                             |
| Running Node below 18.18                                                | Error. Megamono's own code doesn't run there.                 | Error                                                             |
| Running Node newer than tested                                          | Information                                                   | Information                                                       |
| Running a vulnerable or end-of-life version                             | Warning, naming the safe version                              | Error                                                             |
| Running a denied version                                                | Error                                                         | Error                                                             |
| The repo's pin is vulnerable, end-of-life or denied                     | Warning                                                       | Error: `node-pin-insecure`                                        |
| No pin at all                                                           | Information, suggesting `.nvmrc` with the recommended version | Information                                                       |

**Pins** Megamono reads:

- `.nvmrc` and `.node-version`;
- an exact `engines.node`;
- `volta.node`;
- `.tool-versions` (asdf, mise);
- `mise.toml`.

**Ranges** in `engines.node` are checked for their lowest allowed version. A range that admits a denied version is a warning, never an error.

**Adoption on an end-of-life Node:** an existing repo on Node 20 can still adopt Megamono locally with a warning. CI then flags it until the pin moves. That keeps adoption open while making the risk visible.

## The data

`compatibility.json` gains a `runtimePolicy` block, replacing the capped ranges:

```json
{
  "runtimePolicy": {
    "node": {
      "dataAsOf": "2026-12-04",
      "minimum": "22.0.0",
      "testedThrough": 26,
      "recommended": "26.14.0",
      "lines": {
        "22": { "eol": "2027-04-30", "minimumSecure": "22.23.4" },
        "24": { "eol": "2028-04-30", "minimumSecure": "24.22.1" },
        "26": { "eol": "2029-04-30", "minimumSecure": "26.12.1" }
      },
      "deny": [
        {
          "range": "<18.18",
          "reason": "Megamono doesn't run on it",
          "severity": "error"
        }
      ]
    },
    "packageManagers": {
      "pnpm": { "minimum": "8.0.0", "testedThrough": 11, "deny": [] },
      "npm": { "minimum": "9.0.0", "testedThrough": 11, "deny": [] },
      "yarn": { "minimum": "1.22.0", "testedThrough": 4, "deny": [] },
      "bun": { "minimum": "1.1.0", "testedThrough": 1, "deny": [] }
    }
  }
}
```

The values above are from:

- Node's October 21, 2026 security releases, which fixed high-severity issues in 22.23.4, 24.22.1 and 26.12.1;
- the release schedule on endoflife.date.

`recommended` is the newest 26.x patch at the time of writing. The release process refreshes all of them.

**Keeping it current:**

- **A scheduled workflow in `megamono-dev/megamono`** reads Node's public release index, using its `version`, `lts` and `security` fields, the release schedule, and Node's published security advisories. The advisories matter because the index can miss a fix: it gives `security: false` for 26.15.1, which fixed the critical CVE-2026-143945. The workflow never lowers a `minimumSecure` that's already in the file. When there's a new security release or an EOL date passes, it opens a data-only pull request that updates `runtimePolicy`. Merging it publishes a patch release. No code changes are needed to block a version.
- **Offline by default:** Megamono never fetches this data at runtime. Every finding states `dataAsOf`, so an old package is visibly old.
- **Opt-in refresh:** `megamono:check --refresh-runtime-data` reads the latest policy file from the release channel, for CI that wants it.

## Package managers

The same shape applies to every package manager Megamono supports: pnpm, npm, Yarn and Bun.

- **Minimums:** kept.
- **Upper bounds:** `maximumMajorExclusive` is removed. A major above `testedThrough` is information.
- **Deny list:** a known incompatibility, such as a lockfile format Megamono can't read, goes on the deny list with a reason.

Package-manager majors break more often than Node majors, so the compatibility lane (below) tests the newest major on every release.

## Code changes

- **Two separate checks,** the init preflight's and the CLI's adoption check, both throw when Node is outside `ADOPTION_NODE_RANGE`. One shared `runtimePolicyIssue(state, policy)` replaces them and returns findings by severity.
- **Published packages' `engines.node`** becomes `>=22`, the minimum, with no upper bound. The same rule applies to pnpm and npm.
- **Generated workspaces** get `engines.node: ">=22"`, and `.nvmrc` with `recommended`.
- **Playstack's separate Node check** reads the same data instead of its own threshold.

## Tidy and upgrade

- **`node-pin-insecure`** within the same line, for example 24.22.0 to the line's `minimumSecure`, is a safe tidy fix (spec 0023). It updates the pin files only.
- **Moving to another line** (an EOL line to the recommended one) is a decision.
- **`megamono upgrade`** lists the Node pin like any other dependency, and never proposes a denied, vulnerable or end-of-life version.

## Compatibility lane

CI runs the packed-package fixtures on:

- the minimum line;
- every supported line;
- Node's newest release, including Current, alpha and nightly, as non-blocking.

A failure on a newer Node opens an issue, never a version cap.

## Open decisions

| ID  | Question                                                                            | Default                                                                                                                                        |
| --- | ----------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| N1  | Should the minimum be 22, the oldest supported line, or stay at 18.18 for adoption? | 22. Adoption on 18 or 20 is allowed locally with a warning, as described above.                                                                |
| N2  | Should new workspaces pin 26, the active LTS, or 24?                                | 26, once the compatibility lane passes on it                                                                                                   |
| N3  | Should a running vulnerable Node be an error locally, not just in CI?               | No, a warning. Developers update Node on their own schedule; CI is the gate.                                                                   |
| N4  | Should Nx's ranges in `packageCompatibility` lose their upper bounds too?           | No. Nx majors change the plugin API. They stay capped, but become a clear warning with the supported range instead of a refusal during survey. |

## Acceptance criteria

- **Newest Node:** on Node 26 and on the newest Current release, `create-megamono`, `megamono init`, `megamono adopt`, check and health all run, with at most an information line.
- **Below the minimum:** on Node 20, `megamono init` runs with a warning locally and fails under `--ci`; `create-megamono` stops with the reason and the recommended version. On Node 18.17, both stop.
- **Insecure pins:**
  - `.nvmrc` 24.22.0: a warning locally, an error under `--ci` (`node-pin-insecure`), and tidy changes it to the line's `minimumSecure`;
  - `.nvmrc` 20.20.2: a warning locally, and an error under `--ci` as end of life; tidy lists the move to 26 as a decision.
- **Refusals:** `--toolchainNode=24.22.0` and `megamono upgrade` refuse to pin a vulnerable version, and name the safe one.
- **No upper bounds:** no published package has an upper bound in `engines.node`, `engines.pnpm` or `engines.npm`. A test fails the build if one appears.
- **Data-only updates:** the data refresh workflow produces a pull request containing only `compatibility.json` changes when given a new security release in its fixture input.

## External references

- <https://endoflife.date/nodejs>
- <https://nodejs.org/en/blog/announcements/evolving-the-nodejs-release-schedule>
- <https://nodejs.org/ta/blog/vulnerability/october-2026-security-releases>
