# `@megamono/nx-laravel`

Bring Laravel applications and Composer packages into an Nx workspace. Run
PHP tasks beside your other projects and connect local Composer path dependencies
in the Nx graph.

[Documentation](https://megamono.com/docs/platforms/laravel) · [Requirements](https://megamono.com/docs/workflows/requirements)

## When to use it

Choose this plugin to adopt an existing Laravel/Composer project or create a
separate Laravel application inside Nx. PHP, Composer, the application lifecycle,
and deployment remain owned by your repository.

For PHP desktop or mobile applications, pair this package with
[`@megamono/nx-nativephp`](https://megamono.com/docs/platforms/phpnative).

## Get started

Install the plugin at the root of a compatible Nx workspace:

```sh
npm install --save-dev @megamono/nx-laravel
```

To discover existing applications and packages, merge this registration into
`nx.json`. Do not generate over an existing application:

```json
{
  "plugins": ["@megamono/nx-laravel"]
}
```

```sh
npm exec nx -- show projects
npm exec nx -- show project your-php-project
```

Replace `your-php-project` with a discovered name. The plugin recognizes
repository-owned `composer.json` files; Laravel applications additionally
contain `laravel/framework` and `artisan`.

| Project                | Typical targets                                        |
| ---------------------- | ------------------------------------------------------ |
| Composer package       | `composer-validate`, `composer-install`                |
| Laravel application    | Composer targets plus `test`, `serve`, `laravel-about` |
| Project declaring Pint | `lint`                                                 |

## Create a Laravel application

Preview a new app, then rerun without `--dry-run` to write the scaffold plan:

```sh
npm exec nx -- generate @megamono/nx-laravel:application --name=api --dry-run
```

Fetch the Laravel skeleton explicitly after generating the plan:

```sh
npm exec nx -- run api:setup
```

Generation writes Nx configuration and the setup plan; `setup` fetches the
upstream skeleton without installing Composer dependencies or running scripts.
Review that skeleton, prepare the application's `.env`, and select its PHP and
database configuration before continuing:

```sh
npm exec nx -- run api:composer-install
```

From `apps/api`, generate the Laravel key and install/build frontend assets using
the application's chosen package manager. Composer installation may run upstream
scripts. Database creation, migrations, workers, and deployment are explicit
application steps. Use the reference below for Herd and multiple apps.

## Tests and your `.env`

Nx loads `.env` files before every task, and a loaded value wins over
`phpunit.xml`. So a test that resets its database could empty your development
database. This plugin takes those values out before a command starts.

**Set the test database in `phpunit.xml`, or in `.env.testing`:**

```xml
<env name="DB_CONNECTION" value="sqlite"/>
<env name="DB_DATABASE" value=":memory:"/>
```

- **New Laravel 10 and 11 apps have these two lines commented out.** Until you set
  a test database, tests use the one in the app's `.env` and can empty it, just as
  `php artisan test` does. The plugin says so before the tests start.
- **Don't start tests from an `artisan` command of your own.** Laravel has read
  the app's `.env` by then and passes it on to them, with or without Nx.

| Where a variable is set                                  | Tests                                                   | Other tasks, such as `serve` |
| -------------------------------------------------------- | ------------------------------------------------------- | ---------------------------- |
| Your shell or CI                                         | Yes                                                     | Yes                          |
| A file for the task, such as `.env.test` or `.env.serve` | Yes                                                     | Yes                          |
| The app's `.env`                                         | No. Laravel reads it itself                             | No. Laravel and Vite read it |
| Another file, such as `.env.local` or the root `.env`    | Yes, unless `phpunit.xml` or `.env.testing` sets it too | Yes                          |

- **A command that needs the app's `.env`,** such as your own `scripts/deploy.php`,
  has to load it, or use a file for its target, such as `.env.deploy`. Only commands
  for packages, such as `composer install` and `npm ci`, still get it, for logins.
  They don't get `APP_ENV` or database settings from it.
- **Tests stop with an error** when only a file in the last row names their
  database, unless it's `:memory:` or its name ends in the word `test`, `tests` or
  `testing`, such as `app_test`. The error gives the name and the file, never the value.
- **After tests, anything else in the same script uses the app's `.env` database,**
  not the one in `.env.local`. Use two targets. When it's an `artisan` command that
  may change a database, such as `migrate`, the plugin stops with an error.
- **With `--env=staging`, or `APP_ENV=staging` in your shell,** commands use the
  database in `.env.staging`, as plain `php artisan` does. Before, they used the
  one in `.env`.
- **A configuration's file counts for tests** only when its name is `ci` or about
  tests. `.env.production` doesn't choose a test database.

The plugin finds tests in Composer and npm scripts, in PHP and shell files they
run, and by the name of the target. **It can't see tests that start through another
tool,** such as `make`, `node` or `concurrently`, a PHP class, or a file that another
PHP file requires. Those still get a database from `.env.local` or the root `.env`, and from the
project's `.env` when Laravel is in a folder inside the project. So don't keep a
database there. Tasks that don't use the `@megamono/nx-laravel:command`
executor, such as `nx:run-commands`, aren't covered at all.

`NX_LOAD_DOT_ENV_FILES=false` doesn't replace any of this. Nx still reads the files
at the root of your repository when it starts, and the plugin still takes them out.

### Choose a database in CI

If CI sets a variable to the same value as an `.env` file, for example after
`cp .env.example .env`, the plugin can't tell them apart and counts it as the
file's. In CI, the output then names what was left out. To choose the database for
sure, write it to a file for the `test` target:

```yaml
- run: |
    echo "DB_CONNECTION=mysql" >> apps/api/.env.test
    echo "DB_DATABASE=ci_tests" >> apps/api/.env.test
- run: npx nx run api:test
```

## Requirements and help

This is a workspace development dependency. It can be used with Nx without
adopting the core Megamono workspace modules or creating a hosted account.
Examples use npm; retain your workspace's established package manager.

See [requirements and compatibility](https://megamono.com/docs/workflows/requirements)
for supported Node/Nx versions and platform tools, and the
[package guide](https://megamono.com/docs/platforms/laravel) for the full workflow.
The package exports `doctorChecks`, so `megamono doctor` checks PHP, Composer, Herd and the `laravel` CLI for
these projects, and prints the command that fixes each problem.

For problems, [report an issue](https://github.com/megamono-dev/megamono/issues).

MIT licensed. See [LICENSE](./LICENSE).

## Advanced reference

<details>
<summary>Configuration, execution details, and maintainer qualification</summary>

Initial Laravel/Composer inference and staged application generation for Nx 22–24 and Node 22 or newer. Composer and PHP remain application-owned. Laravel 13 is the new-app default (PHP 8.3+); `--laravelVersion=^12.0` selects Laravel 12.

### Generate applications

Install this package and its Nx peers in your workspace first. Use your locally installed Nx executable:

```sh
npm exec nx -- generate @megamono/nx-laravel:application --name=api --dry-run
npm exec nx -- generate @megamono/nx-laravel:application --name=api
npm exec nx -- generate @megamono/nx-laravel:application --name=backoffice --directory=apps/php/backoffice
npm exec nx -- run api:setup
npm exec nx -- run backoffice:setup
```

Generation writes only `project.json`, `megamono-laravel.json`, and the plugin registration in `nx.json`. It never invokes Composer, changes global runtimes, installs dependencies, creates credentials, or migrates a database. Occupied project names/paths fail without overwriting files.

The explicit `setup` target downloads the official `laravel/laravel` skeleton into a temporary sibling directory with Composer installation, scripts and plugins disabled. After validation it copies into the otherwise-empty planned app. Completed setup is a no-op. Interrupted copies retain staged source and partial destination for manual recovery; setup never forces an overwrite or deletes application files. Constraints resolve at setup time: commit the resulting application and lockfiles for reproducibility.

After setup, review the upstream skeleton, create `.env` from `.env.example`, set URL/database configuration, and explicitly install dependencies:

```sh
npm exec nx -- run api:composer-install
# From apps/api, using the selected PHP and frontend package manager:
php artisan key:generate
npm install
npm run build
```

Composer installation can execute upstream application scripts. Database creation/migration, workers and deployment are not automated. Each app owns its Composer manifest, lockfile, vendor directory, environment and database. Review frontend workspace membership and lockfile ownership: asset targets initially use upstream npm scripts; pnpm/Yarn users can override `assets-build`/`assets-dev` in `project.json`.

### Herd and multiple apps

```sh
npm exec nx -- generate @megamono/nx-laravel:application --name=portal --runtime=herd --herdDomain=acme-portal --phpVersion=8.4
npm exec nx -- run portal:herd-link
npm exec nx -- run portal:herd-isolate
npm exec nx -- run portal:setup
```

Optional targets run `herd link acme-portal` and `herd isolate 8.4` from the app root only when invoked. With `--runtime=herd`, PHP/Composer targets use `herd php`/`herd composer`. Give each app a distinct Herd name and matching `APP_URL`. Herd serves the linked Laravel app without Nx running `artisan serve` alongside it. No Springbar or Herd settings change automatically. See [Herd's CLI documentation](https://herd.laravel.com/docs/macos/advanced-usage/herd-cli).

### Adopt existing applications

Register the plugin without running generation over existing files:

```json
{
  "plugins": [
    {
      "plugin": "@megamono/nx-laravel",
      "options": { "runtime": "herd", "scope": "shared" }
    }
  ]
}
```

Owned `composer.json` files become PHP projects. `laravel/framework` plus `artisan` identifies an application; ordinary Composer packages remain libraries. Targets include `composer-validate`, `composer-install`, Laravel `test`, `serve`, `laravel-about`, and Pint `lint` when declared. Explicit `project.json` targets are the place for application overrides. All inferred commands disable caching because tests/framework commands can affect external state.

Composer `path` repositories add graph edges only to actually required local package names. Explicit paths and `*` patterns are supported; complex globs require review. Vendor, node_modules, Yalc, build output and generated NativePHP trees are excluded.

### Initial scope

Not yet integrated into `create-megamono` shorthand or `megamono add`. Shared Composer/Blade library generation, Inertia cross-language edges, deployment scaffolding and native Windows command execution qualification remain follow-on work. See `@megamono/nx-nativephp` for separate desktop/mobile app roots.

</details>
