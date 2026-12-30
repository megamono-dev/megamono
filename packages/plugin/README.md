# `@megamono/plugin`

Megamono keeps Nx monorepos organized for people and agents, with a clear place for every app, library and decision. Free and MIT licensed.

This is the part of Megamono that lives in your repo. It creates apps and libraries, and checks that everything stays in its place.

## When to use it

Install it in a repo that uses [Nx](https://nx.dev), a tool that runs builds and tests across many projects. It's a development dependency of the whole repo, so your apps don't need it when they run.

- **For a guided setup,** use [`@megamono/cli`](https://megamono.com/docs/cli). Its `megamono` command runs the generators and checks in this package for you.
- **For a new repo,** use [`create-megamono`](https://megamono.com/docs/cli/create-megamono). It installs this package.
- **For Swift, Rust, PHP, Cloudflare Workers, browser extensions or Render,** add [a platform plugin](https://megamono.com/docs/platforms). Each one also works without this package.

## Get started

Run these on a new branch with nothing uncommitted. They use npm, so use your repo's own package manager if it's another one:

```sh
npm install --save-dev @megamono/plugin
git add package.json package-lock.json
git commit -m "Add Megamono"
npm exec -- nx g @megamono/plugin:workspace-init --survey
npm exec -- nx g @megamono/plugin:workspace-init --profile=pilot --dry-run
```

The survey lists what's in your repo, and the dry run shows a small first step: lint rules, health checks and finding the projects on each platform. Neither changes your code. If Megamono can't tell which platform an app is for, the dry run asks. In a script it stops and names the app, so add one such as `--defaultPlatform=node`, here and in the next command.

To apply the plan and check the result:

```sh
npm exec -- nx g @megamono/plugin:workspace-init --profile=pilot --yes
npm exec -- nx run megamono:check
```

**If it stops because `nx.json` changed,** that's Nx's own setting for usage data, which it can save there the first time you use Nx in a terminal. Commit the file and run the command again.

## What it adds to your repo

You choose the parts, with a profile such as `pilot` or by name with `--only`. All of it is plain files that you can read and edit.

| Part        | What you get                                                                                                                        |
| ----------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| `lint`      | Import rules, so that a library can't use code it shouldn't                                                                         |
| `health`    | A report on mismatched versions, old plans and libraries nothing uses, and a scheduled workflow that opens an issue about them      |
| `inference` | The [platform plugins](https://megamono.com/docs/platforms) that find your Swift, Rust and other projects                           |
| `docs`      | A place for [specs, plans and decisions](https://megamono.com/docs/getting-started/documentation)                                   |
| `agents`    | Rules, a map of your repo and notes for projects in `AGENTS.md`, [for coding agents](https://megamono.com/docs/working-with-agents) |
| `skills`    | Instructions for common jobs, such as reviewing a new dependency                                                                    |
| `ci`        | A CI workflow that checks only what a change affects, unless you already have one                                                   |
| `release`   | A workflow for publishing packages. It starts as a dry run                                                                          |

Your settings go in `megamono.json`. Tags (labels for a project's type, area and platform) go on the projects you have. [All the setup options](https://megamono.com/docs/generators/workspace-init) are on the docs site.

If your repo has no `tsconfig.base.json` or `tsconfig.json`, the plan leaves out the import paths for docs. It doesn't add one.

## Create apps, libraries and documents

Each generator shows its plan when you add `--dry-run`:

```sh
npm exec -- nx g @megamono/plugin:app --type=web --dry-run
npm exec -- nx g @megamono/plugin:library --name=shared --dry-run
npm exec -- nx g @megamono/plugin:feature billing --app=acme-api --dry-run
```

| To create                                        | Generators                                                               |
| ------------------------------------------------ | ------------------------------------------------------------------------ |
| An app, a library, or another way into a library | `app`, `library`, `library-entrypoint`                                   |
| A feature library with its spec and plan         | `feature`                                                                |
| A Prisma or Drizzle database                     | `database`                                                               |
| Specs, plans, decisions, research and audits     | `docs-spec`, `docs-plan`, `docs-decision`, `docs-research`, `docs-audit` |
| Content for a blog or a changelog                | `content-lib`, `content-type`                                            |
| A Megamono file or skill of your own             | `workspace-eject`, `skill-eject`                                         |

For example, add a `post` type to an existing `articles` library. You can give the library and type in order or name both options. Nx reserves `--collection` for its own use.

```sh
npm exec -- nx g @megamono/plugin:content-type articles post --dry-run
npm exec -- nx g @megamono/plugin:content-type --contentCollection=articles --name=post --dry-run
```

[Every generator](https://megamono.com/docs/generators) has a page with its options.

## Check your repo

| Command                               | What it does                                                             |
| ------------------------------------- | ------------------------------------------------------------------------ |
| `nx run megamono:check`               | Checks tags, imports, docs and where packages come from. Fails on errors |
| `nx run megamono:check --ci`          | The same, as strict as it is in CI                                       |
| `nx run megamono:health`              | Writes a report to `.megamono/health.json`. It's advice                  |
| `nx g @megamono/plugin:tidy`          | Shows a fix for each finding. `--yes` applies the safe ones              |
| `nx run megamono:agents`              | Updates the rules, the map and the project notes for agents              |
| `nx run megamono:verify-dependencies` | Checks Node, the package manager and the tools your scripts use          |
| `nx run megamono:verify-runtime`      | Checks that a built app declares its packages. Add `--targetProject`     |
| `nx run megamono:verify-container`    | Reads a Dockerfile. Add `--dockerfile`. It only builds with `--smoke`    |
| `nx run megamono-docs:validate`       | Checks your documents and their links                                    |

Put `npm exec --` in front of each one. With the `docs` part, health is `megamono-docs:health`. [Every action](https://megamono.com/docs/actions) has a page.

An older repo with many warnings can start with a limit for each kind, and lower it over time. [Adopt gradually](https://megamono.com/docs/getting-started/governance) shows how, and has the lint rules.

## Upgrade

Start from a clean branch. `nx migrate` moves every `@megamono` package in the
root `package.json` to the same version, and the migrations then update the files
Megamono manages.

```sh
npm exec -- nx migrate @megamono/plugin@latest
npm install
npm exec -- nx migrate --run-migrations
npm install
npm exec -- nx run megamono:check
```

Files and sections you edited stay as they are, and so do your projects and
`megamono.json`. For each edited one, the migration prints how to make it yours or
how to get the new version. When one of your projects needs a change, it names the
file and what to change. Read the diff, delete `migrations.json`, then commit.

Moving an insecure Node pin to a secure version of the same major is a safe fix,
so the migration does it. Moving to another major stays your choice, so it only
tells you. It never writes through a symbolic link: it names the link and leaves
it to you.

To go back before you commit, undo the upgrade with Git. **This throws away every
uncommitted change,** including your own, so commit or copy what you want to keep
first:

```sh
git restore --staged --worktree .
npm install
```

Then delete `migrations.json` and any other new file from the upgrade that
`git status` lists. [Upgrading](https://megamono.com/docs/getting-started/upgrading)
has every step, and what each release changes.

## Ports

`ports` in `megamono.json` is the only place a generated development port is
recorded. Site, web, API and Worker `serve` targets (and `dev`, where the app
has one) read `ports.<name>` at startup, and a `PORT` environment variable wins
over it. The generated Playwright config and API e2e setup resolve the port in
the same order, and use the port the app was created with when there's no
`megamono.json`. The API's `serve` target uses `@megamono/plugin:serve-node`, which
sets `PORT` and runs `@nx/js:node` with the target's other options; a deployed API
never reads `megamono.json`. The browser and API tests stop the server that they
start. On Nx 23 and later, they never stop another one. The Worker runs
Wrangler through `scripts/dev-server.cjs`; pass a Wrangler environment as
`nx dev <project> --args=--env=staging` to keep the port, because the inferred
per-environment configurations call `wrangler dev` directly. Applications
generated by earlier releases are not rewritten.

## Build scripts on pnpm 11

pnpm 11 stops an install with `ERR_PNPM_IGNORED_BUILDS` when a new package has a
build script that you haven't allowed or denied. Megamono never decides that for
you. Two commands bring such a package:

- `pnpm add -w --save-dev @megamono/plugin` brings `esbuild`.
- `megamono add app worker` brings `workerd`.

Before you run one, add its package to `pnpm-workspace.yaml` with `true` to allow the
script or `false` to deny it, and commit that. Both commands work with the scripts denied:

```yaml
allowBuilds:
  esbuild: false
  workerd: false
```

If the install already stopped, set the values and run `pnpm install`.

## Learn more

- [Bring in a repo you have, step by step](https://megamono.com/docs/getting-started/adoption)
- [Where things go in a Megamono repo](https://megamono.com/docs/getting-started/repository-structure)
- [Requirements](https://megamono.com/docs/getting-started/requirements)
- [New to Nx or monorepos? Start with the basics](https://megamono.com/docs/getting-started/new-to-nx)
- [Remove Megamono](https://megamono.com/docs/removing-megamono)
- [Report an issue](https://github.com/megamono-dev/megamono/issues)

Megamono works without an account. [Playstack](https://megamono.com/docs/getting-started/playstack) packages are optional.

MIT licensed. See [LICENSE](./LICENSE).
