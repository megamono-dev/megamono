# `@megamono/cli`

Megamono keeps Nx monorepos organized for people and agents, with a clear place for every app, library and decision. Free and MIT licensed.

This package gives you the `megamono` command, which surveys the repo you have, adds apps and libraries, and runs health checks.

## When to use it

Use it when you already have a repo that uses [Nx](https://nx.dev), a tool that runs builds and tests across many projects. The survey shows what Megamono would do there before anything changes.

| You want to                                         | Use                                                                  |
| --------------------------------------------------- | -------------------------------------------------------------------- |
| Start a new repo                                    | [`create-megamono`](https://megamono.com/docs/cli/create-megamono)   |
| Set up or look after a repo you have                | `@megamono/cli`, this package                                        |
| Run the same generators and checks through Nx alone | [`@megamono/plugin`](https://www.npmjs.com/package/@megamono/plugin) |
| Bring in Swift, Rust, PHP, Workers or extensions    | [A platform plugin](https://megamono.com/docs/platforms)             |

It needs Node 22 or later. Most commands also run on Node 18.18 to 21, with a warning, because those versions no longer get security fixes.

## Get started

Install the command, then run a survey from the root of your repo:

```sh
npm install -g @megamono/cli
cd my-repo
megamono adopt
```

Options with more than one word accept dashes or camelCase. The examples and `--help` use dashes.

The survey lists your projects, tools and docs, and what Megamono could add. It changes nothing in your repo.

If Megamono's plugin isn't in your repo yet, the survey downloads a copy to a temporary folder, and removes it afterwards.

## Set up your repo

Making changes needs the plugin in your repo, and a branch with nothing uncommitted. The examples use npm. Use the package manager your repo already has.

```sh
git switch -c add-megamono
npm install --save-dev @megamono/plugin
git add package.json package-lock.json
git commit -m "Add Megamono"
megamono adopt --profile=pilot --dry-run
```

The `pilot` profile is a small first step: lint rules, health checks and finding the projects on each platform. Your CI and release workflows stay as they are. If Megamono can't tell which platform an app is for, it asks. In a script it stops and names the app, so add one such as `--default-platform=node` to both `adopt` commands.

Read the plan, then apply it and check the result:

```sh
megamono adopt --profile=pilot --write --yes
megamono health --profile=development
```

Read the diff and run your own tests before you commit.

- **If it stops because `nx.json` changed,** that's Nx's own setting for usage data, which it can save there the first time you use Nx in a terminal. Commit the file and run the command again.
- **Yarn** doesn't add the packages that the plugin needs next to it. Megamono names any that are missing, with the command that adds them.
- **No `package.json`?** Run `npm init -y` and `npm install --save-dev nx` first.
- **On pnpm 11,** an install can stop at a package's build script. The [plugin's README](https://www.npmjs.com/package/@megamono/plugin#build-scripts-on-pnpm-11) says what to do.

## Everyday commands

| To                                                   | Run                                                     |
| ---------------------------------------------------- | ------------------------------------------------------- |
| See what an app would add                            | `megamono add app web --dry-run`                        |
| See what a shared library would add                  | `megamono add library shared --dry-run`                 |
| See what a feature, its spec and its plan would add  | `megamono add feature billing --app=acme-api --dry-run` |
| Check your repo                                      | `megamono health`                                       |
| See how to fix what the checks find                  | `megamono tidy`                                         |
| See what this machine is missing                     | `megamono doctor`                                       |
| Learn what a project is and what uses it             | `megamono explain acme-api`                             |
| Make a Git worktree that's ready to work in          | `megamono worktree add feat/search`                     |
| See where Nx's cache is and how big it is            | `megamono cache status`                                 |
| See which Megamono packages are installed            | `megamono diagnostics packages`                         |
| Check that a built app declares the packages it uses | `megamono verify runtime acme-api`                      |
| Make a report you can share, without paths or tokens | `megamono feedback --json`                              |

Put your own project name in place of `acme-api`.

Every command has its own help, with each option and exit code:

```sh
megamono add app --help
megamono help tidy
```

## What changes your repo

- **These only read:** `adopt` without `--write`, `doctor`, `explain`, `diagnostics`, `cache status`, `cache verify` and `worktree list`.
- **`health`** runs the checks and saves a report in `.megamono/health.json`. It fixes nothing.
- **These show a plan, and need `--yes` to go ahead:** `add library`, `add springbar`, `tidy`, `worktree remove`, `worktree prune` and `cache prune`. `add integration` stops without `--yes`, so look at its plan with `--dry-run` first.
- **These show a plan and ask:** `init`, `adopt --write`, `add database`, and `add` with a part such as `docs` or `ci`.
- **`add app` asks before it shows the whole plan.** Use `--dry-run` to see it first.
- **These don't ask:** `add feature`, `worktree add` and `worktree setup`. `add feature` has `--dry-run`. `generate` runs any of the plugin's generators, so it depends on the one you choose.

To write anything, `add app`, `add library`, `add feature`, `add database`, `add integration` and `add springbar` need a branch other than your default one, with nothing uncommitted.

`add app`, `add library` and `add feature` first install the Nx plugins they need, if your repo doesn't have them. `--dry-run` lists those with their versions. If your repo already declares a plugin that isn't installed, restore your dependencies before adding a library or feature.

If adding something fails partway, the command says which step finished, where to look for new files and how to try again.

## Use it in scripts and with agents

Add `--json` to `doctor`, `explain`, `tidy`, `health`, `worktree` or `cache`, and the report is the only thing on stdout. The formats can gain optional fields, so ignore the ones you don't know. There's a JSON schema for each one except `health`: `worktree` and the help below have theirs in this package's `schemas` folder, and the others are in the one of `@megamono/plugin`.

```sh
megamono health --profile=ci --json
megamono adopt --survey --format=json
```

Any command's help comes as JSON too, with its arguments, options, defaults and exit codes:

```sh
megamono --help --json
megamono tidy --help --json
```

`npm exec` takes `--help` and `--json` for itself, so put `--` first: `npm exec -- megamono tidy --help --json`. Yarn 1 prints lines of its own, so pass it `-s`: `yarn -s megamono tidy --help --json`.

## Optional services

Everything above works without an account, and without any of these:

- **A hosted Megamono account.** The public hosted service hasn't launched. `megamono auth`, `megamono account` and `megamono feedback --submit` only work with a compatible service that you've set up. They also need Node 22 or later and the `@playstack/client-auth` package. [Signing in](https://megamono.com/docs/cli/auth) has the settings.
- **Playstack,** a set of packages for things like sign-in and rate limiting. If you use it, `megamono add integration` connects its packages to your apps. [Integrate Playstack](https://megamono.com/docs/getting-started/playstack) has the steps.
- **Springbar,** a Mac app that runs your local services. If you have it, `megamono add springbar` shows the setup it would make. [The `init` page](https://megamono.com/docs/cli/init) has the options.

## Learn more

- [All CLI commands](https://megamono.com/docs/cli)
- [Bring in a repo you have, step by step](https://megamono.com/docs/getting-started/adoption)
- [Generators for apps, libraries and docs](https://megamono.com/docs/generators)
- [Requirements](https://megamono.com/docs/getting-started/requirements)
- [New to Nx or monorepos? Start with the basics](https://megamono.com/docs/getting-started/new-to-nx)
- [Report an issue](https://github.com/megamono-dev/megamono/issues)

MIT licensed. See [LICENSE](./LICENSE).
