---
name: docs-placement
description: Choose the correct repository-document type and location, or distinguish repository documentation from publishable content, before creating a document.
---

# Documentation Placement

Use this skill when the destination or document type is unclear.

Classify the artifact by purpose and lifecycle: durable intent belongs in specs, active execution in plans, durable choices in decisions, evaluation against a standard in audits, exploration in research, and observations in reports. Keep publishable content in its content-level collection rather than the repository corpus.

Recommend the canonical generator and required metadata. Preserve the direction rule: repository docs may reference public content, while published content must not depend on internal repository documents. Do not create a new taxonomy bucket without an accepted contract. When an accepted document already uses a topic that `megamono.json` doesn't list, the `topics-extend` fix in `megamono tidy` adds it.

For a spec or plan, read `docs.layout` in `megamono.json` before you name a path, and state the pattern the repository uses. Don't infer it from the files that are there. Both patterns are in [references/layouts.md](references/layouts.md). If the setting is missing, the layout is `nested`.

For routing examples, read [references/triggers.md](references/triggers.md).
