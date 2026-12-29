---
id: spec-megamono-0020
type: spec
status: accepted
visibility: internal
projects: [megamono]
topics: [agents, skills, generators, health, lifecycle]
summary: Defines the generated rules and repository map in AGENTS.md, project-level agent notes, skill discovery across agent tools, and the check that keeps them current.
date: 2026-11-19
supersedes: null
references:
  [
    spec-megamono-0000,
    spec-megamono-0002,
    spec-megamono-0004,
    spec-megamono-0005,
    spec-megamono-0006,
    spec-megamono-0008,
    spec-megamono-0011,
    spec-megamono-0014,
  ]
external_references: []
---

# 20 — Agent Instructions & Repository Map (`@megamono/plugin`)

## Premise

`spec-megamono-0004` makes `AGENTS.md` the entry point and lists what it contains: the repo shape, where to read and write, placement and dependency direction, the generator commands, and the conventions the linter enforces. The implementation writes much less. A fresh workspace gets two sentences of seeded guidance and a managed section that holds only the Affected CI note.

The rules themselves are enforced well. Tags, boundaries, the docs lifecycle and managed artifacts all fail `megamono:check` when broken. But an agent learns them by failing the check, not by reading them first. It explores the tree to find the layout, guesses a `scope:` tag, hand-writes a `project.json`, then spends a round trip on the check output. Every one of those is avoidable, because the answers already sit in committed state: the Nx graph, `megamono.json`, the generator collection and the installed skills.

This spec does four things:

1. Makes 0004's list concrete as two managed sections of `AGENTS.md`: fixed rules, and a map derived from the workspace.
2. Keeps the map current: generators re-render it, and `megamono:check` and health report it when it falls behind.
3. Adds short notes for platform projects, where an agent is most likely to guess.
4. Extends skill-name checks to every directory an agent tool reads skills from.

### Non-goals

- **No MCP server.** The deferral and promotion triggers in `spec-megamono-0005` stand. The map is plain Markdown that any agent reads without a protocol.
- **No model calls.** Rendering, checking and health stay deterministic.
- **No per-tool rule bodies.** `AGENTS.md` stays the single source (`spec-megamono-0002`). Megamono writes no Cursor rules, no `GEMINI.md` and no Copilot instruction files.
- **No rewriting of repository-owned text.** Everything outside the delimiters stays the repository's.

## Three layers in one file

| Layer               | Where in `AGENTS.md`   | Artifact ID           | Mode              | Changes when                                            |
| ------------------- | ---------------------- | --------------------- | ----------------- | ------------------------------------------------------- |
| Repository guidance | Outside the delimiters | none                  | repository-owned  | People edit it                                          |
| Megamono rules      | `instructions` section | `agents.instructions` | `managed-section` | The plugin is upgraded, or a module is adopted          |
| Repository map      | `map` section          | `agents.map`          | `managed-section` | The graph, `megamono.json`, generators or skills change |

Both sections use the existing `managed-section` contract from `spec-megamono-0014`. Megamono rewrites a section only while its installed hash matches. An edited section is preserved and reported. `workspace-eject --artifact=agents.map` makes the map repository-owned without affecting the rules.

The map is rendered from workspace state rather than from a fixed template, but it is still a `managed-section`, not `derived`. In registry schema 1, `derived` applies only to whole files. Adding a section-level derived mode would make older plugins reject the registry. The hash discipline already gives the behavior needed: regenerate freely while untouched, and never overwrite a person's edit.

Delimiters:

```text
<!-- megamono instructions start --> … <!-- megamono instructions end -->
<!-- megamono map start --> … <!-- megamono map end -->
```

The map section always comes immediately after the instructions section. Newly seeded files put repository guidance first: a `# Repository instructions` heading and a short paragraph that the team is expected to replace. Init appending to an existing `AGENTS.md` places both sections at the end, as today.

## The rules section (`agents.instructions`)

This section is fixed text, filtered by which modules are adopted. A part whose module is absent is left out rather than described as unavailable. Commands are rendered through the workspace's package-manager adapter (`spec-megamono-0000`); the examples below use npm. The npm form always has the `--` before `nx`, or npm takes flags like `-t` and `--type` for itself.

Contents, in order:

1. **Before you change anything.** With `docs`: read `docs/INDEX.md`, then the accepted specs for the projects you are touching, then their decisions, then any in-progress plan. Without `docs`: read `docs/DESIGN.md` and the repository guidance above. Before UI work, read `docs/DESIGN.md` and any `docs/design/` handoff; when a visual reference and an accepted spec disagree, follow the spec and report the discrepancy. This keeps the current seeded wording.
2. **Make structure with generators.** Create apps, libraries, databases and documents with the generators listed in the map. Never hand-write a `project.json`, path alias or tag set for a project a generator can create. If no generator fits, say so instead of improvising the structure.
3. **The rules the checks enforce** (`lint` adopted). A compact form of `spec-megamono-0006`:
   - one `type:` and one `scope:` tag per project;
   - one `platform:` tag on executable projects;
   - one `visibility:` tag on apps;
   - the type direction table (app → feature → ui | data → util);
   - scopes import themselves or `scope:shared`;
   - the platform rules, including "worker never imports node";
   - Nest feature naming;
   - `@megamono/*` only in root `devDependencies`.

   The section states that these rules are checked, so a failure is a signal to fix the structure, not to weaken the rule.

4. **Documents** (`docs` adopted):
   - Write documents through the `docs-*` generators, at the location `docs-placement` chooses.
   - Never edit an accepted spec or decision to match the code; run `drift-check` and report.
   - Run `megamono-docs:index` after adding or retitling a document.
5. **Before you finish.** The finishing commands, in the order they are cheapest to fail. The exact target names come from the map, because a workspace may not have every target.
6. **Affected CI** (`ci` adopted). The current paragraph, unchanged.
7. **When this file and a check disagree, the check wins.** Report the mismatch, so the instructions can be fixed.

Budget: at most 2.5 KB. The rules section says how to work; the map says what is here.

## The repository map (`agents.map`)

### Inputs

The map is rendered from committed state only, read through the same resolved-graph path that `megamono:check` uses:

- **The resolved Nx graph:** project names, roots, `projectType`, tags and target names.
- **`megamono.json`:** package manager, `ports`, `services` (runner and service names only), `databases` (names, adapters and projects) and `platforms`.
- **The published generator collection,** filtered by the availability registry in `spec-megamono-0000`. Only generators that resolve in this workspace are listed. Gated and reserved names never appear.
- **Installed skills:** the `name` and `description` front matter of every `SKILL.md` under `.agents/skills`, whether managed, ejected or third-party.
- **`docs/INDEX.md`**, if present: the IDs of accepted specs per project.

It never reads environment files, secrets, Git history or the network, and it never includes absolute paths, timestamps or user names. Because the inputs are already committed, the map discloses nothing the repository does not already contain.

### Contents

```markdown
<!-- megamono map start -->

## Repository map

Generated by Megamono from the project graph and megamono.json. Run `npm exec -- nx run megamono:agents` after changing structure by hand; `megamono:check` reports this section when it is out of date.

### Projects

| Project             | Root                | Type           | Platform | Port | Specs |
| ------------------- | ------------------- | -------------- | -------- | ---- | ----- |
| acme-site           | apps/site           | app (public)   | web      | 4201 | —     |
| acme-web            | apps/web            | app (internal) | web      | 4200 | —     |
| acme-api            | apps/api            | app (internal) | node     | 3000 | —     |
| acme-nest-accounts  | libs/nest-accounts  | feature        | node     | —    | —     |
| shared-ui           | libs/ui             | ui             | web      | —    | —     |
| acme-prisma-primary | libs/prisma/primary | data           | node     | —    | —     |

Scopes: `acme`, `shared`. Platform notes: none.

### Services

Runner: Springbar (`springbar.toml`). Services: postgres. Database `primary` (Prisma) lives in `acme-prisma-primary`.

### Add structure with

| To add     | Run                                                                                     | Values                                                                   |
| ---------- | --------------------------------------------------------------------------------------- | ------------------------------------------------------------------------ |
| An app     | `npm exec -- nx g @megamono/plugin:app --type=<type> --scope=<scope>`                   | type: web, site, api, worker, mobile, desktop, apple, android, extension |
| A library  | `npm exec -- nx g @megamono/plugin:library --name=<name> --scope=<scope> --type=<type>` | type: feature, ui, data, util                                            |
| A database | `npm exec -- nx g @megamono/plugin:database --name=<name> --adapter=<adapter>`          | adapter: prisma, drizzle                                                 |
| A document | `npm exec -- nx g @megamono/plugin:docs-<kind>`                                         | kind: spec, decision, plan, research, audit                              |

### Skills

| Skill            | Use when                                       |
| ---------------- | ---------------------------------------------- |
| structure-review | Before a cross-project or architectural change |
| docs-placement   | Before creating any document                   |
| …                | …                                              |

### Verify

1. `npm exec -- nx run megamono:check`
2. `npm exec -- nx affected -t lint typecheck test build`
3. `npm exec -- nx run megamono-docs:validate` when documents changed

<!-- megamono map end -->
```

The example is illustrative; the fixtures in the acceptance criteria are what bind it. Rules for each part:

- **Projects:**
  - One row per project, sorted by scope, then type order (app, feature, ui, data, util), then name. E2e projects are left out.
  - The Specs column lists accepted spec IDs whose `projects` include that project.
  - A "Notes" column appears only when at least one project has a project-level note (below); it links to that file.
- **Generators:**
  - The table lists only generators that resolve, with their real enum values read from each generator's schema, in the Values column.
  - Option names come from the schema, never from this spec. If a schema changes, the map changes with it.
- **Skills:** the Use-when text is the first sentence of the skill's `description`, cut at 100 characters on a word boundary.
- **Verify:**
  - Only targets that exist on at least one project are named.
  - `megamono-docs:validate` appears only when the docs project exists.
- **Ordering and format:** stable throughout. Rendering twice from the same state produces identical bytes. Every table cell escapes `|`, so a value can never split a row.

### Budget and large workspaces

The map section stays under 8 KB.

- **More than 40 projects:** the Projects table becomes one row per scope with project counts by type, followed by the command that lists the rest: `npm exec -- nx show projects --projects="tag:scope:<scope>"`. Every other part is unchanged.
- **Still over 8 KB:** the Skills table drops to names only.
- **Still over 8 KB with 40 projects or fewer:** the Projects table also becomes one row per scope.
- **Still over 8 KB after that:** the Projects table becomes the number of projects and the command that lists them, `npm exec -- nx show projects`. The Skills table becomes the number of skills and where they are.
- **Order of these steps:** fixed, and covered by fixtures, so the cut-over point never surprises anyone.

The budget exists because every major agent tool loads the root instruction file into context on every session. A map that costs more context than it saves defeats itself.

## Keeping it current

### The `megamono:agents` target

| Item           | Contract                                                                                                     |
| -------------- | ------------------------------------------------------------------------------------------------------------ |
| Executor       | `@megamono/plugin:agents-sync`, registered on the `megamono` project as `agents`, `cache: false`             |
| Default        | Re-render both sections; write each one only if its installed hash matches; refresh registry hashes          |
| `--check`      | Write nothing; exit `1` and print a per-section summary when either pristine section differs from its render |
| Edited section | Leave it unchanged; print the `workspace-eject` command; exit `0` without `--check`, `1` with it             |
| Ejected        | Skip silently                                                                                                |

It is an executor, not a generator, because it reads the resolved graph, which is the same reason `megamono-docs:index` is an executor. It supports the error classifications in `spec-megamono-0000`.

### Generators re-render the map

Every Megamono generator that changes the graph re-renders `agents.map` as its last file step, inside the same plan and dry-run. That covers `app`, `library`, `database`, `content-lib`, `emails-adopt`, `convert`, the platform plugins' generators, and `workspace-init`.

The re-render follows the same hash rule. A dry run shows the map diff with the rest of the plan.

Generators that Megamono does not own, such as `@nx/react:library` or a hand-written project, cannot do this. The check covers them.

### Check and health

- **`megamono:check`:**
  - Renders the map in memory and compares it with the pristine section.
  - A mismatch is the finding `agents-map-stale`, naming the fix `npm exec -- nx run megamono:agents`.
  - It is a warning locally and an error under `--ci` or `CI=true`, so a pull request cannot merge with a stale map. Local work is never blocked mid-change.
  - The same comparison runs for the rules section when the plugin version changes, as `agents-instructions-outdated`.
  - The same comparison runs for project notes, as `agents-notes-stale`. It's a warning locally and an error under `--ci` or `CI=true`. Health reports it through `spec-drift`, with the fingerprint `agents-notes:stale`.
- **Health:**
  - Reports through the existing `spec-drift` check, with fingerprints `agents-map:stale` and `agents-instructions:outdated`.
  - Edited sections use the existing managed-artifact fingerprints.
  - No sixth health check is added (the precedent in `spec-megamono-0005`).

## Project-level notes

### Why only some projects

The map tells an agent where a project is and what it may import. It does not tell it how to build an Xcode scheme, which manifest drives Cloudflare binding edges, or which files a platform tool regenerates. Those details differ from the JavaScript defaults an agent will otherwise assume.

By default, notes are written for projects tagged:

- `platform:apple`, `platform:rust`, `platform:worker`, `platform:extension`, `platform:mobile` or `platform:php`;
- and any project whose targets are inferred by a Megamono platform plugin.

A project at the root of the repository gets no note, because its `AGENTS.md` is the root file.

A PHP project gets its note once it has a `composer.json`, because Laravel's setup needs an empty folder. After `setup`, the check asks for `megamono:agents`.

`megamono.json` takes `agents.projectNotes: "platform" | "all" | "none"`, defaulting to `"platform"`. The setting is optional and additive in the schema.

### Contents and ownership

Each note is `<projectRoot>/AGENTS.md`. It holds one managed section with the ID `agents.project.<slug>`, where the slug is the project name lowercased, with `@` dropped and `/` replaced by `-`. That satisfies the artifact ID pattern and stays stable when the project moves. Any other character that an artifact ID can't hold becomes `-`. When two names give the same slug, or another project's note still has the ID, the slug ends in `-` and an eight-character hash. An edited or ejected note keeps its ID when its project is renamed.

The section contains:

- **What it is:** one line from the plugin, such as "Xcode app discovered from `Acme.xcodeproj`".
- **Run it through Nx:** the inferred target names with one line each, taken from target metadata, so an agent never calls `xcodebuild`, `cargo` or `wrangler` directly when a target exists.
- **Don't hand-edit:** files the platform tool owns or regenerates, supplied by the plugin. Each plugin owns its list; this spec does not enumerate them.
- **What changes the graph:** for example, Wrangler bindings in `wrangler.jsonc` create graph edges, so editing them means running `megamono:check`.
- **Specs:** the accepted spec IDs for the project.

Text outside the section is the repository's, as at the root. The same file also gets a managed `CLAUDE.md` pointer (`@AGENTS.md`, ID `agents.project-pointer.<slug>`) unless a `CLAUDE.md` already exists there. Notes are re-rendered by `megamono:agents` and checked like the map.

### Reach

Nested instruction files are not read the same way by every tool (see the discovery table below). That is why the root map remains the guaranteed channel: its Notes column points to every project note, so an agent that never loads nested files still finds them. Nested files are an addition, never the only place a rule lives.

## Skill discovery across agent tools

### Discovery table

Checked against each tool's documentation on 2026-11-19, and the Grok Build row and OpenCode's `AGENTS.md` support on 2026-12-22. The fixture suite treats a change in any row as a compatibility failure, as `spec-megamono-0005` already does for Codex and Claude Code.

| Tool                                   | Project skill directories                                                                                                                                                                                                                                              | Reads `AGENTS.md`                                                                                                 |
| -------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| Codex                                  | `.agents/skills`, from the working directory up to the root                                                                                                                                                                                                            | Yes                                                                                                               |
| Claude Code                            | `.claude/skills`, from the working directory up to the root                                                                                                                                                                                                            | Through the `CLAUDE.md` pointer                                                                                   |
| Grok Build (Cursor until Nov 30, 2026) | App: `.agents/skills`, `.cursor/skills`, at any depth, plus `.claude/skills` and `.codex/skills`. `grok` in the terminal: `.grok/skills`, `.claude/skills`, `.agents/skills`, and `.cursor/skills` when compatibility is on, from the working directory up to the root | App: at the root and in subfolders. `grok`: from the root down to the working directory. `.cursorrules` is legacy |
| OpenCode                               | `.opencode/skills`, `.claude/skills`, `.agents/skills`, from the working directory up to the root                                                                                                                                                                      | Yes, from the working directory up                                                                                |
| Gemini CLI                             | `.gemini/skills` and `.agents/skills`; the `.agents` alias wins on a name clash                                                                                                                                                                                        | Only when `context.fileName` includes it                                                                          |
| GitHub Copilot                         | `.github/skills`, from the working directory up to the root, plus `.claude/skills` and `.agents/skills`                                                                                                                                                                | CLI: `AGENTS.md`, `CLAUDE.md` and `GEMINI.md`, at the root and nested                                             |

Sources for the rows checked on 2026-12-22:

- **Grok Build app:** [skills](https://docs.grok.com/build/agents-window/skills) and [rules](https://docs.grok.com/build/agents-window/rules).
- **`grok` in the terminal:** xAI's two sources disagree. The [user guide in its source](https://github.com/xai-org/grok-build/blob/2bdd1d6a6369de0e8c68132ea4539e9abd9e14a8/crates/codegen/xai-grok-pager/docs/user-guide/08-skills.md) lists all four directories. The [docs site](https://docs.grok.com/build/features/skills-plugins-marketplaces) lists only `.grok/skills` for projects, plus Claude Code's skills through compatibility. The row follows the user guide. `AGENTS.md` support is in its [project rules](https://docs.grok.com/build/features/project-rules).
- **OpenCode:** [rules](https://opencode.ai/docs/rules/).

### What follows from it

1. **`.agents/skills` already reaches every listed tool except Claude Code,** and the `.claude/skills` link covers Claude Code. Megamono adds no per-tool copies of its skills.
2. **Two kinds of duplicate are possible, and only one is real:**
   - **Same directory, two paths:** Grok Build, OpenCode and Copilot read both `.claude/skills` and `.agents/skills`, which resolve to one directory. Whether each tool dedupes by real path is not documented. The fixture records what each tool lists. If one lists a skill twice, that is reported upstream and noted here; the link stays, because Claude Code needs it.
   - **Same name, different files:** Nx's AI agent setup writes its own skills into per-tool directories (`.cursor/skills`, `.opencode/skills`) alongside `.agents/skills`. This repository has `nx-generate` in all three. Copies of one skill can then drift apart in a single tool's view.
3. **Name checks cover every directory in the table.** Today, `megamono:check` and the init survey check uniqueness only under `.agents/skills`. They extend to every directory in the table, resolve real paths first, and classify what they find:

   | Finding                | Meaning                                       | Severity                                                           |
   | ---------------------- | --------------------------------------------- | ------------------------------------------------------------------ |
   | none                   | Same real path through two directories        | n/a                                                                |
   | `skill-duplicate-copy` | Same name, identical content, different files | Warning                                                            |
   | `skill-duplicate-name` | Same name, different content                  | Error when a Megamono managed skill is involved; warning otherwise |

   A skill in one project is compared with same-named skills in its parent folders, up to the root. It doesn't clash with one in a sibling project.

   Each finding names the files and, where known, the tool that owns the copy (for example "written by `nx configure-ai-agents`"). Megamono never deletes or rewrites another tool's files.

4. **Gemini CLI reads `AGENTS.md` only when configured to.** When `.gemini/settings.json` exists and its context file names exclude `AGENTS.md`, the survey and check report `agents-gemini-context`, a warning, with the setting to add. Megamono does not write Gemini settings: the registry cannot own part of a JSON file. Only `context.fileName` counts. Some files, including this repository's, use a top-level `contextFileName` key, which Gemini CLI mapped to `context.fileName` up to [0.23.0](https://github.com/google-gemini/gemini-cli/blob/v0.23.0/packages/cli/src/config/settings.ts) and has ignored since [0.24.0](https://github.com/google-gemini/gemini-cli/blob/v0.24.0/packages/cli/src/config/settings.ts).
5. **Cursor rules,** which Grok Build inherits: a substantive `.cursorrules` or `.cursor/rules/*` that repeats `AGENTS.md` is reported as duplicated instructions (`spec-megamono-0014` already does this for `.cursorrules`). Megamono writes no Cursor rules.

## Megamono's own repository

This repository should be the first and strictest user of all this.

- **Migrate the root `AGENTS.md`.** It still uses the legacy `<!-- megamono affected CI -->` marker, which has no end delimiter. Run `workspace-init --only=agents` through the existing legacy-marker migration, which adds both sections. Keep Nx's own `<!-- nx configuration -->` block in place: it is Nx's managed section, and Megamono leaves it alone.
- **Write the repository guidance by hand,** above the sections and short, pointing at specs rather than restating them:
  - this is the Megamono source repository, and `spec-megamono-0000` is the package map and command contract;
  - the definition of done for a change here: `release:check`, `packages:check-exports`, `tooling:check` and the relevant compatibility fixtures;
  - packed output, not source aliases, is what the fixtures test;
  - never publish from a laptop; release goes through the guarded workflow.
- **Resolve the duplicate Nx skills** according to decision E2 below. Then `megamono:check --ci` passes with no `skill-duplicate-*` findings.
- **Bring `spec-megamono-0000` up to date:** it lists canonical generator names that omit `library`, `library-entrypoint`, `emails-adopt`, `adoption-policy` and `playstack-integrate`, all of which are in the published collection. The map renders from the collection, so this is documentation drift, not a blocker. Fixing it is part of this work.

## The docs page

megamono.com gets one page, `/docs/working-with-agents`, using the docs page template. It explains:

- what `AGENTS.md` holds and which parts are Megamono's;
- how to keep the map current;
- which tools read what (the discovery table, in plain words);
- the skills and when to use them;
- how to eject a section.

The site's canonical description promises "organized for people and agents", and this page is what backs that claim. The Removing Megamono page's "AGENTS.md and the docs folder" row gains one sentence: the managed sections become ordinary text once Megamono is removed.

## V1 decisions

- `AGENTS.md` remains the single instruction source. Megamono writes `CLAUDE.md` pointers only, and no other per-tool instruction file.
- The rules and the map are separate `managed-section` artifacts, `agents.instructions` and `agents.map`. Registry schema 1 is unchanged.
- The map is rendered from committed state only, deterministically and within budget, and it is re-rendered by every Megamono generator that changes the graph.
- A stale map is a warning locally and an error in CI.
- Project notes default to platform projects. The root map links every note.
- Skill-name checks cover every discovery directory, by real path, and never touch another tool's files.

## Open decisions

| ID  | Question                                                                                                                                                                                                                                                                                                                                 | Default if unanswered                                                                                                                       |
| --- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| E1  | Accept this spec as written?                                                                                                                                                                                                                                                                                                             | **Settled:** accepted. MM-079 sets the status when it copies the spec in.                                                                   |
| E2  | Nx writes copies of its skills into `.cursor/skills` and `.opencode/skills`, but every listed tool now reads `.agents/skills`. In this repository, delete the per-tool copies, or keep them and accept the warnings? In new workspaces, should `create-megamono` pass an explicit Nx AI-agent choice instead of relying on Nx's default? | Delete the copies here. `create-megamono` passes an explicit choice that installs Nx's skills into `.agents/skills` only, if Nx offers that |
| E3  | Project notes for platform projects only, or every project?                                                                                                                                                                                                                                                                              | Platform projects only                                                                                                                      |
| E4  | Should a stale map fail CI, or only warn?                                                                                                                                                                                                                                                                                                | Fail under `--ci`                                                                                                                           |

## Risks

- **Context cost.** Every session loads the root file. The budgets are hard limits with fixtures, not guidelines.
- **Noise.** If the map is stale after every hand-made change, people will eject it. Re-rendering from every Megamono generator, and naming one fix command, keeps that rare.
- **Tool churn.** Agent tools add and rename discovery directories often. Every row is dated and backed by a fixture, and a changed row is a compatibility failure, not a silent assumption.
- **False authority.** A wrong map is worse than none. It renders only from the inputs above, and "the check wins" is stated in the file itself.

## Acceptance criteria

- A fresh `create-megamono` workspace for each supported package manager contains both sections. Each section matches its snapshot byte for byte. Running `megamono:agents` again produces no diff.
- Adding an app or library with a Megamono generator updates the map in the same run, and the dry run shows the map change.
- Adding a library with `@nx/js:library` leaves the map stale:
  - `megamono:check` warns locally and fails with `--ci`, naming `megamono:agents`;
  - after running `megamono:agents`, both pass.
- Editing the map by hand:
  - `megamono:agents` leaves the edit unchanged and names the eject command;
  - after `workspace-eject --artifact=agents.map`, the map is never rewritten or reported again.
- A workspace with 41 projects renders the per-scope form. The section stays under 8 KB at 200 projects.
- An `agents,skills`-only adoption omits the docs and lint parts of the rules section and the Specs column, and passes `megamono:check`.
- The `nx-apple`, `nx-cargo` and `nx-cloudflare` fixtures each get a project note with the inferred target names and a `CLAUDE.md` pointer. A web library gets none under the default setting.
- Duplicate-skill fixtures:
  - a same-real-path link produces no finding;
  - an identical copy in `.cursor/skills` warns;
  - a different file with a managed skill's name fails;
  - each finding names its files.
- A `.gemini/settings.json` without `AGENTS.md` in its context file names produces `agents-gemini-context`.
- The render reads no environment file and makes no network or model call. Its output contains no absolute path or timestamp.
- Megamono's own repository passes `megamono:check --ci` with both sections current and no `skill-duplicate-*` findings.
