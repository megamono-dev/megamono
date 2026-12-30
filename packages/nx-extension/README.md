# `@megamono/nx-extension`

Megamono keeps Nx monorepos organized for people and agents, with a clear place for every app, library and decision. Free and MIT licensed.

This plugin lets Nx run, build and package your WXT browser extensions for Chrome and Firefox, and creates new ones.

## When to use it

Use it when a browser extension shares a repo with other projects, or when you want to add one. New extensions use [WXT](https://wxt.dev). One that you already have can stay as it is: without WXT, the plugin uses the scripts in its `package.json`.

It needs a repo that uses [Nx](https://nx.dev) 18 or later. Nx is a tool that runs builds and tests across many projects. It works with or without the rest of Megamono. For Safari, make a separate Xcode project and use [`@megamono/nx-apple`](https://megamono.com/docs/platforms/apple).

## Get started

```sh
npm install --save-dev @megamono/nx-extension
```

Add the plugin to the `plugins` you already have in `nx.json`:

```json
{ "plugins": ["@megamono/nx-extension"] }
```

Then find your extension in the list, and start it in Chrome:

```sh
npm exec -- nx show projects
npm exec -- nx run <project>:dev-chrome
```

## What you get

An extension with a WXT config gets these tasks (Nx calls them targets):

| Task                        | What it does                                                     |
| --------------------------- | ---------------------------------------------------------------- |
| `dev-chrome`, `dev-firefox` | Starts development in one browser                                |
| `build`                     | Builds for Chrome and Firefox                                    |
| `package`                   | Makes the archive for each browser, and Firefox's source archive |
| `typecheck`, `lint`, `test` | Checks the types, runs ESLint, and runs the tests with Vitest    |

`lint` needs ESLint in your repo. The plugin doesn't install it.

Run one Nx command at a time for an extension, and stop its development server before you build. WXT writes to the same folders each time.

An extension with only a `manifest.json` gets tasks for the `build`, `dev`, `test` and `lint` scripts you already have. The plugin finds `manifest.chrome.json` and `manifest.firefox.json` too.

Nothing is sent to a store unless you add [deploy commands of your own](https://megamono.com/docs/platforms/browser-extensions#deploy-to-the-stores).

## Create an extension

You need Node 22.12 or later in 22.x, or Node 24 and up.

```sh
npm exec -- nx g @megamono/nx-extension:application browser \
  --manifestVersion=3 \
  --dry-run
```

Run it again without `--dry-run` to create the extension and install what it needs. It starts with a background script only, and asks for no permissions and no access to pages. To run a script on some pages, name them:

```sh
megamono add app extension --name=browser --content-script-matches='https://example.com/*' --dry-run
```

That command comes from [`@megamono/cli`](https://megamono.com/docs/cli). Look over the manifest for each browser before you publish.

**If an extension you already have gets the wrong version of `yaml`,** add `yaml@2.9.1` to its own development dependencies and install again. npm can otherwise give Vite an older version that another tool brought in. New extensions already have it.

## Learn more

- [Browser extensions](https://megamono.com/docs/platforms/browser-extensions): every option, manifest versions, and extensions without WXT
- [The extension generator](https://megamono.com/docs/generators/extension-application): page access, tools and versions
- [Requirements](https://megamono.com/docs/getting-started/requirements)
- [New to Nx or monorepos? Start with the basics](https://megamono.com/docs/getting-started/new-to-nx)
- [Report an issue](https://github.com/megamono-dev/megamono/issues)

MIT licensed. See [LICENSE](./LICENSE).
