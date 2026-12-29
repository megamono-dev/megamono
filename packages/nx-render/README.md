# `@megamono/nx-render`

Megamono keeps Nx monorepos organized for people and agents, with a clear place for every app, library and decision. Free and MIT licensed.

This plugin connects the services in your Render Blueprint to their Nx projects, and lets Nx run their build and start commands.

## When to use it

Use it when you deploy to [Render](https://render.com) from a repo with several projects, or want to write a Blueprint for the services you have. It reads the files in your repo. It never looks at your Render dashboard, and it never deploys anything.

It needs a repo that uses [Nx](https://nx.dev) 18 or later. Nx is a tool that runs builds and tests across many projects. It works with or without the rest of Megamono.

## Get started

```sh
npm install --save-dev @megamono/nx-render
```

Add the plugin to the `plugins` you already have in `nx.json`:

```json
{ "plugins": ["@megamono/nx-render"] }
```

Then look at a project that you deploy. Its Render tasks are in the list:

```sh
npm exec -- nx show projects
npm exec -- nx show project <project>
```

## What you get

The plugin reads `render.yaml`, `render.yml` or a `render.services.json` with the services you keep in the dashboard. A service's `rootDir` says which project it belongs to. That project then gets a task (Nx calls them targets) for each command the service has:

| Task                | What it runs                |
| ------------------- | --------------------------- |
| `render-build`      | The service's build command |
| `render-start`      | Its start command           |
| `render-pre-deploy` | Its pre-deploy command      |

Look at a command before you run it. A pre-deploy command may apply database migrations.

If a service has no `rootDir`, or it's the root of the repo, name its project in `nx.json`. Put this in place of `"@megamono/nx-render"`:

```json
{
  "plugin": "@megamono/nx-render",
  "options": {
    "serviceProjects": {
      "api": { "project": "api", "root": "apps/api" }
    }
  }
}
```

`megamono:check` and the health report also look for problems in the Blueprint, such as a health check path that's wrong or a build filter that leaves out the service's own project. They show the names of environment variables, never their values.

## Write a Blueprint

If you have a Procfile or a `render.services.json`, the `adopt` generator writes a Blueprint for you to review:

```sh
npm exec -- nx g @megamono/nx-render:adopt --dry-run
```

Without `--dry-run`, the result goes in `render.proposed.yaml`. Your `render.yaml` stays as it is, and no migration runs.

The generator needs to know each service's project. It gets it from the `rootDir` in `render.services.json`, or from a command such as `npx nx start api`. If it can't tell, it stops and names the service. It doesn't use the `serviceProjects` in `nx.json`, so put the same names in a file, such as `render-projects.json`:

```json
{
  "services": {
    "web": { "project": "api", "root": "apps/api" }
  }
}
```

Then add `--serviceProjects=render-projects.json` to the command.

For a service that uses Prisma, it also makes the build generate the Prisma client first, and proposes a pre-deploy command that applies your committed migrations. Review the migrations and your backups before you use it. [The generator's page](https://megamono.com/docs/generators/render-adopt) has the details.

## Learn more

- [Render deployments](https://megamono.com/docs/platforms/render): every option, and what gets checked
- [Requirements](https://megamono.com/docs/getting-started/requirements)
- [New to Nx or monorepos? Start with the basics](https://megamono.com/docs/getting-started/new-to-nx)
- [Report an issue](https://github.com/megamono-dev/megamono/issues)

MIT licensed. See [LICENSE](./LICENSE).
