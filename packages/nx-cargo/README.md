# `@megamono/nx-cargo`

Megamono keeps Nx monorepos organized for people and agents, with a clear place for every app, library and decision. Free and MIT licensed.

This plugin lets Nx build, test and lint your Rust crates alongside everything else. Cargo keeps working as it does now.

## When to use it

Use it when Rust crates or Tauri apps live in the same repo as your other projects. It finds the crates you already have, and the ones that use each other by path. It doesn't create new ones, and it doesn't replace Cargo.

It needs a repo that uses [Nx](https://nx.dev) 18 or later. Nx is a tool that runs builds and tests across many projects. It works with or without the rest of Megamono. To create a Tauri app, use [`create-megamono`](https://megamono.com/docs/cli/create-megamono) or [`@megamono/cli`](https://megamono.com/docs/cli).

## Get started

You need Cargo, and Clippy for the `lint` task. Install the plugin:

```sh
npm install --save-dev @megamono/nx-cargo
```

Add it to the `plugins` you already have in `nx.json`:

```json
{ "plugins": ["@megamono/nx-cargo"] }
```

Then find your crate in the list, and test it:

```sh
npm exec -- nx show projects
npm exec -- nx run <project>:test
```

## What you get

Each member of a Cargo workspace becomes a project in Nx. These are its tasks (Nx calls them targets):

| Task    | What it runs                                    | Cached                   |
| ------- | ----------------------------------------------- | ------------------------ |
| `build` | `cargo build` for that crate                    | No                       |
| `test`  | `cargo test` for that crate                     | Yes, except with Nx 22.7 |
| `lint`  | Clippy for that crate                           | Yes, except with Nx 22.7 |
| `tauri` | The Tauri build, for an app with a Tauri config | No                       |

If you already have an npm script named `tauri`, set `tauriTargetName` to another name, such as `tauri-build`. Signing, notarizing and packaging a release stay in your own workflow.

`megamono doctor` checks `cargo` and `rustc` for these projects, and prints the command that fixes each problem.

## What's cached

When nothing that a crate's tests depend on has changed, Nx repeats their last pass. A failure always runs again. [What runs them again](https://megamono.com/docs/platforms/rust#what-runs-them-again) has the whole list.

**Turn caching off for tests that use something Nx can't see,** such as a database, the network, the clock or a file that Git ignores. In `nx.json`, put this in place of `"@megamono/nx-cargo"`:

```json
{
  "plugin": "@megamono/nx-cargo",
  "options": { "cacheTest": false }
}
```

A few cases to know about:

- **A remote cache:** people and CI share a pass only when they have the same Rust version, the same `CARGO`, `RUST` and `CLIPPY` variables, and the same Cargo config in their home folders. Even a new token in that config counts, so keep tokens in Cargo's `credentials.toml`.
- **Your own `--args`:** add `--skip-nx-cache` when you pass them.
- **Nx before 19.5:** `targetDefaults` in `nx.json` only reaches a crate that has its own `project.json` or `package.json`. The task's description then says "Maybe cached". To turn caching off for every crate, use the option above.
- **A plugin outside `node_modules`:** `test` and `lint` aren't cached if the path to it has a space or a special character.

To see why a task isn't cached, look for `description` in `npm exec -- nx show project <project> --json`.

## Learn more

- [Rust and Cargo](https://megamono.com/docs/platforms/rust): every option, caching, sharing compiled crates between worktrees, and Tauri
- [Run Cargo from a task of your own](https://megamono.com/docs/actions/cargo-run)
- [Requirements](https://megamono.com/docs/getting-started/requirements)
- [New to Nx or monorepos? Start with the basics](https://megamono.com/docs/getting-started/new-to-nx)
- [Report an issue](https://github.com/megamono-dev/megamono/issues)

MIT licensed. See [LICENSE](./LICENSE).
