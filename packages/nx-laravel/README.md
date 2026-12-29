# `@megamono/nx-laravel`

Megamono keeps Nx monorepos organized for people and agents, with a clear place for every app, library and decision. Free and MIT licensed.

This plugin lets Nx serve and test your Laravel apps alongside everything else, and sets up new ones.

## When to use it

Use it when Laravel apps or Composer packages live in the same repo as your other projects. It finds the ones you have, and which packages an app uses from a Composer `path` repository. PHP and Composer stay in charge, and each app keeps its own `.env`, dependencies and database.

It needs a repo that uses [Nx](https://nx.dev) 22 or later. Nx is a tool that runs builds and tests across many projects. It works with or without the rest of Megamono. For a desktop or mobile app in PHP, add [`@megamono/nx-nativephp`](https://megamono.com/docs/platforms/nativephp) too.

## Get started

You need PHP and Composer. Install the plugin:

```sh
npm install --save-dev @megamono/nx-laravel
```

Add it to the `plugins` you already have in `nx.json`:

```json
{ "plugins": ["@megamono/nx-laravel"] }
```

Then find your app in the list, and start it:

```sh
npm exec -- nx show projects
npm exec -- nx run <project>:serve
```

## What you get

| When your repo has                | You get these tasks (Nx calls them targets)       |
| --------------------------------- | ------------------------------------------------- |
| A Composer package                | `composer-validate`, `composer-install`           |
| A Laravel app                     | The same, and `serve`, `test` and `laravel-about` |
| Laravel Pint in an app or package | `lint` as well                                    |

Nx doesn't cache any of these. If you use [Laravel Herd](https://herd.laravel.com), set `runtime` to `herd` in the [plugin's options](https://megamono.com/docs/platforms/laravel).

`megamono doctor` checks PHP, Composer, Herd and the `laravel` command for these projects, and prints the command that fixes each problem.

## Create a Laravel app

Don't run this for an app you already have. The plugin finds that one by itself.

```sh
npm exec -- nx g @megamono/nx-laravel:application --name=api --dry-run
```

Without `--dry-run`, this adds the project's Nx config and a plan. Two more steps fetch Laravel and install its dependencies. Look over the files in between:

```sh
npm exec -- nx run api:setup
npm exec -- nx run api:composer-install
```

You get Laravel 13, which needs PHP 8.3 or later. [The generator's page](https://megamono.com/docs/generators/laravel-application) has the last steps, such as the `.env` file and the application key, and the options for Laravel 12 and Herd. Nothing creates a database or runs a migration for you.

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

## Learn more

- [Laravel](https://megamono.com/docs/platforms/laravel): every option, and what the plugin finds
- [Requirements](https://megamono.com/docs/getting-started/requirements)
- [New to Nx or monorepos? Start with the basics](https://megamono.com/docs/getting-started/new-to-nx)
- [Report an issue](https://github.com/megamono-dev/megamono/issues)

MIT licensed. See [LICENSE](./LICENSE).
