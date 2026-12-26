# Writing

How Megamono talks to people on megamono.com, in the docs, and in every package
README. It applies whether a person or an agent is writing.

## Who's reading

Mostly developers with a growing repo. Assume they:

- may be new to Nx, new to Megamono, or new to both;
- found one page or one package through search, and haven't seen the rest;
- want to know two things quickly: what this does, and what it will do to their
  repo.

They're good at their jobs. Explain the terms, not the basics of programming.

## Voice

Sound like a colleague showing someone around a repo: plain, specific and calm.

- **Say what it does, in the reader's terms.** "Only the projects a change
  touches get built and tested", not "optimized task orchestration".
- **Be specific.** Name the file, the command and the result.
- **Say what won't happen.** People are careful with their repos. "The survey
  changes nothing" is often the most useful sentence on the page.
- **One idea per sentence.** If a sentence needs a second read, split it.
- **Admit limits plainly.** "Building Xcode apps
  needs a Mac" beats letting someone find out.
- **Agents are teammates, not a selling point.** Say what an agent can do in the
  repo. Never "AI-powered".

Say "you" for the reader and "Megamono" for the product. Use "we" only where the
people behind it are speaking: the newsletter, the privacy page, the roadmap and
error pages. Use "I" only on the Why page, which is Ryan's own story.

## Standard lines

Use these as written. Don't reword them for each page.

| Name | Text |
|---|---|
| Tagline | Start organized. Stay organized. |
| Subline | Set up a new Nx monorepo, or tidy up the one you have, for you and your agents. |
| Description | Megamono keeps Nx monorepos organized for people and agents, with a clear place for every app, library and decision. Free and MIT licensed. |
| Short | Organized Nx monorepos for people and agents. |

## Words

**Leave out**

| Don't write | Why |
|---|---|
| simply, just, easily, obviously | It may not be simple for this reader. "Just" is fine when it means "only". |
| seamless, robust, powerful, effortless, world-class | They could describe anything. Say what it does. |
| supercharge, unleash, streamline, leverage | Same. |
| please, oops | Go straight to the useful part. |

**Use the plain word**

| Instead of | Write |
|---|---|
| govern, governance | keep organized, rules and checks |
| polyglot | in any language, or name the languages |
| scaffold | create, set up |
| utilize, invoke | use, run |
| retain | keep |
| workspace-local implementation | the plugin inside your repo |
| temporary staging | a temporary folder |
| orphaned library | a library nothing uses |

**Explain the first time**

A landing page or a README's opening explains an Nx term in passing, the first
time it appears. After that, use the term. Docs pages can use all of them freely.

| Term | Say |
|---|---|
| project graph | Nx's project graph (its map of what uses what) |
| target | task, or "tasks (Nx calls them targets)" |
| tags | tags (labels for a project's type, area and platform) |
| boundaries | import rules |
| affected | the projects a change touched and the ones that depend on them |
| workspace | repo or repository |
| executor | leave it out |

Platform words, like crate, scheme or path dependency, need no explanation on
that platform's own page. Its readers already know them.

**Names:** Megamono (never "MegaMono" or "MM"), Nx, npm, pnpm, Yarn, Bun,
Next.js, Nest, Xcode, SwiftPM, Cargo, NativePHP, GitHub, Claude Code, Grok Build.
Packages and commands are lowercase and in code: `@megamono/cli`, `megamono tidy`.

## Mechanics

- **Spelling:** US English: organized, color, license.
- **Contractions:** yes. "Doesn't", "you'll", "it's".
- **Case:** sentence case for headings, buttons and links.
- **Lists of three:** no comma before "and" (apps, libraries and docs), unless
  the sentence is unclear without it.
- **Dashes:** no em dashes. Use a comma, a colon or a new sentence.
- **Exclamation marks and emoji:** none.
- **Numbers:** words up to ten in sentences ("eight skills"). Digits for anything
  measured, versioned or shown in output ("7 days", "Node 22", "5 projects").
- **Quotes and apostrophes:** curly in page copy, straight in code and in
  Markdown source.
- **Between short facts:** a middle dot. "Free · MIT licensed".
- **Code:** commands, files, packages and flags go in code style. Never write a
  command that hasn't been run.

## Released, or not

- Describe anything in the current release in the present tense: "Tidy fixes",
  not "Tidy will fix".
- Planned work appears only on the roadmap, or beside a status label:
  "Planned", "Coming soon" or "Experimental".
- Don't promise a date.

## Site pages

- **Headline:** what the reader gets, in a few words.
- **First paragraph:** what it does, then what it means for their repo. Someone
  who stops there should be able to describe Megamono.
- **Headings:** on landing pages, headlines and section headings are short
  sentences and end with a period. On docs, index and policy pages, and on
  cards anywhere, they don't.
- **Buttons and links:** say what happens or where it goes. "Get started", "Copy
  command", "See every platform →". Never "Learn more" on its own or "Click
  here".
- **Proof over claims:** show a real command, real output or a real file tree.
- **The way in:** pages that newcomers land on link to "New to Nx or monorepos?
  Start with the basics →".

## Docs pages

- Start with what the reader will have at the end.
- List what they need before the first step.
- One action per step, then what they should see.
- Say when a command changes files, and show the dry run first if there is one.
- Put options and edge cases after the steps that work.

## READMEs

Most people reach a README from npm, with no idea what Megamono is. The first
three lines have to stand alone:

1. the package name;
2. the standard description;
3. one sentence on what this package does.

Then "When to use it", "Get started" in 20 lines or fewer, and "Learn more".

- **When to use it** also says when not to, and which package to use instead.
- **Get started** goes from install to a visible result.
- **Leave to the site:** full option tables, every command, background and
  troubleshooting. Link to them.
- **Length:** about 200 lines, and never over 250.
- **Don't write** about how Megamono is built or released. That belongs in the
  repo's own docs.
- **Links:** use full `https://megamono.com/…` addresses, because npm shows the
  README away from the repo.

## Errors and messages

1. What happened, naming the thing.
2. What to do next, with the command if there is one.

"`apps/admin` has no scope tag. Add one in `apps/admin/project.json`, then run
the check again." No blame, no apology and no error code on its own. Never print a
secret, even in part.

## Before and after

**Root README**

- Before: "Megamono is an Nx-based toolkit for creating, adopting, and governing
  polyglot monorepos."
- After: "Megamono keeps Nx monorepos organized for people and agents, with a
  clear place for every app, library and decision."

**`create-megamono`**

- Before: "Create a new Megamono workspace: an Nx monorepo with conventions,
  documentation, and governance configured from the first commit."
- After: "This package creates a new Nx monorepo, with your apps, shared code,
  docs and checks already set up."

**`@megamono/plugin`**

- Before: "This is the workspace-local implementation behind the `megamono` CLI
  and the setup created by `create-megamono`."
- After: "This is the part of Megamono that lives in your repo. It creates apps and
  libraries, and checks that everything stays in its place."

**`@megamono/nx-cargo`**

- Before: "Make Rust packages and Cargo workspaces part of your Nx project graph.
  Build, test, and lint Rust projects through Nx while retaining Cargo manifests,
  features, and native commands."
- After: "This plugin lets Nx build, test and lint your Rust crates alongside
  everything else. Cargo keeps working as it does now."

**A limit**

- Before: "It discovers existing Cargo packages and local path dependencies; it
  does not scaffold a new Rust package or replace Cargo."
- After: "It finds the crates you already have. It doesn't create new ones, and
  it doesn't replace Cargo."

**What a command does**

- Before: "If a local plugin is missing, the survey may download matching tooling
  into temporary staging."
- After: "If the plugin isn't in your repo yet, the survey may download it to a
  temporary folder. Nothing in your repo changes."

## Before you publish

- Would someone who has never heard of Nx follow the first paragraph?
- Is every Nx term explained the first time, or left out?
- Does it say what changes in the reader's repo, and what doesn't?
- Is everything described as working in the current release?
- Has every command been run?
- Can any sentence go without losing something?
