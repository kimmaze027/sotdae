# Contributing to Sotdae

Thank you for helping. This document covers the rules every contribution must
follow. Please also read the [Code of Conduct](CODE_OF_CONDUCT.md).

## Workflow: GitHub Flow

- `main` is always releasable and protected. Nobody pushes to it directly.
- Create a short-lived branch from `main`, commit, and open a pull request
  into `main`.
- CI must pass before merge: typecheck, lint, license check, notices check,
  dependency review, and the DCO check.
- Keep pull requests small and focused on one change.

## Developer Certificate of Origin (DCO)

Every commit must be signed off under the
[Developer Certificate of Origin 1.1](https://developercertificate.org/).
The sign-off certifies that you wrote the change or otherwise have the right to
submit it under the project's license (Apache-2.0).

Add the sign-off with `git commit -s`. It appends a line such as:

```text
Signed-off-by: Your Name <you@example.com>
```

The name and email must match the commit author. Commits without a matching
sign-off fail the `DCO` check. To fix the last commit, run
`git commit --amend -s --no-edit`; for several commits, run
`git rebase --signoff main` and force-push your branch.

## Clean-room development

Sotdae is written from scratch.

- Do not open, read, copy, or adapt the source code, UI assets, text, or icons
  of other coding-agent apps, their relays, or their protocols, even when that
  code is open source. Do not look at it while working on a related feature.
- Library documentation, package READMEs, public standards (RFCs, platform
  documentation), and your own general knowledge are fine.
- Do not name another product as the source of any code, design, or
  identifier.

If you are unsure whether a source is allowed, ask in the pull request before
using it.

## Third-party code and dependencies

- **Declare any third-party code** you copy into the repository (snippets,
  vendored files, assets) in the pull request description: what it is, where it
  came from, and its license. It must use an allowed license and keep its
  copyright and license notice.
- **New dependencies** must use a license allowed by the
  [licensing policy](docs/licensing.md). `pnpm license:check` enforces this
  locally and in CI.
- After changing production dependencies of the mobile app, run
  `pnpm license:notices` and commit the updated `THIRD_PARTY_NOTICES.md`.

## Development setup

See the [README](README.md#quick-start). Before you open a pull request, run:

```sh
pnpm typecheck
pnpm lint
pnpm license:check
pnpm license:notices:check
```

## Language

Write commit messages, pull request titles and bodies, code comments, and
documentation in English.

## License

By contributing, you agree that your contributions are licensed under the
[Apache License, Version 2.0](LICENSE).
