# Security policy

This policy covers the code in this repository and the Megamono packages
published from it: `create-megamono` and everything under `@megamono/` on npm.
Packages marked deprecated on npm aren't covered.

## Versions that get fixes

Fixes go into a new version. Versions already on npm don't change.

- **Stable releases:** the fix goes to npm's `latest` tag, the version you get
  from a plain install.
- **Early builds:** the fix goes into the next build under npm's `next` tag.

Until a package has a stable release, only its early builds get fixes, even if a
plain install gives you an older build.

If you can, check that the problem is still there in the newest version under the
tag you use before you report it.

## Report a vulnerability

[Report it privately on GitHub](https://github.com/megamono-dev/megamono/security/advisories/new).
You need a GitHub account. Only you and the people who maintain this repository
can see the report.

Don't open a public issue, discussion or pull request for a vulnerability.
Anyone can read those before there's a fix.

Include:

- the package and its version;
- your Node, Nx and package manager versions, and your operating system;
- the steps or a small repository that shows the problem;
- what someone could do with it.

Leave out real tokens, passwords and private code.

## What to expect

This is what normally happens after you send a report:

- Questions and updates stay in the private report.
- If the problem is confirmed, the fix ships in a new version. A public security
  advisory then says which versions are affected and what to update to.
- The advisory can credit you. Say in the report if you'd rather it didn't.
- If it isn't a vulnerability in Megamono, the report is closed with a reason.

There's no guaranteed response time and no bug bounty.

## Out of scope

- **Nx and other dependencies:** report the problem to that project. If the way
  Megamono uses it is what puts a repository at risk, report it here.
- **A repository's own code:** running a task runs the scripts, configuration and
  plugins in that repository. Only run tasks in repositories you trust.
- **Scanner results on their own:** include how the finding affects someone using
  Megamono.
- **Bugs with no security risk:** [open an issue](https://github.com/megamono-dev/megamono/issues).
