# Starter references

Review the current Chakra starter pages in Springbar's **Megamono Starter
References** workspace:

- Pages Router (`site` preset): https://pages.starters.megamono.test
- App Router (`web` preset): https://app.starters.megamono.test

Both services honor Springbar's injected `PORT`. The manifest leaves ports
machine-local. Their sample app and service tiles illustrate workspace creation
choices; reviewing the pages does not require backend services.

## Run or refresh

Install the repository dependencies and use the Node version in `.nvmrc` first.
Without Springbar, run either service from the repository root:

```sh
pnpm dev
pnpm dev:app
```

Each start builds the current plugin and generates both references using the
same `appGenerator` as workspace creation. To refresh templates while a preview
is already running, run Springbar's finite **build:starters** task or:

```sh
pnpm build:starters
```

Next's development server reloads the changed output. Preparation preserves file
timestamps when content has not changed and serializes concurrent starts.

Preview files are disposable output in `tmp/starter-reference`. Make lasting
design changes in `packages/plugin/src/generators/app/web-billboard.ts` or the
app/theme presets, then refresh. Editing preview output directly is temporary.

## Scope

Pages, providers, theme configuration and the server launcher come from the real
presets. Preview-only configuration supplies the local Springbar origins and
the authoring workspace's Turbopack root. Per-app links use the repository's
installed dependencies; a mismatch with the scaffold runtime pins stops
preparation instead of silently showing a different runtime.

This is an interactive source preview. The existing
`pnpm exec nx run @megamono/plugin:e2e-web-scaffold` target separately checks a
fresh installed consumer, typechecking and production serving.
