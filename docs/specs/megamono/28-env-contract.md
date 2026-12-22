---
id: spec-megamono-0028
type: spec
status: accepted
visibility: internal
projects: [megamono]
topics: [architecture, lint, integrations]
summary: Adds a per-project env contract that declares environment variable names, generates .env.example from it, and checks code, examples and local env files against it by name only, never reading out values.
date: 2026-12-04
supersedes: null
references:
  [
    spec-megamono-0006,
    spec-megamono-0014,
    spec-megamono-0020,
    spec-megamono-0023,
  ]
external_references: []
---

# 28 — Env contract

## Premise

Every app in a Megamono repo reads environment variables, in a different way per language:

- `process.env` in Node and Next.js;
- `env()` in Laravel;
- `std::env::var` in Rust, `os.Getenv` in Go, `os.environ` in Python.

What each app needs is written down nowhere, or in a `.env.example` that drifts. So the most common local failure in a multi-app repo is a missing variable, found at runtime, often by someone who didn't write the app.

This spec gives each project a contract listing the variable **names** it needs, and checks everything against it:

- the code that reads variables;
- the committed example;
- your local env files.

It never needs a value, and never prints one.

### Non-goals

- **No secret storage or syncing.** Megamono doesn't read from or write to Vercel, Laravel Cloud, 1Password or any secret manager. A later spec can add read-only name checks against one.
- **No runtime validation library.** Apps keep their own (Zod, Laravel's config, `envy`). The contract describes, it doesn't load.
- **No values in output, ever.** Not in logs, plans, JSON or findings.

## The contract

`env.contract.json` at the project root:

```json
{
  "$schema": "../../node_modules/@megamono/plugin/schemas/env-contract.schema.json",
  "files": [".env.local"],
  "variables": {
    "DATABASE_URL": {
      "required": true,
      "secret": true,
      "description": "Postgres connection string"
    },
    "NEXT_PUBLIC_SITE_URL": {
      "required": true,
      "public": true,
      "stage": ["build", "runtime"],
      "example": "http://localhost:44794"
    },
    "SENTRY_DSN": { "required": false, "secret": true }
  }
}
```

| Field      | Meaning                                                                                                                                            |
| ---------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| `files`    | Local env files this project reads, in precedence order. Defaults per platform: `.env.local` then `.env` for web, `.env` for Laravel, Rust and Go. |
| `required` | Must be present and non-empty for the app to start                                                                                                 |
| `secret`   | Never given an example value; written to `.env.example` as an empty name                                                                           |
| `public`   | Exposed to the browser. Must carry the platform's public prefix.                                                                                   |
| `stage`    | `build`, `runtime` or both. Defaults to `runtime`.                                                                                                 |
| `example`  | A non-secret example value for `.env.example`                                                                                                      |

It's language-neutral and lives beside the code it describes, so it moves with the project.

## What uses it

### `.env.example`

A managed section (`env.example`) in each project's `.env.example`, between `# megamono env start` and `# megamono env end`:

- one line per variable;
- the `description` as a comment above it;
- `example` values for non-secrets, and empty values for secrets.

Lines outside the section are left alone.

### Checks (`megamono:check`)

| Finding                | Severity    | Meaning                                                                                                           |
| ---------------------- | ----------- | ----------------------------------------------------------------------------------------------------------------- |
| `env-undeclared`       | Warning     | Code reads a name the contract doesn't list                                                                       |
| `env-unused`           | Information | The contract lists a name no code reads                                                                           |
| `env-example-stale`    | Warning     | The managed `.env.example` section differs from the contract. A safe tidy fix.                                    |
| `env-public-secret`    | Error       | A `secret` variable carries a public prefix (`NEXT_PUBLIC_`, `VITE_`, `EXPO_PUBLIC_`), or a `public` one lacks it |
| `env-contract-missing` | Information | An app reads variables but has no contract. Survey offers to create one from what the code reads.                 |

**Reading code:** names are found with a static scan for literal names only, one pattern set per platform:

- `process.env.X`, `process.env['X']` and `import.meta.env.X`;
- `env('X')` and `getenv('X')`;
- `std::env::var("X")` and `env!("X")`;
- `os.Getenv("X")` and `os.LookupEnv("X")`;
- `os.environ["X"]` and `os.getenv("X")`;
- `ProcessInfo.processInfo.environment["X"]`.

Dynamic names are ignored, never guessed. Framework-injected names (`NODE_ENV`, `PORT`, `APP_ENV`) are on an allowlist.

### Local check

```
megamono env check [project]
```

- **What it reads:** the contract's `files` from your machine, parsing **names only**. It reports required names that are missing or empty, and names in your files that no contract lists, which are often typos.
- **Output:** never prints a value, a value's length or a hash of a value. It runs entirely locally.
- **Where it shows up:** A runner such as Springbar can call the same check before starting a project, then ask for exactly the missing names.

## Generators

- App generators write a starter contract with the variables their template reads. For example, the Laravel flavors get `APP_KEY` and `DATABASE_URL`; a Nest API gets `DATABASE_URL` when a database is attached.
- `add database` adds its connection variable to the contract of the project it attaches to.

## Agents

The project note (spec 0020) lists the contract's variable names and says to add a name to the contract whenever code starts reading one. Agents never see or write values.

## Open decisions

| ID  | Question                                                                | Default                                                                                 |
| --- | ----------------------------------------------------------------------- | --------------------------------------------------------------------------------------- |
| V1  | Should `env-undeclared` be an error in CI?                              | A warning in v1. It becomes an error after a release of real-world false-positive data. |
| V2  | Should contracts be allowed at the scope level, shared by several apps? | No. Per project only. Shared names are repeated, which keeps each app's needs explicit. |

## Acceptance criteria

- **Fixture checks:** on a fixture with a Next.js app, a Nest API, a Laravel app and a Rust service:
  - every literal read is found;
  - an undeclared name warns;
  - a `NEXT_PUBLIC_` secret fails;
  - a stale `.env.example` section is fixed by tidy, leaving lines outside it unchanged.
- **Local check:** `megamono env check` reports a missing required name, using a `.env.local` that contains the other values. The output contains no value (the test asserts the values' bytes never appear on stdout or stderr), and it makes no network call.
- **Generators:** they write contracts that pass their own checks.
- **Opt-in:** a repo with no contracts gets only `env-contract-missing` information, and no errors.
