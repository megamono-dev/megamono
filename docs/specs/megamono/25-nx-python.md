---
id: spec-megamono-0025
type: spec
status: accepted
visibility: internal
projects: [megamono]
topics: [generators, integrations, graph]
summary: Adds @megamono/nx-python for uv projects and workspaces, with offline graph edges from uv sources, uv-run targets, a platform:python tag and an app/library generator.
date: 2026-12-04
supersedes: null
references:
  [
    spec-megamono-0003,
    spec-megamono-0006,
    spec-megamono-0020,
    spec-megamono-0022,
  ]
external_references: []
---

# 25 — Python (`@megamono/nx-python`, uv only)

## Premise

`spec-megamono-0003` kept Python "demand-driven", because supporting uv, Poetry and pip equally is a real tax. The demand has arrived:

- **AI and data services:** embeddings, evaluation jobs and model-serving APIs increasingly sit next to the web app and API in the same repo.
- **uv as the default:** most new Python projects now start with uv. It has a workspace model, a single lockfile, and dependency sources that point inside the repo.

This spec supports **uv only**:

- **What it covers:** uv projects and uv workspaces become Nx projects, linked in the graph, with uv-based targets and Megamono's tags, health and agent notes.
- **What it leaves out:** Poetry and pip-only projects. Survey reports them, but this spec doesn't model them.

### Non-goals

- **No Poetry, Pipenv, Hatch-only or `requirements.txt` support** in v1. Survey reports these as `python-unsupported-manager`.
- **No virtualenv management** beyond what `uv sync` does.
- **No Python framework generators** (Django, FastAPI). The app generator makes a plain uv project; framework choice is the user's.
- **No notebooks** as projects.

## Detection

`createNodes` on `**/pyproject.toml`. It skips `.venv/`, `node_modules/`, `dist/`, `build/` and `site-packages/`.

- **Which files count:** a `pyproject.toml` is a project when it has a `[project]` table and either sits under a uv workspace or contains `[tool.uv]` settings. A workspace-root `pyproject.toml` with only `[tool.uv.workspace]` is not itself a project.
- **Name:** `project.json` wins; otherwise `[project].name`, normalized to lowercase with hyphens.
- **Application or library:**
  - an application has `[project.scripts]`, a `__main__.py` in its package, or a `main.py` at its root;
  - anything else is a library.
- **Tags:**
  - applications get `platform:python`, `type:app`, `scope:<scope>` and `visibility:internal`;
  - libraries get `platform:python`, `type:util` and `scope:<scope>`.
- **Technologies:** `["python", "uv"]`.

## Dependencies

`createDependencies` reads the files only, with no network and no virtualenv:

- **`{ workspace = true }`:** in a member's `[tool.uv.sources]`, creates an edge to the workspace member with that name.
- **`{ path = "..." }`:** creates an edge to the project at that path, when it's inside the workspace.
- **`{ git = ... }`, `{ url = ... }` and index sources** create no edges.

## Targets

All run through `@megamono/nx-python:run`, uncached, with no shell interpolation. Workspace members use `uv run --package <name>`; standalone projects run from their own root.

| Target         | Runs                                                  | When                                                                                                            |
| -------------- | ----------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| `sync`         | `uv sync --locked`                                    | Always. Fails if `uv.lock` is out of date, rather than rewriting it.                                            |
| `test`         | `uv run pytest`                                       | When `pytest` is a dependency or dev dependency                                                                 |
| `lint`         | `uv run ruff check`                                   | When `ruff` is present                                                                                          |
| `format-check` | `uv run ruff format --check`                          | When `ruff` is present                                                                                          |
| `typecheck`    | `uv run mypy .` or `uv run pyright`                   | Whichever is present                                                                                            |
| `build`        | `uv build` (for members, `uv build --package <name>`) | Libraries, and apps with a build backend. Outputs `dist/`.                                                      |
| `serve`        | The app's script, through `uv run`                    | Apps with one `[project.scripts]` entry. `continuous: true`. Uses the port from `megamono.json` through `PORT`. |

`test`, `lint` and `typecheck` depend on `sync`. Target names can be changed through plugin options.

## Tag taxonomy

`spec-megamono-0006` gains `platform:python`. A `platform:python` project imports only `platform:python` projects. Python can't import JavaScript, Rust or Go libraries in source, so the structural check reports such an edge.

## Generators

- `megamono add app python <name>` creates a uv application:
  - `pyproject.toml` with a `[project.scripts]` entry, `src/<package>/__main__.py`, a `tests/` folder, `ruff` and `pytest` as dev dependencies, and `project.json`;
  - it adds the app to the root uv workspace, creating one if absent;
  - it writes its port to `megamono.json`.
- `megamono add library <name> --platform=python` does the same for a library.
- **Both are staged like the Laravel generator:** they write files and a plan; a `setup` target runs `uv lock` and `uv sync` to fetch packages. Generators never touch the network.

## Agents and health

- **Project notes** (spec 0020) list the uv targets, and say to run Python through Nx targets or `uv run`, never a bare `python`.
- **Health dependency alignment** gains Python: the same package pinned to different versions in members of different uv workspaces is `alignable`. Within one workspace the single lockfile already prevents this.

## Compatibility lane

`fixtures/python/`: a uv workspace with an app, two libraries linked by `workspace = true`, a standalone project with a `path` source, and a Poetry project that should be reported but not modeled. The lane is blocking from the first release, because uv's workspace and source formats are stable.

## Open decisions

| ID  | Question                                                                                               | Default                                                                                                           |
| --- | ------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------- |
| P1  | uv only in v1?                                                                                         | Yes. Poetry gets a separate spec if real demand shows up.                                                         |
| P2  | Should the generator create a root uv workspace, or make standalone projects linked by `path` sources? | A root workspace, which gives one lockfile and `uv run --package`. Path sources stay supported for adopted repos. |

## Acceptance criteria

- **Graph:** in the fixture, every uv project becomes one Nx project with the right tags and targets. Edges match the `workspace = true` and `path` sources, and the graph builds with networking disabled.
- **Locks:** `sync` fails when `uv.lock` is stale, and passes after `uv lock`.
- **Boundaries:** a Python app listing a JavaScript library as a dependency fails the structural check.
- **Unsupported managers:** the Poetry project produces `python-unsupported-manager` and no Nx project.
- **Generators:** they write no lockfile and make no network call; `setup` produces a working `uv.lock` and `.venv`.

## External references

- <https://docs.astral.sh/uv/concepts/projects/workspaces>
- <https://docs.astral.sh/uv/concepts/projects/dependencies/>
