# `@megamono/nx-cloudflare`

Megamono keeps Nx monorepos organized for people and agents, with a clear place for every app, library and decision. Free and MIT licensed.

This plugin lets Nx run and deploy your Cloudflare Workers with Wrangler, and creates new ones.

## When to use it

Use it when you have Workers in a repo with other projects, or want to add one. It reads the Wrangler config you already have, and shows which Workers use each other.

It needs a repo that uses [Nx](https://nx.dev) 18 or later. Nx is a tool that runs builds and tests across many projects. It works with or without the rest of Megamono. It doesn't create Cloudflare Pages projects.

## Get started

Install the plugin, and Wrangler if you don't have it yet:

```sh
npm install --save-dev @megamono/nx-cloudflare 'wrangler@^4.105.0'
```

Add the plugin to the `plugins` you already have in `nx.json`:

```json
{ "plugins": ["@megamono/nx-cloudflare"] }
```

Then find your Worker in the list, and start it:

```sh
npm exec -- nx show projects
npm exec -- nx run <project>:dev
```

## What you get

Every folder with a `wrangler.jsonc`, `wrangler.json` or `wrangler.toml` becomes a project in Nx. These are its tasks (Nx calls them targets):

| Task      | What it does                      |
| --------- | --------------------------------- |
| `dev`     | Runs the Worker on your machine   |
| `typegen` | Writes the types for its bindings |
| `tail`    | Follows its logs                  |
| `deploy`  | Deploys it, only when you run it  |

You can rename a task or leave it out. If you already wrap deployment in checks of your own, set `deployTargetName` to `false`. A task you've written yourself wins over the plugin's.

## Create or extend a Worker

```sh
npm exec -- nx g @megamono/nx-cloudflare:worker events --dry-run
npm exec -- nx g @megamono/nx-cloudflare:binding --project=events --type=d1 --binding=DB --resource=events --dry-run
npm exec -- nx g @megamono/nx-cloudflare:durable-object SessionStore --project=events --dry-run
```

`--dry-run` shows the plan. Leave it out to write the files. Each one then updates the Worker's types.

They never deploy anything, or create anything in your Cloudflare account. Set up your resources and sign in to Wrangler before you run a task that needs them.

## Learn more

- [Cloudflare Workers](https://megamono.com/docs/platforms/cloudflare): every option, and Workers in other repos
- The generators: [Worker](https://megamono.com/docs/generators/cloudflare-worker), [binding](https://megamono.com/docs/generators/cloudflare-binding) and [Durable Object](https://megamono.com/docs/generators/cloudflare-durable-object)
- [Requirements](https://megamono.com/docs/getting-started/requirements), including Wrangler's versions
- [New to Nx or monorepos? Start with the basics](https://megamono.com/docs/getting-started/new-to-nx)
- [Report an issue](https://github.com/megamono-dev/megamono/issues)

MIT licensed. See [LICENSE](./LICENSE).
