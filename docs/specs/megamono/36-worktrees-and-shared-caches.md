---
id: spec-megamono-0036
type: spec
status: accepted
visibility: internal
projects: [megamono]
topics: [git, nx, cargo, apple, health, lifecycle, agents]
summary: Makes many git worktrees of one Megamono workspace cheap to run side by side, by keeping Nx's shared task cache working, keeping Xcode build state out of the cache, sharing Rust builds and installs, and adding megamono worktree and megamono cache.
date: 2026-12-08
supersedes: null
references:
  [
    spec-megamono-0000,
    spec-megamono-0018,
    spec-megamono-0020,
    spec-megamono-0023,
    spec-megamono-0028,
    spec-megamono-0031,
  ]
external_references: []
---

# 36 — Worktrees and shared caches

## Premise

Agents work best in their own git worktree: one branch, one folder, no stepping on each other. Some agent tools create one for each task. Every worktree is a full checkout, though, and in a Megamono workspace each one grows its own build state. Disk use climbs with every worktree, and each new one starts cold.

Most of the fix is already in Nx. The rest is Megamono's.

### What Nx already does

Researched against Nx 23.3 and 24.1 (December 2026):

- **One task cache per repository, not per folder.** Since Nx 23.2, the local cache and the database that indexes it live in `~/.nx/<id>/cache` and `~/.nx/<id>/databases`. The id comes from the Nx Cloud id, the git remote or the first commit, so the main checkout, every worktree and every clone of the repo share them. A task cached in one worktree is a hit in the others. Nx 22.7 first shared the cache across worktrees; 23.2 moved it to `~/.nx` so agent sandboxes could reach it too (nrwl/nx#36514).
- **Per-checkout data stays per checkout.** Daemon logs, the file map and source maps stay in each checkout's `.nx/workspace-data`. Each checkout runs its own daemon (about 200 MB each since 22.x).
- **Eviction.** Entries older than a week are deleted. `maxCacheSize` in `nx.json` (or `NX_MAX_CACHE_SIZE`) caps the total, for example `"20GB"`.
- **Opting out is silent.** Setting `cacheDirectory` in `nx.json`, or `NX_CACHE_DIRECTORY`, `NX_WORKSPACE_DATA_DIRECTORY` or `NX_PROJECT_GRAPH_CACHE_DIRECTORY` in the environment, gives that checkout its own cache. A relative `cacheDirectory` such as the old `.nx/cache` puts a separate cache in every worktree. Nobody is told.
- **Fallback is silent too.** If a process can't write to `~/.nx` (an agent sandbox, or a `~/.nx` left owned by root after `sudo nx`), Nx falls back to the checkout's own `.nx` and keeps going.
- **`nx reset`** clears the current workspace's shared cache, which every worktree uses. Folders under `~/.nx` for repos that are no longer checked out stay until someone deletes them.

### Known problems with a shared cache

| Problem                                                                                            | Effect                                                                                                                                                                                       | Status                             |
| -------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------- |
| A hit is decided from the database alone, without checking the files exist (nrwl/nx#37110, #36898) | After `nx reset --only-cache`, or eviction by another worktree, Nx reports a hit, restores nothing and passes. A dependent build then fails, or a test suite that never ran reports success. | Fixed in Nx 23.3.0 (nrwl/nx#37111) |
| A sibling worktree replays a pass for a suite that never ran in this one (nrwl/nx#36675)           | Intermittent; the reporter suspects daemon state                                                                                                                                             | Not reproduced by maintainers      |
| `nx reset` in one worktree                                                                         | Empties the cache for all of them                                                                                                                                                            | By design                          |

### What Megamono adds to the weight

- **Xcode build state, in each checkout and in the cache.**
  - `@megamono/nx-apple` builds into `.nx/apple/<project>` and declares that whole directory as the build target's `outputs`, with caching on. For an Xcode project that's DerivedData; for a Swift package it's the scratch folder.
  - So every cached Apple build stores a full DerivedData directory (often gigabytes) in the shared cache, again for every hash. A cache hit then copies all of it back into the worktree.
  - This is likely the largest single cost, and it's Megamono's to fix.
- **Rust builds, repeated in every checkout.**
  - `@megamono/nx-cargo` builds into `.nx/cargo/<project>`, so each worktree has its own target directory, often gigabytes.
  - Its targets set `cache: false`, so nothing from Cargo is in Nx's cache. The cost isn't cache size. It's that no Rust result is ever shared: a new worktree compiles every crate from scratch, and tests that passed in one worktree run again in the next.
- **Installs.** pnpm already keeps one content store per machine, and on APFS it clones files rather than copying them. But each worktree still gets its own `node_modules/.pnpm` tree: tens of thousands of files and a full install.
- **Framework caches.** `.next/cache`, Vite and SwiftPM checkouts are per worktree, and Megamono doesn't manage them.
- **Idle daemons.** One Nx daemon per worktree keeps running after you've stopped using it.
- **Stale bases.** All worktrees share refs, so a local `main` that hasn't been fetched makes `nx affected` in every worktree compare against an old base.

## Goals

1. Every worktree of a workspace uses Nx's one shared cache, and Megamono says so when it doesn't.
2. A new worktree is ready to run in one command, and starts warm.
3. Apple builds stop filling the task cache with intermediate build state, and Rust work done in one worktree isn't repeated in the next.
4. You can see what each worktree costs, and remove finished ones and everything they left behind.
5. Nothing here makes a cached result less trustworthy.

## Non-goals

- **Sharing caches between machines.** That's a remote cache, a separate spec. Nx's self-hosted cache (`NX_SELF_HOSTED_REMOTE_CACHE_SERVER`) is the likely route. Spec 0035 covers Nx Cloud.
- **Running dev servers from several worktrees at once.** Ports in `megamono.json` collide. Running services belong to the service runner, such as Springbar. Port offsets per worktree are out of scope here.
- **Replacing tools that create worktrees.** Agent tools and IDEs create and name them. Megamono prepares them, and those tools can call it.

## Settings

Two new blocks in `megamono.json`, both optional:

```json
{
  "cache": {
    "maxSize": "20GB"
  },
  "worktrees": {
    "directory": "../{repo}.worktrees",
    "copy": [".env.local", "apps/api/.env.local"],
    "packages": "global-store",
    "rust": "sccache"
  }
}
```

| Setting               | Values                                     | Default               | What it does                                                                                                                                                                                                     |
| --------------------- | ------------------------------------------ | --------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `cache.maxSize`       | A size such as `20GB`                      | `20GB`                | Written to `maxCacheSize` in `nx.json` as a managed value, when `megamono.json` has a `cache` block                                                                                                              |
| `worktrees.directory` | A path; `{repo}` is the repo folder's name | `../{repo}.worktrees` | Where `megamono worktree add` puts new worktrees: one sibling folder holding them all                                                                                                                            |
| `worktrees.copy`      | Paths of untracked files                   | `[]`                  | Copied from the main checkout into a new worktree. For local env files; with spec 0028, `setup` warns about contract names still missing                                                                         |
| `worktrees.packages`  | `global-store` or `per-worktree`           | `per-worktree`        | `global-store` sets `virtualStoreType: global` in `pnpm-workspace.yaml`, so each worktree's `node_modules` is links into one shared tree. Tidy writes it. Experimental in pnpm, and only for pnpm 11.23 or later |
| `worktrees.rust`      | `sccache` or `per-worktree`                | `per-worktree`        | `sccache` sets `RUSTC_WRAPPER=sccache` on Megamono's Cargo targets when `sccache` is installed                                                                                                                   |

Megamono never writes `cacheDirectory` to `nx.json`.

## Rust and Apple build state

These are the changes to the two plugins, whatever the settings.

**Cargo (`@megamono/nx-cargo`):**

- **Test and lint are cached, for their result only.** Today every target has `cache: false`. `test` and `lint` turn caching on with no `outputs`, so a pass in one worktree is a hit in the others and stores almost nothing. Their inputs are the crate's files, its path dependencies' files, `Cargo.lock`, the toolchain (`rustc -vV`) and the enabled features. A workspace can turn this off with a plugin option, for test suites that depend on something outside the repo.
- **Build stays uncached.** Cargo's own incremental build is faster than restoring a folder, and a restored binary without its target directory makes the next build start cold. The same goes for the Tauri targets.
- **Outputs name what's built:** `build` declares the finished binaries, `cdylib` and `staticlib` files for the selected profile and target triple, not the whole target directory. Nothing is stored while caching is off, but anyone who turns it on for a project then stores megabytes, not gigabytes.
- **Build directory:** stays per worktree, in `.nx/cargo/<project>`, as now. A target directory shared by concurrent worktrees serializes builds on Cargo's lock and thrashes on feature differences.
- **Sharing compiled crates:** with `worktrees.rust: "sccache"`, compiled crates are shared across worktrees through sccache's local cache. Doctor checks that `sccache` is installed, and the targets fall back to plain `rustc` with a warning when it isn't.
- **Later:** Cargo's cross-workspace cache (a 2026 project goal, nightly only) replaces sccache here once it's stable. Doctor mentions it when it is.

**Apple (`@megamono/nx-apple`):**

- **Outputs:** the build target declares the products it makes, not the folder it builds in. For Xcode, that's the `.app`, `.appex`, `.framework`, library or tool under `Build/Products`, and `archive` declares the `.xcarchive`. For a Swift package, it's the executables and libraries under `out/Products`, or under the target triple's folder with SwiftPM's older build system. The build's products are copies: Xcode and Swift build in `.build` beside them, where Nx never writes. A build that passes leaves its products there, unless the user's own settings send them somewhere else, and then it says where to look. If the project shows that a copy from the cache could run with the wrong library, or its targets share a library from a package that the plugin can't read, the target isn't cached and its description says why. The same goes for a command of the user's own, or settings that move the products or leave them out of `outputs`. With `cache: true` on the target, the build checks the product itself: it stores a safe one, and stops for any other. It also stops when only the build can show the problem, or when `targetDefaults` turns caching back on. Then it prints the setting that turns caching off.
- **Build directory:** DerivedData stays per worktree, by default in a `.build` folder under `.nx/apple/<project>`, because it embeds absolute paths. The plugin's `derivedDataPath` option moves it.
- **Swift packages:** checkouts stay per worktree. SwiftPM already keeps its downloads in one place per account, so a new worktree doesn't download them again.
- **Later:** a setting that shares the checkouts too. One plain folder for all worktrees (`-clonedSourcePackagesDirPath`) isn't safe: when two worktrees that need different versions of a package build at once, one can end up with the other's version in its app and still pass. Tested with Xcode 27.3. A safe version needs all of these:
  - Worktrees share a folder only when their `Package.resolved` files are identical. Updating a package moves that worktree to its own folder.
  - Without a committed `Package.resolved`, checkouts stay per worktree.
  - One build fills a folder at a time, and builds then use it without resolving packages again.
  - It's off unless a workspace turns it on, and it can be turned off for one session.

**Migration:** the Apple plugin's `outputs` change, which changes its task hashes. The first Apple build after upgrading misses the cache once. A `migrations.json` entry (MM-088's mechanism) explains this and runs `megamono cache prune --stale-outputs` to drop the old, oversized entries.

## Commands

### `megamono worktree`

| Command                                                            | What it does                                                                                                                                                                                          |
| ------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `megamono worktree add <branch> [--from <ref>] [--path <dir>]`     | Fetches, creates the worktree under `worktrees.directory` (on a new branch from `--from`, default the remote default base), then runs `setup`                                                         |
| `megamono worktree setup [<path>]`                                 | Prepares an existing worktree, however it was made (an agent tool, `git worktree add`, an IDE). Copies `worktrees.copy` files, installs, runs `megamono cache status` and reports. Safe to run again. |
| `megamono worktree list [--json]`                                  | Every worktree: branch, merged or not, last commit, uncommitted changes, whether its daemon is running, and disk use by kind (installs, Nx workspace data, Cargo, Apple, other build output)          |
| `megamono worktree remove <branch-or-path> [--yes]`                | Stops the worktree's daemon, removes it with `git worktree remove`, and removes what it left outside the checkout. Shows a plan first.                                                                |
| `megamono worktree prune [--merged] [--older-than <days>] [--yes]` | `remove` for every worktree that matches, in one plan. Needs `--merged`, `--older-than` or both. With both, a worktree has to match both                                                              |

`setup` does these, in order:

1. Copies each `worktrees.copy` file that exists in the main checkout and not in the worktree. It never overwrites one. It also reads the list in the main checkout, so a setting that isn't merged yet still counts.
2. Runs the package manager's frozen install. With `global-store`, this is mostly links. When a `node_modules` folder is a link that leads out of the checkout, it doesn't install and says so, because the install could empty the other one.
3. Checks the Nx cache location (below), and fails with the reason if this worktree wouldn't share it.
4. Prints the worktree's path, branch, base, and the commands to start.

`setup` doesn't build anything. Nx's shared cache warms the first build.

**Safety:**

- `remove` and `prune` refuse a worktree with uncommitted changes or unpushed commits, and never touch the main checkout.
- **They also keep** a worktree with a lock, an unfinished Git operation such as a merge or a rebase, submodules, another repository inside it (one that Swift, Composer or a package manager downloaded, and nobody worked in, doesn't count), or a folder that can't be read or is read-only.
- **Merged** means that the base branch has the same content. So a squash or rebase merge counts, and its commits don't count as unpushed. A new worktree without commits isn't merged.
- **Local settings:** they keep a worktree when an ignored file whose name starts with `.env` or `.dev.vars`, or a file in `worktrees.copy`, differs from the main checkout's or isn't there. A copy nobody edited doesn't count, unless the main checkout's file is gone. They name files, never contents, and `prune` goes on with the rest.
- **Commits left behind:** they keep a worktree when its own history, its `refs/worktree/*` or the history of a branch that goes with it have commits that no branch, tag, remote or stash has. They name the hashes. The plan only names commits that an amend or a rebase replaced, that nobody made there, that a remaining branch's history still has, or whose changes are in the base branch. When it isn't clear, the worktree stays.
- They never delete a branch. `--delete-branch` deletes it only when it's merged.
- With `--json`, the plan is printed for agents and other tools to read before they pass `--yes`.

### `megamono cache`

| Command                                                                    | What it does                                                                                                                                                                                                                                                                                                             |
| -------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `megamono cache status [--json]`                                           | Where this checkout's task cache and workspace data are; whether they're the shared location; the size, entry count and `maxCacheSize`; and every reason it isn't shared. It also counts results without files, as `cache verify` does                                                                                   |
| `megamono cache verify`                                                    | Checks that every entry the database lists has its files. Reports orphans both ways. Read-only. Exits 1 only when an Nx before 23.3 lists a result without files, because later versions run the task again, or when a database can't be read.                                                                           |
| `megamono cache prune [--stale-outputs] [--fallbacks] [--orphans] [--yes]` | Removes old Apple entries made before the outputs change, per-checkout fallback caches, and `~/.nx` folders for repos no longer on this machine. That's only proven by the list of checkouts that Nx 24.2 keeps, so other folders are left and named. It keeps results that an Nx before 23.3 lists. Shows a plan first. |

Reasons `status` gives for a cache not being shared:

| Finding                  | Cause                                                                                                                                                     | Fix                                                                                                          |
| ------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| `nx-cache-directory-set` | `cacheDirectory` in `nx.json`                                                                                                                             | Remove it. If it's `.nx/cache`, the old default, tidy removes it with a plan. Any other value is a decision. |
| `nx-cache-env-set`       | `NX_CACHE_DIRECTORY`, `NX_WORKSPACE_DATA_DIRECTORY` or `NX_PROJECT_GRAPH_CACHE_DIRECTORY` in the shell, a committed `.env`, `.envrc`, or a target's `env` | Says which file or target sets it                                                                            |
| `nx-cache-fallback`      | `~/.nx` isn't writable here, so Nx used the checkout's `.nx/cache`: usually an agent sandbox                                                              | Names the agent tool when it can tell, and the write path to allow (`~/.nx`)                                 |
| `nx-cache-no-identity`   | No Nx Cloud id, and a repository without commits or a shallow clone without a remote. Nx can derive an id from a remote or the first commit               | Add a remote                                                                                                 |
| `nx-version-too-old`     | Nx older than 23.2                                                                                                                                        | Upgrade Nx                                                                                                   |

## Affected in worktrees

- **Base:** Megamono's health check already requires `defaultBase` to name the integration branch. Nx compares against the merge base of that branch and `HEAD`, so each worktree's affected set is its own branch's changes.
- **Freshness:** all worktrees share refs, so `worktree add` and `worktree setup` fetch the default base first. Doctor warns when the local default branch is behind its remote by more than a day.
- **Nothing else changes.** Nx 24's task-based affected and the shared cache already mean a task another worktree has run is a hit here. Megamono doesn't set `NX_BASE` per worktree.

## Correctness

- **Minimum Nx:** 23.3.0, the first release with the fix for nrwl/nx#37110. Spec 0030's runtime policy treats older Nx as `warn`, and doctor says why.
- **`nx reset`:** the agent guidance (spec 0020) says `nx reset` clears the cache for every worktree, and to use `--skip-nx-cache` to rerun a single task instead.

## Health, doctor and tidy

- **Doctor (spec 0031):** adds a "Worktrees and cache" section. It reports the cache location and size, the findings above, `sccache` when `worktrees.rust` is `sccache`, and the pnpm version when `worktrees.packages` is `global-store`. It reads the permissions of `~/.nx` and never tries to write there, so it can miss a sandbox that only refuses the write itself.
- **Health:**
  - `nx-cache-directory-set` and `nx-cache-env-set` are findings in the weekly health issue, because they're committed.
  - `nx-cache-fallback` is local only, and never goes in the issue.
- **Tidy (spec 0023):**
  - registers `remove-legacy-cache-directory`, which removes `"cacheDirectory": ".nx/cache"` only;
  - registers `set-max-cache-size`, which writes `maxCacheSize` from the `cache` block in `megamono.json`;
  - registers `set-global-store`, which writes `virtualStoreType: global` when `worktrees.packages` is `global-store`;
  - lists stale worktrees as a decision, never a fix.
- **Explain (spec 0032):** the workspace overview adds a line with the cache location and whether it's shared.

## Agents and other tools

- **Rules:** the `AGENTS.md` rules section (spec 0020) gains three lines:
  - start new work with `megamono worktree add`, or `megamono worktree setup` in a worktree you were given;
  - don't run `nx reset` without being asked;
  - if `megamono cache status` reports `nx-cache-fallback`, say so rather than working around it.
- **Tools that create worktrees:** a tool can call `megamono worktree setup --json` when it creates one in a Megamono workspace, and `megamono worktree remove --json` when its branch has merged. Both print a plan and a result the tool can show.

## Docs

- **A "Worktrees" page** in the docs on megamono.com (`/docs/getting-started/worktrees`): why worktrees, `worktree add` and `setup`, how the shared cache works, the settings, sandboxes, and cleaning up.
- **The Cargo and Apple plugin pages** say what their targets cache and what they don't.

## Open decisions

| #   | Question                                                          | Default                                                                                                 |
| --- | ----------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| 1   | Where `worktree add` puts worktrees                               | One sibling folder, `../{repo}.worktrees/<branch>`, configurable                                        |
| 2   | Default `cache.maxSize`                                           | `20GB`                                                                                                  |
| 3   | Turn on pnpm's global virtual store by default in new workspaces? | No: opt in while pnpm calls it experimental                                                             |
| 4   | Default for `worktrees.rust`                                      | `per-worktree`; doctor suggests `sccache` once a workspace has two or more worktrees and a Rust project |
| 5   | When to narrow the Apple `outputs` and cache Rust tests           | 0.1.0, because it's the largest saving, with the one-time miss explained by the migration               |
| 6   | Should `worktree remove` delete merged branches by default?       | No; `--delete-branch` opts in                                                                           |

## Acceptance criteria

1. **Sharing:** in a fixture with a main checkout and two worktrees on Nx 23.2 or later, a task run in one worktree is a cache hit in the other. `megamono cache status` reports one shared location for all three.
2. **Opt-outs:**
   - Adding `"cacheDirectory": ".nx/cache"` to `nx.json` makes `status` report `nx-cache-directory-set`, and tidy's plan removes it.
   - Setting `NX_CACHE_DIRECTORY` in a committed `.env` reports `nx-cache-env-set` with the file name.
3. **Fallback:** running with `HOME` pointed at a read-only folder reports `nx-cache-fallback`. A health run doesn't put it in the issue.
4. **Cargo results:**
   - `test` run on a Rust project in one worktree is a cache hit in a second one with a fresh `.nx/cargo`, and the entry holds no build files.
   - Changing a path dependency, `Cargo.lock` or the toolchain misses the cache.
   - `build` isn't cached. With caching turned on for a fixture project, it stores only the binary: no `deps/`, `incremental/` or `build/`.
5. **Apple outputs:** building an app target stores only the `.app` in the cache, and building a Swift package stores only its products.
6. **sccache:** with `worktrees.rust: "sccache"` and sccache installed, a clean build in a second worktree shows sccache hits. Without sccache it builds normally, with one warning.
7. **`worktree add`** creates the worktree under `worktrees.directory`, copies the listed files without overwriting, installs, and prints `status`. Running `setup` again changes nothing.
8. **`remove` and `prune`:**
   - They refuse dirty or unpushed worktrees, and ones with changed local settings or commits that nothing else has.
   - They stop the worktree's daemon.
   - Their `--json` plan lists every path they would delete before `--yes`.
9. **`cache verify`** reports a database row whose folder is missing (made by deleting one cache folder in the fixture), and changes nothing.
10. **Docs and guidance:** the agent guidance and the Worktrees guide match the commands' `--help --json`.

## External references

- <https://nx.dev/docs/kb/change-cache-location>
- <https://nx.dev/docs/reference/environment-variables>
- <https://github.com/nrwl/nx/pull/36514>
- <https://github.com/nrwl/nx/issues/36675>
- <https://github.com/nrwl/nx/issues/36898>
- <https://github.com/nrwl/nx/issues/37110>
- <https://pnpm.io/git-worktrees>
- <https://pnpm.io/global-virtual-store>
- <https://goals.rust-lang.org/2026/cargo-cross-workspace-cache.html>
