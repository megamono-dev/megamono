---
id: 'plan-megamono-20261222-laravel-rust'
type: 'plan'
status: 'backlog'
visibility: 'internal'
projects: ['megamono']
topics: ['plans', 'generators', 'integrations', 'cargo', 'agents']
summary: 'The step for spec 0021: Laravel Rust apps in @megamono/nx-laravel, over @megamono/nx-cargo, with an experimental compatibility lane.'
date: '2026-12-22'
supersedes: null
references: ['spec-megamono-0021', 'spec-megamono-0020']
external_references: []
---

# Laravel Rust

## Outcome

`@megamono/nx-laravel` can create, find and run Laravel Rust apps, using `@megamono/nx-cargo` for the Rust side. It ships as experimental while Laravel Rust is in beta. This plan builds `spec-megamono-0021`.

## Work

Each step is one ticket and one pull request. When a ticket lands, run the `plan-sync` skill and tick only that ticket's step.

- [ ] **MM-091 · Laravel Rust.** Detection, the Laravel targets, the `--flavor=rust` generator and staged setup, the `laravel-rust-*` findings, the `fixtures/laravel-rust/` lane with a pinned `laravel` CLI, and the amendment to `spec-megamono-0020` that makes an app's own skills project-scoped. The Laravel plugin page gains a Laravel Rust section marked experimental.

## Verification

- Every item under "Acceptance criteria" in `spec-megamono-0021` passes.
- The experimental lane runs on every release and doesn't block it.
- Existing PHP Laravel fixtures produce the same graph and targets as before.
