---
id: spec-megamono-0002
type: spec
status: accepted
visibility: internal
projects: [megamono]
topics: [generators, bootstrap, nx, agents, lint, positioning, testing]
summary: Defines the new-workspace bootstrap flow, supported prompts, emitted structure, and integration boundaries.
date: 2026-08-23
supersedes: null
references:
  [
    spec-megamono-0000,
    spec-megamono-0004,
    spec-megamono-0005,
    spec-megamono-0006,
    spec-megamono-0007,
    spec-megamono-0012,
    spec-megamono-0014,
  ]
external_references: []
---

# 02 — `create-megamono`

## Why this exists as a binary

The workspace-local Nx plugin remains the implementation authority. The dedicated `megamono` binary is the ergonomic dispatcher for those generators in an existing workspace, while `create-megamono` is the pre-Nx bootstrap entry point. Neither command owns a second copy of repository mutation behavior.

Bootstrapping a _new_ repo cannot begin as an Nx generator because Nx is not installed yet. `create-megamono` therefore establishes the minimal workspace and exact dependencies, then invokes the same `@megamono/plugin:app` and `workspace-init` primitives exposed by `megamono add` and `megamono init`.

It is also the piece Nx structurally cannot take. `create-nx-workspace --preset` already scaffolds apps and libs. What it does not do — and has no opinion about — is the agent substrate: `AGENTS.md`, skills, the docs IA, `DESIGN.md`. That's the differentiated surface.

## Shape: guided, not preset

Not a fixed preset. A guided setup that asks a handful of good questions and composes the answer.

The application question begins with a one-line overview of every supported type so a contributor does not need prior Nx or Megamono vocabulary. The maintained descriptions distinguish product web apps, public sites, APIs, edge workers, Expo mobile apps, Tauri desktop apps, native Apple apps, and browser extensions. Selection remains one quick comma-separated answer.

Each answer uses `type` or `type:name`. A bare type accepts its conventional name and root (`web` → `apps/web`); the optional name creates a distinct instance (`web:admin` → `apps/admin`). Every type is repeatable, including `extension:extension-grids extension:extension-guides`. Names are normalized slugs and must be unique across the workspace because the name determines the root, Nx project identity, generated e2e identity, port assignment, and Springbar candidate. Unknown plural types receive a singular correction rather than being interpreted as a separate collection syntax.

The design tension is a combinatorial matrix that becomes unmaintainable. The line:

- **Fixed (the opinionated spine):** docs and agent structure, conventions, lint rules, library boundaries, release mechanics, and maintained framework presets. The Next preset fixes Pages Router, `src/`, ESLint, and Playwright as explicit generator inputs rather than inherited Nx defaults.
- **Variable:** which platforms are in play, whether there's a Nest API, which services, which integrations, which web styling renderer seeds the app-owned billboard, and whether the workspace uses npm, pnpm, Yarn, or Bun. npm is the default per `spec-megamono-0000`.

### Adaptive prompting

The general principle for the whole generator suite:

> **Infer when the answer is unambiguous. Ask when it isn't. Always allow an override flag.**

Nothing is more irritating than a tool interrogating you about something it could have worked out from the graph.

## The multi-app gap

`create-nx-workspace` today gives you either a `packages/` directory for an npm monorepo, or scaffolding for **a single app**. Everything after that is manual.

Megamono guides through **multiple apps and services up front**:

```
? What are you building? (space to select, enter to confirm)
  ◉ Web app (Next.js, Pages Router)
  ◉ API (NestJS)
  ◉ Worker
  ◯ Mobile (Expo)
  ◯ Desktop (Tauri)
  ◯ Apple native (Swift)
  ◯ Marketing site
```

Then services:

```
? Which services does this project need?
  ◉ PostgreSQL 17
  ◉ Redis
  ◯ ClickHouse
  ◯ Typesense
```

Then conventions, then integrations.

### V1 app outputs

The repository name becomes the package scope and default project-name prefix after normalization. Each selected surface emits one project:

| Selection    | Default project  | Implementation                                                                                                     |
| ------------ | ---------------- | ------------------------------------------------------------------------------------------------------------------ |
| Web app      | `<repo>-web`     | Next.js Pages Router app under `apps/web`, with selected styling and Playwright e2e                                |
| API          | `<repo>-api`     | Thin Nest app under `apps/api`, with Jest/Supertest e2e                                                            |
| Worker       | `<repo>-worker`  | TypeScript Cloudflare Worker under `apps/worker`                                                                   |
| Mobile       | `<repo>-mobile`  | Expo app under `apps/mobile`                                                                                       |
| Desktop      | `<repo>-desktop` | Tauri app under `apps/desktop`, registered through `@megamono/nx-cargo`                                            |
| Apple native | `<repo>-apple`   | SwiftUI app under `apps/apple`, registered through `@megamono/nx-apple`; Apple platforms are explicitly selectable |
| Marketing    | `<repo>-site`    | Next.js Pages Router app under `apps/site`, with selected styling and Playwright e2e                               |

At least one app is required. Selecting Desktop or Apple installs the matching inference plugin. App names and directories have explicit override flags; collisions are detected before any files are written.

### Maintained Next preset

Megamono does not hand control to Nx's nested interactive prompts. It gathers Megamono-level intent before the transaction and invokes every upstream generator with explicit options so an Nx upgrade cannot silently change a scaffold. V1's maintained Next preset is:

- Pages Router (`appDir=false`)
- a `src/` directory
- a selected billboard renderer: Chakra UI, Emotion, Tailwind CSS, Panda CSS, StyleX, CSS Modules, or dependency-free inline styles
- ESLint with the generated project covered by Megamono's root structural rules
- Playwright e2e in a sibling `<app>-e2e` project

Chakra is the suggested greenfield answer and emits a small repository-owned Chakra system module, but it is not a Megamono requirement. Tailwind is the underlying choice for shadcn/ui-style repositories and Panda is the underlying choice for Park UI-style repositories; Megamono need not identify the higher-level component catalog to render a compatible billboard. Existing-workspace adoption records a detected supported styling tool as `scaffolding.web.styling` and otherwise records `auto`. This value guides future scaffolds and is never a lint or health invariant. Explicit `--styling` always wins, interactive creation asks once, and non-interactive `auto` safely falls back to CSS Modules.

Every billboard template becomes application-owned immediately. A repository may replace it, add a component system, or use a different styling tool without an exception record. StyleX support uses its maintained Babel/PostCSS integration rather than the deprecated Next-specific plugin. Panda, Tailwind, and StyleX are covered by packed generated-workspace build fixtures before their compatibility pins are promoted.

The Nx placeholder page is replaced by a repository-owned onboarding billboard. It names the generated workspace and requested surfaces, explains the Megamono workflow (apps as composition roots, feature libraries, tags and boundaries, docs as intent, generators for structure, and `megamono:check` before commit), links to the emitted documentation entry points, and introduces Commune's Megamono, Playstack, and Springbar development tools. It performs no telemetry or runtime calls, does not require a private Playstack package, uses no secret or machine-specific value, and is deliberately easy to replace. The generated Playwright test verifies its heading, onboarding guidance, and outbound tool links rather than Nx placeholder copy.

All seven styling renderers share the Commune editorial design: a black canvas,
white headings, gray supporting copy, Helvetica-compatible system fonts, a
blue/yellow/red edge stripe, numbered sections, and generous responsive spacing.
Surfaces, services, commands, and tool links use open rows rather than rounded
cards or yellow badges. The stripe and section ordinals are decorative; document
headings and keyboard-accessible links carry the page structure. No remote font
or image asset is needed. The starter is application-owned and does not restyle
pages in an existing workspace when the Megamono package is upgraded.

The billboard and selected styling starter, Nest feature library, project tags, ports, linting, and test setup are assets and operations of `@megamono/plugin:app`; `create-megamono` only selects the maintained inputs. Creating a workspace with an app and adding the same app type to an initialized empty workspace must produce equivalent project contracts after normalization of workspace name and path.

New Nest applications explicitly enable ESLint and emit their Jest/Supertest e2e project. Greenfield lint violations are errors. Existing-workspace adoption and conversion retain their separate warning-first migration contract.

Generated servers use stable, non-overlapping high ports derived from the normalized workspace scope. API, site, and web keep their conventional offsets; additional named instances of a type receive deterministic subsequent offsets. Ports are recorded by instance name. This reduces collisions when several generated workspaces run on one machine and prevents an e2e suite from silently connecting to the wrong application. Every e2e command owns its server lifecycle, refuses to reuse an unknown process on that port, and runs as a separate verification step so Nx tears it down before starting the next suite. `PORT` controls both the server and test client, while `BASE_URL` remains available for testing an externally hosted Next application.

The desktop preset emits a minimal Tauri 2 application directly through `@megamono/plugin:app`, avoiding a second host-filesystem scaffold that cannot participate in Nx dry-run or conflict preflight. The JavaScript package, Cargo package, Tauri product, and inferred Nx project are all named `<repo>-desktop`; the application identifier is `com.<repo>.desktop`; `apps/*` is registered in the selected workspace format; and `@megamono/nx-cargo` is added to `nx.json` with `scope:<repo>` and `tauriTargetName:tauri-build`. The distinct target name preserves the `tauri` script without colliding with the cacheable inferred Tauri build. Every JavaScript and Rust dependency is emitted at its exact tested compatibility pin before installation or graph construction.

### Apple platform selection

`create-megamono` accepts `--apple-platforms=ios,ipados,macos,watchos,tvos,visionos`,
`--apple-target-layout=multiplatform|separate`, and
`--apple-device-family=universal|iphone|ipad`. The default Apple app always uses
`apps/apple` and project `<scope>-apple`: use `apple --apple-platforms=ios,macos`
to select platforms within one Xcode project. `apple:ios` and `apple:ios+macos`
are platform shorthands that preserve this same app root;
`apple:reader:ios+macos` explicitly names another app. Explicit global
platform flags override descriptor hints. Existing `apple` calls retain macOS.
Interactive creation asks for the Apple platforms and target layout. Dry-run and
resume retain the selected values and pass them through `@megamono/plugin:app`
to `@megamono/nx-apple:application`.

`--apple-project-name=Indie` independently selects `apps/apple/Indie.xcodeproj`
and the native target/scheme base name, preserving case. The Nx project remains
`<scope>-apple`. It forwards as `appleProjectName` through the app preset and
`xcodeProjectName` in the native generator; directory, bundle identifier and
architectural scope retain their own configuration. Unsafe path/extension names
are rejected before mutation.

One SwiftUI target can share iOS/iPadOS, macOS, tvOS and visionOS; watchOS is a
separate standalone target. Separate layout creates platform-specific targets
and schemes sharing sources. iPadOS uses the iOS SDK and iPad device family.
Generated Xcode settings contain each selected SDK and deployment minimum,
conditional macOS settings/test-host paths, and only macOS window sizing.
Inferred execution uses generic simulator builds, an available compatible
simulator UDID for tests, and Release device archives. Explicit destination
settings remain authoritative. Extension and embedded companion targets are
separate follow-up work, not implicit parts of selecting an Apple platform.

### CLI contract

```text
npx create-megamono <name> [type|type:name ...]
  --directory <path>
  --apps web,api,worker,mobile,desktop,apple,site,extension
  --services postgres,redis,clickhouse,typesense
  --database-adapter prisma|drizzle|none
  --styling chakra|emotion|tailwind|panda|stylex|css-modules|inline
  --database-name <name>
  --service-runner none|springbar
  --integrations sentry
  --interactive true|false
  --install true|false
  --package-manager npm|pnpm|yarn|bun
  --local-packages registry|yalc
  --verify none|config|build
  --cleanup-on-failure
  --dry-run
```

Positional descriptors and `--apps` are equivalent application-selection surfaces and cannot be mixed in one invocation. `--apps` remains comma-separated and accepts the same `type:name` grammar for automation compatibility. Defaults are `--database-adapter=none`, `--service-runner=none`, no integrations, `--install=true`, `--package-manager=npm`, `--local-packages=registry`, and `--verify=config`. Interactive creation offers Prisma, Drizzle, and no database toolkit as genuine choices, with Prisma marked recommended while it remains the fully verified baseline. A requested PostgreSQL service does not silently select an ORM. Non-interactive mode requires `name` and at least one app descriptor; all other omitted values use those defaults. `--verify=config` runs formatting, docs validation, `megamono:check`, and graph creation. `--verify=build` additionally runs build/test/lint targets for every generated instance and the e2e target for every named web, site, and API instance.

When a database adapter is selected, `create-megamono` invokes the same `@megamono/plugin:database` generator exposed by `megamono add database`. Database names are repository-defined normalized slugs, not a Megamono vocabulary: `primary` is only the interactive suggestion and non-interactive default when `--database-name` is omitted. Names such as `events`, `analytics`, and `identity` require no product change. Database scaffolding completes before the optional Playstack handoff so `playstack init` can bind package-owned `database-schema` artifacts to an existing named target. Service selection remains independent: the adapter owns repository tooling, while Springbar owns any requested database service.

`--install=false` controls the committed destination state, not the private staging implementation. Generators require their exact tested toolchain, so creation hydrates and verifies the sibling staging workspace normally, removes every workspace `node_modules` directory, and then performs the atomic rename. Manifests, the selected package manager's lockfile, local yalc projections, and generated source remain intact, so the first install in the destination is reproducible. A no-install run never publishes a partially generated workspace merely to avoid temporary bootstrap dependencies.

`--local-packages=yalc` is a development-only override for exercising unpublished Megamono packages in integration repositories. Third-party scaffold dependencies still come from their exact compatibility pins. Before staging, the binary resolves `yalc dir` and requires the exact compatible versions of `@megamono/plugin` plus each selected platform plugin. It then adds those packages as local dev dependencies and hydrates their transitive registry dependencies with the selected package manager before invoking any generator. A missing executable, package, or exact version exits `3` without creating the staging directory. The default registry flow never reads the yalc store.

Repository contributors use `npm run yalc:publish` to rebuild and publish every local package into the user-wide yalc store. `npm run yalc:install-cli` performs that same publication, packs the resulting `create-megamono` artifact, installs the tarball globally, and smoke-tests the global executable. This makes `create-megamono <name> --local-packages=yalc` behave like an installed CLI while its generated workspace resolves unpublished `@megamono/*` packages through yalc. A bare `npx create-megamono` still resolves through the configured npm registry; the global development launcher is invoked directly as `create-megamono`.

For pnpm, bootstrap records the exact tested manager version and configures `allowBuilds` before adding plugins or invoking generators. The allowlist contains only lifecycle packages exercised by the pinned scaffold matrix and lives in the compatibility registry; an unlisted lifecycle script fails the transaction instead of being approved implicitly. After the last install step, bootstrap removes the approvals it pre-seeded for packages the final `pnpm-lock.yaml` does not contain (for example `workerd` without a Worker app); explicit denials and other policy entries are kept.

The integration prompt and flag enumerate only generators currently present in the published collection. Reserved names such as Fathom, Postmark, and Stripe are not accepted as bootstrap options until their availability gate in `spec-megamono-0000` passes.

## The Nest feature-library convention

Nest features live in feature-scoped libraries named `@[repo]/nest-[feature]`, composed into the main API module. Nothing substantive lives in the API app directory.

**This is the default. Do not ask.** It's a genuinely good pattern and being opinionated is the entire pitch. Leave it configurable in `megamono.json` for people who disagree; don't spend a prompt on it.

## Emitted agent files

| File              | Emit?                       | Notes                                                          |
| ----------------- | --------------------------- | -------------------------------------------------------------- |
| `AGENTS.md`       | **Yes — the single source** | Portable repository instructions                               |
| `CLAUDE.md`       | **Yes, as a pointer only**  | Imports/refers to `AGENTS.md`; never a second copy             |
| `DESIGN.md`       | **Yes**                     | See below                                                      |
| `.agents/skills/` | Yes                         | Canonical cross-agent skill source; see `spec-megamono-0005`   |
| `.claude/skills`  | Yes                         | Relative symlink to `.agents/skills` for Claude Code discovery |
| `docs/` IA        | Yes                         | See `spec-megamono-0004`                                       |

**Do not ship `AGENTS.md` and `CLAUDE.md` as separate opinions.** Two rule bodies mean divergence. `AGENTS.md` owns the content; `CLAUDE.md` contains only the supported import/pointer syntax.

`DESIGN.md` earns its slot specifically: the documented failure mode is a build straying from the design vision over time (the Prismark case). A design brief that lives in the repo and is read by the agent before UI work is a direct mitigation.

## Services & Springbar

`--springbar` is an opt-in shortcut for `--service-runner=springbar`. Supplying
it together with `--service-runner=none` is a usage error before staging.
Dry-run only prints the post-commit handoff; it does not contact Springbar.
An existing `springbar.toml`, including a symlink, is preserved without setup.
The create and existing-workspace CLIs share the MCP connector published at
`@megamono/cli/springbar`; neither implements a separate TOML emitter.

Springbar is a **first-party option**, and this is defensible rather than promotional: the scaffolder just created a set of services, and Springbar solves the "now run them" problem it created. That's completing a workflow.

If selected, the final post-commit step asks Springbar's MCP to inspect the generated workspace and then calls `setup_workspace` with the exact generated app candidates, requested services, tested versions, and named dependents. Megamono does not construct `springbar.toml`; Springbar owns and validates that format and materializes its configuration atomically.

Services bind to generated backend surfaces (`api` and `worker`) when either exists. If the workspace has no backend surface, they bind to all selected app candidates. Candidate names come from `inspect_candidates`, matched against the generated project names and `apps/<surface>` directories; an ambiguous or missing match refuses only the optional Springbar handoff rather than guessing.

If no runner is selected, service requirements remain in `megamono.json` and Springbar's MCP is not contacted. Service versions are explicit and never `latest`; PostgreSQL defaults to 17 while the other service versions come from `@megamono/plugin/compatibility.json`.

**Boundary:** _Megamono declares what services a project needs. Springbar runs them._ Megamono must not grow service orchestration.

## Integrations: category first, options within

The rule, modelled on Laravel Sail (pick your database, your search provider, your mailer — and nobody reads it as Laravel selling you anything, because the choices are genuine):

> **Offer the category. List real options. Own products earn their slot on merit, not by being the default.**

```
? Error monitoring
  ◯ None
  ◯ Sentry
```

The Sentry row appears only when its external fixture gate passes. Future categories such as analytics and response caching must offer genuine vendor alternatives before first-party products appear; reserved integration names are not displayed.

**What must not happen:** a setup wizard that offers Basemarks and Pregraph with no alternatives. Nothing about scaffolding requires analytics. The moment a developer smells placement in a setup flow, the tool loses the credibility that is the entire point of shipping it free.

Honest cross-promotion is the docs and the philosophy essay.

## Transaction and failure behavior

The binary creates the workspace in a sibling staging directory. It performs all scaffolding, installation, and requested verification there, then atomically renames the staging directory to the requested destination. The destination must not exist or must be empty. On failure, the destination is untouched and the staging directory is retained with `MEGAMONO-RECOVERY.md` and a machine-readable `.megamono-create-state.json`; `--cleanup-on-failure` may remove it. `create-megamono <name> --resume` (with the original `--directory`, if any) rebuilds the plan from the recorded normalized options, refuses when the plan's step IDs differ from the recorded ones or no step completed, reruns the failed step and continues. Both recovery files are removed before the atomic rename.

The optional Springbar MCP handoff runs only after that atomic commit because Springbar registers the final absolute workspace path. It is a post-bootstrap integration, not part of the filesystem transaction. An unavailable/read-only MCP, stopped Springbar daemon, or candidate mismatch leaves the successfully created workspace intact and prints an actionable retry payload; it never creates a second staging recovery directory or directly writes a partial Springbar manifest.

The binary never initializes or modifies an existing workspace. Existing Nx workspaces use:

```text
megamono init
```

The direct `@megamono/plugin:workspace-init` generator remains the repository-local automation surface. The CLI may optionally follow it with Playstack's own init and use yalc-published packages, as defined by `spec-megamono-0000` and `spec-megamono-0014`. Its survey, modular adoption, conflict, and recovery contract is normative in `spec-megamono-0014`.

Application generation is likewise delegated to `@megamono/plugin:app`. `create-megamono` may batch several explicit app invocations in its transaction, but it may not maintain private framework flags, source templates, project rewrites, tag rules, or port allocation logic. The packed equivalence fixture fails when create and add diverge.

That generator refuses a workspace already carrying `megamono.json` unless it is performing a schema migration.

## V1 decisions

- npm, pnpm, Yarn, and Bun are supported through their package-manager adapters. npm is the default. Creation records and pins the explicit choice; it never infers a different manager from globally available executables.
- Selecting `apple` requires macOS. On Linux it exits `3` before staging; other selections remain supported.
- The `create-megamono` binary creates new workspaces only. The separate `megamono init` dispatcher and its delegated `workspace-init` generator own existing workspaces.
- Every application selected during creation is produced by the same canonical `app` generator used by `megamono add app`.
- No analytics or first-party product integration is selected by default.
- Generated code targets the compatibility ranges in `spec-megamono-0000`; it never resolves unbounded `latest` versions.
- Upstream generators remain non-interactive. Maintained preset choices are explicit Megamono inputs; raw Nx prompt changes do not alter generated output.

## Acceptance criteria

- Every app selection alone, the all-app combination, and multiple named instances of one type pass `--verify=config` in a fresh fixture.
- A Prisma selection in an npm fixture and a Drizzle selection in a pnpm fixture pass adapter-native validation and database-target health alignment.
- Non-interactive creation with complete flags never reads stdin; missing required flags exits `4` before creating the destination.
- Dry-run and execution produce the same ordered plan.
- `--service-runner=springbar` places an `inspect_candidates` → `setup_workspace` handoff after the atomic commit; `runner=none` never contacts Springbar.
- The Springbar setup payload selects only requested generated apps, pins every requested service version, and binds services to API/worker candidates when present or all selected candidates otherwise.
- If Springbar is unavailable or candidate matching is ambiguous, workspace creation still succeeds and reports a retryable handoff without a partial `springbar.toml`.
- A forced failure during install or verification leaves the requested destination untouched and writes a recovery report in staging.
- Re-running against a non-empty destination exits `3` without modifying it.
- `AGENTS.md` contains the rules and `CLAUDE.md` contains only the pointer/import.
- No generated manifest uses an unbounded dependency range, and no secret value appears in generated files or process arguments.
- Generated Next apps use Pages Router under `src/`, render their onboarding billboard through the selected styling tool, and contain no Nx placeholder content.
- Packed build fixtures cover Tailwind, Panda, and StyleX in addition to the suggested Chakra path.
- Each generated Next app has a passing Playwright e2e project whose assertions cover the onboarding billboard; each generated Nest app has a passing Jest/Supertest e2e project.
- Generated application and e2e projects are covered by ESLint, Megamono structural rules, and the affected CI lint target.
- The onboarding billboard explains the Megamono workflow and links to Megamono, Playstack, Springbar, and Commune without telemetry or private runtime dependencies.
- The final workspace passes docs validation, structural checks, graph construction, and a selected-package-manager install from a clean cache.
