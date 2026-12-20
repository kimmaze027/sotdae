<p align="center">
  <img src="assets/logo.svg" alt="Sotdae logo: a wooden pole topped with a bird" width="128" height="128">
</p>

# Sotdae

Open-source mobile app for watching and steering the coding agents running on your own computers.

Sotdae (솟대) is a Korean village guardian: a tall wooden pole topped with a
carved bird that keeps watch. The app does the same for the coding agents
(such as Claude Code or Codex) that you run on your own machines: see what
they are doing from your phone and answer when they need you.

> **Status: pre-alpha.** The repository holds the project scaffolding and an
> empty Expo app. There is no feature code, no release, and no stable
> interface yet.

## Quick start

Requirements: Node.js 26 (see [`.nvmrc`](.nvmrc)) and pnpm 12 (pinned in
`package.json` under `packageManager`).

```sh
git clone https://github.com/kimmaze027/sotdae.git
cd sotdae
pnpm install
pnpm --filter @sotdae/mobile start
```

`expo start` prints a QR code. Open it with Expo Go on a phone, or press `i` /
`a` for an iOS simulator or Android emulator.

## Configuration

The app reads no environment variables yet. When it does, each variable is
listed with a placeholder in [`.env.example`](.env.example); copy it to
`.env.local` and fill in real values. Expo inlines `EXPO_PUBLIC_*` variables
into the app bundle, so they must never hold secrets.

## Architecture

```text
apps/mobile/        Expo app (iOS, Android), TypeScript
assets/             Brand sources: logo.svg, favicon.svg, and derived rasters
scripts/            License, notices, DCO, and brand-asset scripts
docs/               Project documentation
license-policy.json Dependency license policy (see docs/licensing.md)
```

It is a pnpm workspace. The mobile app is created from Expo's blank TypeScript
template. The design for connecting the app to agents on your computers is not
written yet; it will live in `docs/` before any feature code lands.

## Development

```sh
pnpm typecheck               # TypeScript in every workspace
pnpm lint                    # ESLint (eslint-config-expo)
pnpm license:check           # every dependency's license against the policy
pnpm license:notices         # regenerate THIRD_PARTY_NOTICES.md
pnpm license:notices:check   # fail when THIRD_PARTY_NOTICES.md is stale
pnpm dco:check               # Signed-off-by on every commit since origin/main
```

Build check for the iOS bundle:

```sh
cd apps/mobile && npx expo export --platform ios
```

Brand rasters (app icon, adaptive icon, splash, favicons) are generated from
`assets/logo.svg` and `assets/favicon.svg` by
`scripts/render-brand-assets.sh` (needs `rsvg-convert` and ImageMagick).

CI runs typecheck, lint, the license check, the notices check, dependency
review, and the DCO check on every pull request. See
[CONTRIBUTING.md](CONTRIBUTING.md) for the workflow.

## Deployment

Not set up yet. Releases will ship to the App Store and Google Play; the build
and release path will be documented here when it exists.

## Clean-room development

Sotdae is written from scratch. Contributors do not read, copy, or adapt the
source code, assets, or text of other coding-agent apps or their protocols.
Library documentation and public standards are fine. Third-party code copied
into the repository must be declared with its license in the pull request
that adds it. Details: [CONTRIBUTING.md](CONTRIBUTING.md#clean-room-development).

## Contributing and security

- Contributions: [CONTRIBUTING.md](CONTRIBUTING.md). Every commit needs a DCO
  sign-off (`git commit -s`).
- Code of conduct: [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md).
- Security reports: privately, as described in [SECURITY.md](SECURITY.md).

## License

[Apache License 2.0](LICENSE). Copyright 2026 The Sotdae Authors.
Dependency licenses follow [docs/licensing.md](docs/licensing.md); bundled
third-party notices are in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
