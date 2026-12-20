# CLAUDE.md

This repository follows the HUBB1E agent configuration (hac).
Load `${HAC_DIR:-~/.hac}/AGENTS.md` and `${HAC_DIR:-~/.hac}/rules/CRITICAL.md`
before acting; they define branch strategy, artifact language, and security rules.

## Project rules

- Branch strategy: GitHub Flow
- Base branch: main
- Every commit carries a DCO sign-off: `git commit -s`. CI rejects commits
  without a `Signed-off-by:` line matching the author.
- English in everything GitHub reads: README, docs, commit messages, PR titles
  and bodies, code comments.
- This project does not use Linear; do not create Linear issues for it.

## Clean-room rule

Sotdae is written from scratch. Never open, clone, search, or read the source
code of another coding-agent app, its relay, or its protocol, and never copy
code, UI assets, text, or icons from one. Library documentation and package
READMEs are fine. Nothing in this repository names another product as the
source of code or design. Third-party code copied into the repository is
declared with its license in the pull request.

## Dependency policy

Allowed licenses: MIT, Apache-2.0, BSD-2-Clause, BSD-3-Clause, ISC, 0BSD,
CC0-1.0, Unlicense, Zlib, BlueOak-1.0.0, Python-2.0, and CC-BY-4.0 for non-code
packages only. Denied: GPL, LGPL, AGPL, SSPL, BUSL, EUPL, MPL-2.0, CC-BY-NC/ND,
and any unknown or missing license. Package-level exceptions need owner
approval in a pull request. The policy lives in `license-policy.json` and
`docs/licensing.md`.

- `pnpm license:check` must pass after any dependency change.
- Run `pnpm license:notices` and commit `THIRD_PARTY_NOTICES.md` when the
  mobile app's production dependencies change.
- Prefer existing dependencies and small in-repo scripts over new packages.

## Layout and checks

- `apps/mobile`: Expo app (TypeScript). Add native dependencies with
  `npx expo install` from `apps/mobile` so versions match the Expo SDK.
- Brand sources: `assets/logo.svg`, `assets/favicon.svg`; regenerate rasters
  with `scripts/render-brand-assets.sh`.
- Before a PR: `pnpm typecheck`, `pnpm lint`, `pnpm license:check`,
  `pnpm license:notices:check`, `pnpm dco:check`.
