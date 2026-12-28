# `@megamono/cli`

Explore, adopt, and maintain an Nx workspace with the `megamono` command.
Megamono connects your applications, libraries, documentation, and checks so
people and agents can work from the same repository structure.

[Documentation](https://megamono.com/docs/cli) ·
[Adoption guide](https://megamono.com/docs/workflows/adoption) ·
[Requirements](https://megamono.com/docs/workflows/requirements)

## When to use this package

Use the CLI when you already have an Nx workspace and want to understand its
structure, adopt Megamono gradually, add projects, or run repository checks.

| Starting point                                    | Choose                                                             |
| ------------------------------------------------- | ------------------------------------------------------------------ |
| Create a new repository                           | [`create-megamono`](https://megamono.com/docs/cli/create-megamono) |
| Explore or adopt an existing workspace            | `@megamono/cli` — this package                                     |
| Call generators and executors directly through Nx | [`@megamono/plugin`](https://megamono.com/docs/generators)         |
| Bring native or deployment tooling into Nx        | [Platform plugins](https://megamono.com/docs/platforms)            |

The CLI is a development tool. Local commands work without a hosted account or
Playstack. The public hosted service has not launched; hosted auth, accounts,
and feedback submission require a separately configured service.

## Get started

Install the CLI, then run a survey from your workspace root:

```sh
npm install --global @megamono/cli
cd my-workspace
megamono adopt
```

The survey reports projects, toolchains, existing workflows, and adoption choices
without changing your repository. If a local plugin is missing, the survey may
download matching tooling into temporary staging.

To apply an adoption plan, first add the matching local plugin. These examples
use npm; keep your repository's existing package manager if it uses another one.
Yarn doesn't add the packages that the plugin needs next to it, so `megamono init`
names any that are missing, with the command that adds them. A repository without
a `package.json` needs one first: run `npm init -y` and
`npm install --save-dev nx`.

```sh
git switch -c chore/adopt-megamono
npm install --save-dev @megamono/plugin
git add package.json package-lock.json
git commit -m "chore: add Megamono workspace tooling"
megamono adopt --profile=pilot --dry-run
```

The pilot selects lint, health, and project inference while preserving existing
CI and release workflows. Review the plan and resolve any requested mappings,
then apply it and run the structural check:

```sh
megamono adopt --profile=pilot --write --yes
megamono health --profile=development
```

Review the diff and run your existing application tests before committing the
adoption changes. Pin CLI and plugin versions together when evaluating a release.

## Everyday commands

| Task                                              | Command                                                  |
| ------------------------------------------------- | -------------------------------------------------------- |
| Survey the workspace                              | `megamono adopt`                                         |
| Preview an application                            | `megamono add app web --dry-run`                         |
| Preview a shared library                          | `megamono add library shared --dry-run`                  |
| Preview a feature with its spec and plan          | `megamono add feature billing --app=acme-api --dry-run`  |
| Run structural, package-source and health checks  | `megamono health --profile=ci`                           |
| Preview fixes for what health finds               | `megamono tidy`                                          |
| Check this machine for what the projects need     | `megamono doctor`                                        |
| Make a worktree that's ready to work in           | `megamono worktree add feat/search`                      |
| See where the Nx cache is and how big it is       | `megamono cache status`                                  |
| Learn what a project is and what uses it          | `megamono explain acme-api`                              |
| Inspect runtime dependencies in an existing build | `megamono verify runtime api --outputPath=dist/apps/api` |
| Compare installed package artifacts               | `megamono diagnostics packages --json`                   |
| Generate a sharing-safe local feedback report     | `megamono feedback --json`                               |
| Show command-specific help                        | `megamono help adopt`                                    |
| Get a command's help as JSON                      | `megamono tidy --help --json`                            |

Replace `api` and its output path with your project's name and build directory.
Verification inspects an existing build; it does not build the application for you.
Application and database writes require a clean feature branch; previews remain
available before you apply changes.

## Learn more

- [Adopt an existing workspace](https://megamono.com/docs/workflows/adoption)
- [Add applications and libraries](https://megamono.com/docs/generators)
- [Run checks and tasks](https://megamono.com/docs/actions)
- [Inspect package diagnostics](https://megamono.com/docs/cli/diagnostics)
- [Report an issue](https://github.com/megamono-dev/megamono/issues)

MIT licensed. See [LICENSE](./LICENSE).

## Advanced reference

<details>
<summary>Survey isolation, artifact verification, integrations, and maintainer workflows</summary>

Global command dispatcher for adopting Megamono in an existing Nx workspace.

Surveys, health/verification targets, project discovery, and delegated dry runs
execute the installed tool's declared `bin` with the CLI's current Node runtime.
They never invoke package-manager reconciliation or download a missing tool.
Repair missing executables through an explicit dependency installation. A survey
that needs an ephemeral plugin still stages its dependencies outside the consumer.
Yalc surveys read the store and copy the plugin into private temporary staging;
they never run `yalc add` or register that staging directory in the shared Yalc
installation registry. Staging is removed on success or failure. Installing the
temporary runtime can still require registry access and package-manager cache
writes; read-only refers to the consumer and Yalc installation state, not a
network-free operation. Missing artifacts and unreadable store paths have
distinct diagnostics.

The private copy is made owner-writable even when the source store is immutable;
the source permissions and contents are never changed. Ephemeral surveys also
redirect Nx cache/workspace-data writes to their disposable staging directory
and disable its daemon.

Maintainers: `npm exec nx -- run @megamono/cli:e2e-isolated-yalc-survey` runs the
packed CLI with real npm, Yalc and Nx 22.7.8/23.3.1 in two disposable consumers.
It enforces a read-only private store, checks complete consumer/store snapshots
(including node_modules and symlink identities), checks the real global Yalc
installation registry hash, audits that only `yalc dir` ran, and checks staging
cleanup. Logs and artifact hashes are saved under `tmp/survey-isolation/`.
The fixture requires network access for public dependencies and POSIX permission
semantics; it does not mutate real adopters or qualify their application runtime.
Ordinary write/install commands retain the selected package manager.

```sh
npm install --global @megamono/cli
megamono adopt
megamono adopt --survey --local-packages=yalc
megamono adopt --profile=pilot --dry-run
megamono adopt --only=health,inference,lint --write --yes
```

`megamono adopt` is the mature-workspace spelling of the same initializer. It
defaults to the write-free survey; `--dry-run` prints the exact operation and
commit plan, while `--write` enables an explicitly accepted mutation. The
survey includes a capability assessment covering detected repository behavior,
the Megamono equivalent, compatible-as-is systems, importable configuration,
planned files, and conflicts that still require a decision. `megamono init`
remains available for direct orchestration and automation compatibility.

`minimal`, `pilot`, `platform`, and `full` adoption profiles are forwarded to
the local plugin. `pilot` is the mature-workspace path for lint, health, and
inference without claiming existing CI or release workflows. Every profile
expands to the same independently runnable modules as `--only`, and the plan
includes suggested commit boundaries without staging or committing files.

The target workspace needs a local Nx installation. A survey uses the local
`@megamono/plugin` when available; otherwise the CLI stages a matching plugin
and Nx runtime in a disposable directory from the selected registry or Yalc
source. This does not change the repository. `--write` still requires the
plugin to be installed as a workspace development dependency.
Staging invokes npm with the CLI's active Node executable, not a PATH-selected
Node shim. npm must be installed alongside that Node distribution; if it is
missing, the survey stops without modifying the workspace.

Initialized workspaces expose composable verification without requiring users
to remember executor target names:

```sh
megamono health --profile=development
megamono health --profile=ci
megamono verify runtime api --outputPath=dist/apps/api
megamono verify dependencies
megamono verify container --dockerfile=apps/api/Dockerfile
megamono add integration --packages=@playstack/rate-limit --api=apps/api --dry-run
```

Application integration accepts explicit web, API, worker, and portable roots.
It consumes the installed packages' signed `playstack.integration.json`
resources and keeps their semantics package-owned. Mature migrations can select
`--persistence=application` and
`--adoption-mode=compare|shadow|cutover`; adapter conditions use
`--adapters`, while contextual conditions and required decisions use JSON maps.
The dry run reports existing application references and suggested commit
boundaries before `--yes` may write ejectable source.

`megamono health` runs `megamono:check`, then the workspace's health target
(`megamono-docs:health` with docs adopted, otherwise `megamono:health`) with the
same profile. Both run even when the first fails, and the exit code is the worse
of the two. With `--json`, the report of `megamono:check` is the only thing on
stdout, in a terminal and in a pipe. Everything else goes to stderr, and health's
own report is in `.megamono/health.json`. The check always runs again for `--json`,
even in a repository that caches it.

An older `@megamono/plugin` can't give health that report. Then stdout is empty,
stderr has the command that updates the plugin, and the exit code is 3, or 1 when
the check fails.

The verify commands delegate to `verify-runtime`, `verify-dependencies`, and
`verify-container` respectively. Container verification remains static unless
`--smoke` is explicitly passed. `verify runtime` takes one project, and exits 2
for another word after it.

`megamono tidy` plans a fix for everything those two report, and changes nothing
until you pass `--yes`:

```sh
megamono tidy
megamono tidy --yes --only=docs,tags
```

`--yes` applies only the safe fixes, then runs the checks again. It refuses when
you have uncommitted changes, unless you pass `--allow-dirty`. The fixes then end
up in the same diff as your own work, so undoing them takes more care. Either way,
tidy leaves alone and lists any file that Git couldn't restore as it is now, such
as one you've edited. With `--json`,
the plan is the only thing on stdout, in the shape of
`@megamono/plugin/schemas/tidy-plan.schema.json`.

| Exit code | Meaning                                                                               |
| --------- | ------------------------------------------------------------------------------------- |
| 0         | The plan is complete, or every safe fix was applied                                   |
| 1         | A check, a fix, or the second run of the checks failed                                |
| 2         | An argument or option isn't valid                                                     |
| 3         | Tidy didn't start or apply anything, such as on uncommitted changes or during a merge |

`megamono doctor` says what a repository needs that this machine doesn't have,
and the command that fixes each one:

```sh
megamono doctor
megamono doctor --project=web
megamono doctor --json
```

It checks Node and the package manager in every repository. The rest depends on
the projects: Xcode, Rust, PHP, Go, Python, the services and ports in
`megamono.json`, and the names in each `env.contract.json`. It also warns about
what stops your worktrees from sharing Nx's cache. `--project` limits it to one
project and what that project depends on.

Doctor only reads. It installs nothing, starts nothing, doesn't change the
repository and doesn't use the network. It never prints an env value. The tools it
asks for their versions can still keep records of their own outside the
repository, as Go does. It works before you install dependencies and before you
adopt Megamono, but then it can only check Node and the package manager.

| Exit code | Meaning                                                           |
| --------- | ----------------------------------------------------------------- |
| 0         | Nothing needs fixing. Warnings don't change this                  |
| 1         | Something is missing or has the wrong version                     |
| 2         | An argument or option isn't valid                                 |
| 3         | Doctor couldn't start, such as in a folder with no `package.json` |

With `--json`, the report is the only thing on stdout, in the shape of
`@megamono/plugin/schemas/doctor-report.schema.json`.

`megamono worktree` makes and removes Git worktrees. A worktree is a second
checkout of the same repository, with its own branch:

```sh
megamono worktree add feat/search
megamono worktree setup
megamono worktree list
megamono worktree remove feat/search
megamono worktree prune --merged --older-than=30
```

- **`add`** fetches the base branch, makes the worktree and prepares it. A new
  branch starts at the remote's default branch, or at `--from`.
- **`setup`** only does the preparing, for a worktree that an agent tool made. It
  copies the files in `worktrees.copy` from the main checkout, installs packages and
  checks that the worktree shares Nx's cache. You can run it again. It installs
  nothing when `node_modules` is a link to another checkout, because that would
  change the other one too.
- **`remove` and `prune`** print a plan and change nothing until you pass `--yes`.
  They keep a worktree, and say why, when it has uncommitted changes, commits that
  aren't pushed or merged, a lock, or a merge or rebase in progress. They also keep
  one with another Git repository in it, or with a folder that can't be read or
  emptied. They never remove the main checkout or the one you're in.
- **Commits left behind** also keep a worktree. When you commit without a branch and
  then switch away, only that worktree's history knows the commit. The message has
  its hash. To keep it, run `git branch <name> <commit>`. The same goes for
  `refs/worktree/*`, which only that worktree has. Commits that you only looked at,
  such as a pull request that was pushed again later, don't keep a worktree.
- **Local settings** also keep a worktree: an ignored `.env` or `.dev.vars` file, or
  a file in `worktrees.copy`, that's different from the main checkout's or isn't there. The
  message names the files, and never what's in them. Copy what you need to the main
  checkout, or keep it somewhere else and delete it here. Then run the command
  again. A copy that `setup` made and nobody edited doesn't stop it, also when the
  main checkout's file has changed since. For that, `setup` keeps a hash of each
  copy in Git's own folder for the worktree.
- **The plan** has the commit of each worktree, so you can bring it back. It also
  names older commits that no branch has any more, such as ones that an amend or a
  rebase replaced, and every file and folder that
  Git ignores, such as `dist` or `.wrangler`. It leaves out what a tool makes again,
  such as `node_modules`, and files that are the same in the main checkout.
- **Stop what runs in it first.** `remove` and `prune` stop the worktree's Nx daemon,
  and look at everything again after that. They don't look for other programs, such
  as a dev server or an agent. What one writes while the folder is being deleted is
  gone.
- **`--merged`** means that the base branch has every change, exactly. That can be
  through a merge, a rebase or a squash. When it isn't clear, the worktree doesn't
  count as merged.
- **`--delete-branch`** deletes the branch too, but only when it's merged. A
  branch's history goes with it, so a commit that only the history has, for example
  after a reset, keeps the worktree. Leave out `--delete-branch` to remove only the
  worktree.

`megamono cache` is about the task cache that all those checkouts share:

```sh
megamono cache status
megamono cache verify
megamono cache prune
```

- **`status`** says where the cache is, how big it is, and what stops this checkout
  from sharing it. It exits 1 when something does.
- **`verify`** looks for results that one of Nx's databases lists but that have no
  files any more. Nx before 23.3 can report such a task as passed without running
  it, and then `verify` exits 1. Later versions run the task again.
- **`prune`** plans what can go: old Apple builds with `--stale-outputs`, caches that
  a checkout made for itself with `--fallbacks`, and caches of repositories that are
  gone with `--orphans`. Without any of them, it looks for all three. It keeps what
  an Nx before 23.3 still lists, and it deletes nothing until you pass `--yes`.

Both commands print a report with `--json`, in the shape of
`@megamono/cli/schemas/worktree-report.schema.json` and
`@megamono/plugin/schemas/cache-report.schema.json`. The settings are in the
[plugin's README](../plugin/README.md).

`megamono explain` says what a project is, what it uses and what uses it. Without
a project, it describes the whole workspace:

```sh
megamono explain
megamono explain acme-api
megamono explain acme-api --format=md
```

The answer has the project's tags, its port, its tasks, the repository's services,
the docs that name it, and what the last health report found. `--format=md` adds
links to the files and what each task does. `--format=json` or `--json` has every
field, in the shape of `@megamono/plugin/schemas/explain-report.schema.json`, and
is the only thing on stdout.

Explain only reads. It changes no files, never runs health and never prints an env
value. It needs the repository's dependencies, because it asks Nx for the project
graph. If Nx can't make the graph, there's no answer. If Nx makes one without
something that a Megamono plugin couldn't read, such as a crate when `cargo` isn't
installed, or a Worker with a broken `wrangler.jsonc`, the answer starts with
"Incomplete" and the reason, and the exit code is still 0. For everything Nx knows
about a project, use `nx show project`.

| Exit code | Meaning                                                             |
| --------- | ------------------------------------------------------------------- |
| 0         | It printed the answer, even an incomplete one or one with findings  |
| 1         | Nx couldn't make the project graph                                  |
| 2         | An argument or option isn't valid, or there's no such project       |
| 3         | Explain couldn't start, such as in a folder with no `megamono.json` |

Every command and subcommand has its own help, such as `megamono add app --help`
or `megamono help tidy`. It describes each argument and option, with its default
and choices, and what each exit code means. `megamono --help` is the overview.

Add `--json` to get the same facts as JSON, for scripts and agents. It works after
`--help` and after `megamono help`:

```sh
megamono --help --json
megamono tidy --help --json
megamono help add app --json
```

Help runs nothing and works outside a repository. The JSON is the only thing on
stdout, with these fields:

| Field           | What it holds                                                                                                                                                                                    |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `schemaVersion` | The version of this format, which is 1                                                                                                                                                           |
| `type`          | Always `megamono.help`                                                                                                                                                                           |
| `name`          | The command, such as `megamono add app`                                                                                                                                                          |
| `summary`       | What it does, in one line                                                                                                                                                                        |
| `usage`         | How to write it, with one line for each way                                                                                                                                                      |
| `commands`      | The `name` and `summary` of each command right below it                                                                                                                                          |
| `arguments`     | The values without a flag, such as the type in `megamono add app web`, in the order that you type them. They have the same fields as options                                                     |
| `options`       | For each option: `name`, `type`, `value`, `default`, `choices`, `required` and `description`. `value` is what a value looks like, such as `<json>`. `value`, `default` and `choices` can be null |
| `examples`      | Commands you can run                                                                                                                                                                             |
| `exitCodes`     | A `code` and a `description` for each one. The description says when Nx's or a generator's own code passes through                                                                               |

A command with subcommands, such as `megamono add`, lists no arguments, options or
exit codes of its own. Ask each of its `commands` for those. In
`megamono add <module>`, `<module>` stands for a module's name, such as `docs`. A
command that doesn't exist exits 2, with the reason on stderr and nothing on
stdout.

The JSON Schema is `@megamono/cli/schemas/command-help.schema.json`. Version 1 of
the format can gain optional fields, so ignore the ones you don't know. Anything
else that changes in the format gets a new `schemaVersion`. The commands, and what
they take, can change in any release.

`npm exec` takes `--help` and `--json` for itself unless you put `--` first:
`npm exec -- megamono tidy --help --json`. Yarn 1 prints lines of its own on
stdout, so pass it `-s`: `yarn -s megamono tidy --help --json`.

`megamono --version --json` additionally reports the package version, source
revision, dirty state, and content-derived build ID. The same identity is
available from `create-megamono --version --json`.

Use read-only artifact diagnostics before evaluating a same-version Yalc update:

```sh
megamono diagnostics packages --json
megamono diagnostics packages --packages=@megamono/plugin,@playstack/cli --yalc-store=/path/to/.yalc
megamono diagnostics packages --source-root=/path/to/megamono
```

The report inventories declared packages and Megamono store packages, compares
manifest semantics and emitted `dist` bytes, and displays available build metadata.
It distinguishes installed `node_modules`, consumer `.yalc`, every stored version,
optional source repository builds, and resolvable PATH-selected CLI packages.
Matching versions/build labels are not a substitute for matching artifact bytes.
Exit 1 requests review of drift, unreadable artifacts, or pushed-but-uninstalled
payloads. It never runs package installation or executes inspected CLIs.
An opaque PATH wrapper cannot be resolved this way; the report does not certify it.
Source builds are not proof of unbuilt source freshness, and this bounded check
does not qualify runtime behavior, peers, source-condition exports, or deployment.
Reconcile each consumer explicitly after reviewing its package-manager plan;
do not assume `yalc push` refreshes an existing installed dependency tree.

For a qualification gate, explicitly select reviewed artifacts in
`.megamono/qualification-artifacts.json`:

```json
{
  "version": 1,
  "artifacts": [
    {
      "package": "@megamono/plugin",
      "consumer": ".",
      "from": ".yalc/@megamono/plugin"
    },
    {
      "package": "@playstack/mail",
      "consumer": "apps/api",
      "from": "vendor/mail.tgz"
    }
  ]
}
```

```sh
megamono verify artifacts --json
megamono verify runtime api --artifact-manifest=reviewed-artifacts.json
```

Each pair resolves the installed package from that consumer's `package.json`,
including nested workspace installations. `consumer` defaults to `.`; both paths
must remain inside the workspace. Select directories or npm `.tgz` archives;
archives can also declare a lowercase `sha256` checksum. Archive inspection is
bounded and in-memory, with no extraction or execution. Links and unsupported
archive extensions fail closed. Only Megamono/Playstack package names are accepted.

All selected files must match, including published metadata; manifest formatting
and package-manager provenance fields are ignored. Additional installed files are
not compared. This is installation alignment, not a runtime or dependency-closure
certificate: list every required consumer/package pair explicitly.

When the conventional manifest exists (or `--artifact-manifest` is supplied),
`verify runtime`, `verify dependencies`, `verify container`, `adopt --write`, and
`add integration --yes` stop before delegation if a selection differs or cannot
be verified. Read-only surveys and dry runs remain available. Direct Nx commands
do not run this CLI guard. Without a selected manifest, existing workflows are
unchanged. `verify artifacts` exits 1 on drift or unverifiable selections; guarded
commands exit 3 on an alignment failure. Reconcile dependencies explicitly and
rerun; an older reviewed archive can be valid even when the Yalc store is newer.

### Local feedback report

```sh
megamono feedback --json --packages=@megamono/cli,@megamono/plugin
```

This prints a redacted artifact report for manual review and attachment to an
issue. It uses the diagnostics inventory but includes only package names,
location categories/status, recognized version/build identities, hashes and
finding counts. Absolute paths, raw errors, dependency URLs, arbitrary build
metadata and source contents are not included. It does not collect `.env`,
`.npmrc`, logs or credentials. `--yalc-store` and `--source-root` support the
same explicit inventory selections as diagnostics.

No files are written, packages executed/installed, or feedback submitted unless
you explicitly pass `--submit`. Add context without exposing credentials:

```sh
megamono feedback --description='The generated target failed after adoption' \
  --from-error --command='megamono verify runtime api' \
  --error='sanitized failure message' --exit-code=3
```

The CLI redacts bearer tokens, credential-bearing URLs, common secret query
parameters and home-directory prefixes before they enter the payload. Review
the names, hashes and description before sharing. The public hosted service has
not launched. If you have a compatible configured service, sign in and opt in
explicitly to submit:

```sh
megamono auth login
megamono feedback --submit --description='What happened and what was expected'
```

`--submit` uses the stored bearer session and sends to `MEGAMONO_API_URL` (or
`https://api.megamono.com/feedback` by default). Hosted login still uses
`MEGAMONO_SERVICE_URL` (or `https://app.megamono.com`). Submission is never automatic. When a
Megamono action fails, the CLI prints a sanitized `--from-error` command that
can be reviewed and run manually. Exit 0 means report generation or submission
succeeded, even if the report describes artifact drift.
Detailed local troubleshooting still uses `diagnostics packages`; that report
contains paths and raw errors and is not the sharing-safe format. Root inventory
does not prove nested consumer alignment or production readiness.

### Hosted authentication

Hosted authentication is for a separately configured compatible service.
The public hosted service has not launched; repository commands do not require it:

```sh
megamono auth login
megamono auth status
megamono account list
megamono account use commune
megamono auth logout
```

Login opens `app.megamono.com` in the browser and uses the Playstack public
client's S256 PKCE and loopback callback flow. Credentials are stored with
user-only permissions under the Megamono configuration directory. A user may
belong to personal and organization accounts; switching accounts rotates the
session and scopes later hosted operations to that account. For a local
Springbar environment, pass `--service-url=https://app.megamono.test` or set
`MEGAMONO_SERVICE_URL`. Structural commands never require a login.
Hosted auth commands need Node.js 22 or newer. Commands that only use your
repository also run on 18.18 to 21, which are past their end of life, with a
warning. `megamono init --ci` and `megamono:check --ci` stop there instead.

Hosted commands also require the compatible optional `@playstack/client-auth`
peer. Its distribution and service configuration are separate from local
workspace tooling. See the [hosted authentication reference](https://megamono.com/docs/cli/auth).
For maintainers using local artifacts, `npm run yalc:install-cli` installs the
matching peer globally when available in the Yalc store; core commands remain
usable without it.

Once initialized, repository modules and applications can be added through the
same workspace-local generators used by `create-megamono`:

```sh
megamono add docs
megamono add ci --dry-run
megamono add app web --styling=stylex
megamono add app api --name=admin-api --interactive=false --yes
megamono add feature billing --app=acme-api
megamono add database events --adapter=drizzle
megamono add database primary --adapter=prisma --interactive=false --yes
```

### Optional Springbar configuration

```sh
megamono init --springbar --springbar-candidates=api,site --dry-run
megamono init --springbar --springbar-candidates=api,site --yes
# Or opt in later:
megamono add springbar --dry-run
megamono add springbar --springbar-candidates=api,site --yes
```

Candidate names come from Springbar's read-only `inspect_candidates` response,
not guessed Nx names. A sole candidate can be selected automatically; zero,
multiple, or unmatched candidates exit `4` with the candidates to review.
Use the exact reported names in `--springbar-candidates`.

`add springbar` previews unless `--yes` is supplied. It takes options only, and
exits 2 for any other word. `init --springbar` preflights the selection before
core initialization, then calls Springbar's transactional `setup_workspace` only
after core init succeeds. `--survey` and `--dry-run` never call setup. Springbar
diagnostics from init go to stderr, keeping survey JSON stdout parseable. Add
emits a JSON plan/result.

Existing `springbar.toml` files (including symlinks) are left untouched. Commands,
working directories, fixed-port requirements, and dependencies remain owned by
Springbar's discovery/configuration contract; no services, deployment commands,
provisioning, or health-repair actions are started. Existing-workspace setup does
not invent database services, environment values, or service dependencies.

Springbar and its MCP server must already be available. The connector uses the
bundled macOS `springbar-mcp` in either `/Applications` or `~/Applications`,
a PATH executable, or an explicit `SPRINGBAR_MCP_PATH`. The override selects an
executable file, including a helper inside a development build; an invalid
override is reported without selecting another installation. Megamono does not
install the Springbar app or its bridge. If only your agent has a connected
Springbar MCP, use the printed retry intent with those tools. A missing
server/daemon or setup error exits `3` with retry guidance. If core init already
succeeded it stays applied; commit/review those changes before retrying
`megamono add springbar`. After a lost setup response, inspect `springbar.toml`
first; it may already have been committed by Springbar. No fallback TOML is
written and no existing configuration is merged or replaced by Megamono.

New workspaces use `create-megamono <name> --apps=web --springbar`, a shortcut
for the existing `--service-runner=springbar` flow. Its setup still runs only
after the atomic workspace commit, preserves any existing config, and reports
a retryable optional handoff if Springbar is unavailable.

Existing Prisma layouts can be adopted in place without moving migrations or
changing the installed major:

```sh
megamono add database primary --adapter=prisma --schema=prisma/schema.prisma
```

All plugin options remain forwardable through `megamono init` and
`megamono adopt`, including
per-project `--adoptionMap`, reviewed `--docsAdoptionMap`, `--ciMode`, optional
toolchain pins, reviewed `--renderServiceProjects` mappings, and non-secret
`--packageRegistries` scope routing.

A valueless `megamono add app` opens the application selector in an interactive
terminal. Web and site additions then select Chakra (suggested), Emotion,
Tailwind, Panda, StyleX, CSS Modules, or inline styles. shadcn/ui uses the
Tailwind renderer and Park UI uses the Panda renderer; styling remains an
app-owned scaffold choice rather than a Megamono rule. Add commands preview before confirmation, install only missing
compatible framework adapters, and preserve the workspace's Nx major. Mutating
app and database additions require a clean, named, non-default Git branch before
dependency installation or generation begins. Use
`--local-packages=yalc` when a required `@megamono/*` application adapter is
available only from the local yalc store. `megamono add inference` takes it too, for
the inference plugins. The other `add` commands refuse it, with exit code 2.

If delegated generation fails after dependency setup or tree writes, the CLI
preserves the delegated exit code and prints the completed dependency step,
the partial-file inspection path, and an exact retry command.

Database names are repository-defined slugs. A valueless `megamono add
database` asks for the name with `primary` as a suggestion and then offers the
Prisma and Drizzle adapters. The generator creates adapter-native schema
configuration and a matching named Playstack artifact target, but never
connects to a database or runs migrations.

Playstack setup is optional and remains owned by `@playstack/cli`:

```sh
megamono init \
  --playstack \
  --playstack-packages=auth,accounts \
  --local-packages=yalc
```

Bare names are Playstack capabilities and are delegated to `playstack add`, so
Playstack owns recipes, prerequisites, surface bindings, and transitive yalc
resolution. Full package names such as `@playstack/cache` remain accepted as a
compatibility escape hatch for direct package installation.

Adding `--dry-run` keeps this entire combined flow read-only. Missing packages
are reported but never installed; an already installed Playstack CLI receives
capability dry runs and a final `playstack init --survey`.

For capability handoff, Megamono inspects the local Nx project graph and passes
explicit `--web=<project-root>` and `--api=<project-root>` paths to Playstack.
A sole web candidate is selected automatically. When multiple web applications
are found, even a conventional `apps/web` root must be chosen explicitly or
through the interactive prompt: it may be a marketing site rather than the
authenticated application. API selection retains its `apps/api` preference;
otherwise a sole tagged API is selected. Ambiguous selections require an
explicit path in automation.

Web discovery uses the Nx project inventory, explicit `platform:web` tags,
conventional web roots, and project-local framework evidence: `next.config.js`,
`next.config.mjs`, `next.config.ts`, known Nx Next build/server executors, or a
Vite config paired with `index.html`. It does not execute configuration files,
infer every project from workspace-root dependencies, or scan arbitrary command
text. Libraries, e2e projects, and explicitly non-web platform classifications
are excluded; extension/desktop markers prevent Vite-only web inference.
Custom layouts without these signals still need reviewed tags or an explicit
`--playstack-web` path. For example, use `--playstack-web=apps/app` when
`apps/web` is marketing and `apps/app` is the authenticated dashboard.

```sh
megamono init \
  --playstack-packages=auth \
  --playstack-web=apps/storefront \
  --playstack-api=apps/gateway \
  --interactive=false \
  --yes
```

Pass `--playstack-web=false` or `--playstack-api=false` to deliberately omit a
surface. These routing flags are consumed by Megamono and are not forwarded to
the workspace-init generator.

In an interactive terminal, omit the value to toggle capabilities from the
supported catalog:

```sh
megamono init --playstack-packages
```

Non-interactive callers must provide the comma-separated value explicitly.

`--local-packages=yalc` refuses a missing CLI or explicit package before
initialization and never substitutes registry packages. Capability package
closures are preflighted and installed by the Playstack CLI. For the explicit
`@playstack/*` escape hatch, Megamono preflights every required local dependency
and peer before mutation, installs required third-party packages first, links
the complete local closure, and rewrites its copied internal edges to local
files before the selected npm, pnpm, Yarn, or Bun adapter hydrates the
workspace. Existing `file:.yalc/*` declarations are left in place.

The packed transport fixture covers npm and pnpm. When the Playstack packages
have been published to the local yalc store, run the real cross-repository
contract fixture with:

```sh
npm exec nx -- run @megamono/cli:e2e-playstack-yalc
```

### Machine-readable adoption surveys

`megamono adopt --survey --format=json` writes one survey JSON object to stdout.
Nx banners, staging output, and warnings go to stderr, including when the plugin
is staged temporarily. Failure returns a nonzero exit code with diagnostics on
stderr and no survey on stdout. This contract covers read-only Megamono surveys,
not combined Playstack workflows or mutating generator plans.

On failure, the final stderr line is a JSON record with `schemaVersion: 1`,
`type: "megamono.survey.error"`, `code`, `exitCode`, and `message`. Earlier stderr
lines remain human-readable diagnostics; stderr as a whole is not one JSON value.
Codes are `survey-preflight-failed`, `survey-staging-failed`,
`survey-command-failed`, and `survey-output-invalid`. Consumers must check the
process exit code before parsing stdout. Graph failures do not authorize Megamono
to install missing application build dependencies.

Current CLI/plugin pairs transfer the completed report through a private
temporary file before stdout serialization, avoiding Nx logger/exit truncation.
The handoff is removed on success and failure; it is not a repository artifact.
Older plugins fall back to validated stdout and fail closed if it is truncated.

</details>
