# `@megamono/nx-nativephp`

Megamono keeps Nx monorepos organized for people and agents, with a clear place for every app, library and decision. Free and MIT licensed.

This plugin lets Nx run and build your NativePHP desktop and mobile apps, and sets up new ones.

Renamed from `@megamono/nx-phpnative`. [Upgrading](https://megamono.com/docs/getting-started/upgrading) changes the name for you. To do it by hand, change it in `package.json` and `nx.json`. Your apps and their tasks stay the same.

## When to use it

Use it when you build desktop or mobile apps with [NativePHP](https://nativephp.com) in a repo with other projects. Each one is a Laravel app of its own, in its own folder. A desktop app, a mobile app and your API can't share one.

For a Laravel site or API, use [`@megamono/nx-laravel`](https://megamono.com/docs/platforms/laravel) alone. This plugin builds on it, so you need both.

It needs a repo that uses [Nx](https://nx.dev) 22 or later. Nx is a tool that runs builds and tests across many projects. It works with or without the rest of Megamono.

## Get started

```sh
npm install --save-dev @megamono/nx-laravel @megamono/nx-nativephp
```

Add both to the `plugins` you already have in `nx.json`, with Laravel first:

```json
{ "plugins": ["@megamono/nx-laravel", "@megamono/nx-nativephp"] }
```

Then find your app in the list, and see its tasks:

```sh
npm exec -- nx show projects
npm exec -- nx show project <project>
```

## What you get

The plugin looks for `nativephp/desktop` or `nativephp/mobile` in an app's `composer.json`. It doesn't pick up the older `nativephp/electron` and `nativephp/laravel`, or upgrade them.

| App     | Tasks (Nx calls them targets)                                                                            |
| ------- | -------------------------------------------------------------------------------------------------------- |
| Desktop | `native-install`, `native-run`, `native-build`                                                           |
| Mobile  | `native-install`, `native-run-ios`, `native-run-android`, `native-package-ios`, `native-package-android` |

Each app also has the Laravel plugin's tasks, such as `test`. Nx doesn't cache any of these.

## Create an app

```sh
npm exec -- nx g @megamono/nx-nativephp:application \
  --name=desktop \
  --platform=desktop \
  --appId=com.example.desktop \
  --dry-run
```

For a mobile app, use `--platform=mobile`, another name and another app ID. Without `--dry-run`, this adds the project's Nx config and a plan. The next step fetches Laravel and adds NativePHP to it:

```sh
npm exec -- nx run desktop:setup
```

Create the app's `.env` from `.env.example`, and keep `NATIVEPHP_APP_ID` in it. Then install its dependencies [as for any Laravel app](https://megamono.com/docs/generators/laravel-application), and start it:

```sh
npm exec -- nx run desktop:native-install
npm exec -- nx run desktop:native-run
```

`native-install` can download tools, and nothing runs it for you. NativePHP Desktop 2 needs PHP 8.3 or later, and Mobile 4 needs PHP 8.4 or later. You also need the SDKs for the systems you build for. Signing, testing on real devices and the app stores are yours to set up.

**Name your test database in `phpunit.xml`,** so that tests can't empty your development one. New Laravel 10 and 11 apps don't name one yet. [Tests and your `.env`](https://www.npmjs.com/package/@megamono/nx-laravel#tests-and-your-env) shows how.

## Learn more

- [NativePHP](https://megamono.com/docs/platforms/nativephp): every option, including Laravel Herd
- [The app generator](https://megamono.com/docs/generators/nativephp-application)
- [Requirements](https://megamono.com/docs/getting-started/requirements)
- [New to Nx or monorepos? Start with the basics](https://megamono.com/docs/getting-started/new-to-nx)
- [Report an issue](https://github.com/megamono-dev/megamono/issues)

MIT licensed. See [LICENSE](./LICENSE).
