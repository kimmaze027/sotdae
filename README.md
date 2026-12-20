<p align="center">
  <img src="assets/logo.svg" alt="Sotdae logo: a wooden pole topped with a bird" width="128" height="128">
</p>

# Sotdae

Open-source mobile app for watching and steering the coding agents running on your own computers.

Sotdae (솟대) is a Korean village guardian: a tall wooden pole topped with a
carved bird that keeps watch. The app does the same for the coding agents
(such as Claude Code or Codex) that you run on your own machines: see what
they are doing from your phone and answer when they need you.

> **Status: pre-alpha.** On a LAN: pair a phone with a computer, start
> sessions, and use their terminals; Claude Code and Codex sessions also show
> as a chat with tool calls, diffs, and approvals you can answer from the
> phone, with push notifications. There is no release and no stable interface
> yet. See the [roadmap](docs/roadmap.md).

## Getting started

Requirements: Node.js 26 (see [`.nvmrc`](.nvmrc)) and pnpm 12 (pinned in
`package.json` under `packageManager`). The host runs on macOS or Linux
(Linux also needs a C/C++ toolchain for `node-pty`). Windows is not supported
yet.

```sh
git clone https://github.com/kimmaze027/sotdae.git
cd sotdae
pnpm install
```

### 1. Start the host on your computer

```sh
pnpm host start
```

`sotdae-host` listens on port 7310 on your LAN and runs sessions in
pseudo-terminals under your own login. Agent CLIs (`claude`, `codex`) are
offered as presets when they are on your `PATH`; Sotdae starts the official
CLI unchanged and never sees your agent credentials. Details and options:
[apps/host/README.md](apps/host/README.md).

### 2. Build the app on your phone

The app is an Expo development build (it uses native modules that Expo Go
does not configure):

```sh
cd apps/mobile
pnpm android   # Android device or emulator (Android SDK, JDK 17)
pnpm ios       # iOS device or simulator (Xcode)
```

See [apps/mobile/README.md](apps/mobile/README.md) for native-module and
network requirements.

### 3. Pair

```sh
pnpm host pair
```

Scan the QR code from the app's **Pair** screen. The code works once and
expires after 5 minutes; anyone who scans it in time can control your
computer, so do not share it. On a simulator or emulator, use
`pnpm host pair --uri` and paste the link instead.

The phone must reach the computer directly: same network, and no firewall
blocking port 7310.

### 4. Use it

Open the computer, start a session from a preset, and type. Sessions keep
running when the phone disconnects. Remove a phone with
`pnpm host devices list` and `pnpm host devices revoke <id>`.

<p>
  <img src="docs/images/m1-pair.png" alt="Pair screen asking to confirm a pairing code" width="200">
  <img src="docs/images/m1-sessions.png" alt="Sessions list with presets and two running bash sessions" width="200">
  <img src="docs/images/m1-terminal.png" alt="A bash session with the keyboard and the extra-keys row" width="200">
</p>

A `claude` or `codex` session opens as a chat. Approve the agent's requests
on the phone or in the terminal, whichever comes first; **Terminal** in the
header switches to the raw terminal. What Sotdae sends where:
[docs/privacy.md](docs/privacy.md). How agents are connected:
[docs/adapters.md](docs/adapters.md).

<p>
  <img src="docs/images/m2-approval.png" alt="A Codex session in the chat view asking to approve a command" width="200">
  <img src="docs/images/m2-chat.png" alt="The turn after a phone approval: the command ran and the file change shows as a diff" width="200">
  <img src="docs/images/m2-diff.png" alt="The diff of one changed file with syntax highlighting" width="200">
</p>

## Configuration

The app reads no environment variables yet. When it does, each variable is
listed with a placeholder in [`.env.example`](.env.example); copy it to
`.env.local` and fill in real values. Expo inlines `EXPO_PUBLIC_*` variables
into the app bundle, so they must never hold secrets.

## Architecture

```text
apps/host/          sotdae-host: daemon and CLI (Node.js)
apps/mobile/        Expo app (iOS, Android), TypeScript
packages/protocol/  Wire protocol, Noise handshake, and client, shared by both
assets/             Brand sources: logo.svg, favicon.svg, and derived rasters
scripts/            License, notices, DCO, and brand-asset scripts
docs/               Architecture, protocol, adapters, privacy, roadmap, licensing
license-policy.json Dependency license policy (see docs/licensing.md)
```

Components, data flow, and trust boundaries: [docs/architecture.md](docs/architecture.md).
Wire format, handshake, and threat model: [docs/protocol.md](docs/protocol.md).
Agent integrations: [docs/adapters.md](docs/adapters.md). Push notifications
and what leaves the computer: [docs/privacy.md](docs/privacy.md).

## Development

```sh
pnpm typecheck               # TypeScript in every workspace
pnpm lint                    # ESLint (eslint-config-expo)
pnpm test                    # protocol and host tests (node:test)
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

CI runs typecheck, lint, tests, the license check, the notices check, dependency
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
