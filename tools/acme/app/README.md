# acme

An example repo for [Megamono](https://megamono.com), which keeps Nx monorepos organized for people and agents.

It has six apps that work together: a website, a web app, an API, an edge worker, a Mac and iPhone app and a Rust daemon. See how they fit on [Every platform](https://megamono.com/platforms).

## What's here

| Folder            | What it is         | Uses               |
| ----------------- | ------------------ | ------------------ |
| `apps/site`       | Next.js site       | `ui`               |
| `apps/web`        | Next.js app        | `ui`, `api-client` |
| `apps/api`        | Nest API           |                    |
| `apps/edge`       | Cloudflare Worker  | `api-client`       |
| `apps/apple`      | Mac and iPhone app |                    |
| `apps/syncd`      | Rust daemon        | `sync-core`        |
| `libs/ui`         | React components   |                    |
| `libs/api-client` | TypeScript client  |                    |
| `libs/sync-core`  | Rust crate         |                    |

While they're running, `web` and `apple` call `api` over HTTP, and the Mac app talks to `syncd` over a local socket.

## Try it

You need Rust and the Node version in `.nvmrc`. The Mac and iPhone app needs a Mac with Xcode.

```sh
npm install
npm exec -- nx run-many -t test
npm exec -- nx graph
```

To see the apps talk to each other, start the API and the daemon in two terminals:

```sh
npm exec -- nx run acme-api:serve
cargo run --manifest-path apps/syncd/Cargo.toml --target-dir .nx/cargo/acme-syncd
```

Then start the web app and open its `/status` page:

```sh
npm exec -- nx run acme-web:dev
```

New to Nx or monorepos? [Start with the basics](https://megamono.com/docs/getting-started/new-to-nx).

## How it's made

A script in [megamono-dev/megamono](https://github.com/megamono-dev/megamono/tree/main/tools/acme) builds this repo from scratch for every Megamono release, using Megamono's generators. Changes made here are replaced by the next release, so [open an issue](https://github.com/megamono-dev/megamono/issues) there instead.
