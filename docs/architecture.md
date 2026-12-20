# Architecture

Sotdae has three parts: a daemon on each computer that runs agent CLIs in
pseudo-terminals, a phone app, and a wire protocol between them. M1 connects
them directly over the LAN; M4 adds an optional relay that only forwards
encrypted frames.

```mermaid
flowchart LR
  subgraph Computer["Computer (user's login)"]
    CLI["sotdae-host CLI<br/>pair, devices, status"]
    Daemon["sotdae-host daemon"]
    PTY1["PTY: claude"]
    PTY2["PTY: codex"]
    PTY3["PTY: bash"]
    State[("state dir, 0700<br/>host key, devices")]
    CLI -- "Unix control socket" --> Daemon
    Daemon --> PTY1 & PTY2 & PTY3
    Daemon --- State
  end
  subgraph Phone
    App["Sotdae app"]
    Store[("OS secure store<br/>device key, hosts")]
    Term["xterm.js WebView"]
    App --- Store
    App <--> Term
  end
  App <== "WebSocket, Noise IK encrypted" ==> Daemon
```

## Components

### `packages/protocol`

TypeScript shared by host and app, with no platform dependencies: it runs
under Node.js and Hermes alike.

- `noise.ts`: Noise `IK_25519_ChaChaPoly_SHA256` handshake and transport on
  `@noble/curves`, `@noble/ciphers`, and `@noble/hashes`, tested against the
  published test vectors.
- `handshake.ts`: framing and the payloads carried inside the handshake
  (pairing token or reconnect, accept or reject).
- `messages.ts`: zod schemas for every application message, version
  negotiation, and the error codes.
- `client.ts`: `SotdaeClient`, used by the app and by the host's integration
  tests: connect, handshake, hello, typed requests, stream events.
- `pairing.ts`: the `sotdae://pair?…` URI in the QR code.

Wire format, handshake, and threat model: [protocol.md](protocol.md).

### `apps/host` (`sotdae-host`)

A Node.js CLI that runs its TypeScript sources directly.

- `daemon.ts` wires the parts together and owns the state directory.
- `sessions.ts`: one `node-pty` pseudo-terminal per session. Sessions outlive
  phone connections. Each session numbers its stream messages and keeps the
  newest 256 KiB for replay.
- `server.ts`: WebSocket server, Noise responder, device check, version
  negotiation, and request dispatch. Limits pending handshakes, frame size,
  handshake time, and per-client send buffering.
- `pairing.ts`: one-time pairing tokens in memory, 5 minutes by default.
- `devices.ts`, `keys.ts`, `state.ts`: paired devices and the host key, in
  0600 files inside a 0700 directory.
- `control.ts`: newline-delimited JSON over a Unix socket in the state
  directory, used by `pair`, `devices revoke`, and `status` to reach the
  running daemon.
- `presets.ts`: the login shell, `bash`, and `claude` / `codex` when they are
  on the login shell's `PATH`.

### `apps/mobile`

Expo app (development build; see [apps/mobile/README.md](../apps/mobile/README.md)).

- `storage.ts`: device key and paired hosts in the OS secure store.
- `connection.ts`: one `HostConnection` per paired host. It connects while the
  app is in the foreground, tries every host address (staggered, first
  handshake wins), reconnects with backoff, pings every 15 s, and exposes its
  state to the UI as it is: connecting, connected (with address and round
  trip), waiting to retry (with the reason), failed (needs the user), or
  paused (app in background).
- Screens: computers, pair (camera, paste, or deep link with confirmation),
  sessions with presets, and terminal.
- `terminal/`: xterm.js in a WebView. The page is generated at install time,
  loads nothing from the network, and blocks navigation.

## Data flow

Pairing:

1. `sotdae-host pair` asks the daemon for a token over the control socket. The
   daemon returns a `sotdae://pair` URI with its addresses, port, static public
   key, the token, and its expiry; the CLI prints it as a QR code.
2. The app scans it, generates its device key on first use, and opens a
   WebSocket to the addresses. The first Noise message carries the token,
   encrypted to the host key from the QR code.
3. The host consumes the token, stores the device's public key and name, and
   answers. Both sides now hold the other's static key; later connections use
   the stored keys and no token.

A session:

1. The app sends `create` with a preset id and a size; the host spawns the
   command in a PTY under the user's login and broadcasts the session list.
2. `attach` with `fromSeq` replays buffered output from that sequence number
   and then streams live `output` messages, each with the next sequence number.
3. Keystrokes go up as `input` (raw bytes, base64), viewport changes as
   `resize`. The host writes them to the PTY unchanged.
4. On reconnect the app attaches again from the last sequence number it
   showed, so nothing is drawn twice and gaps are reported.

## Trust boundaries

| Boundary | What crosses it | Protection |
| --- | --- | --- |
| LAN (phone ↔ host) | Everything | Noise IK: mutual authentication by static keys, forward secrecy per connection, ChaCha20-Poly1305 per frame. The host key is pinned at pairing from the QR code, and the phone derives the host id from it. WebSocket close codes are not authenticated, so the phone stops retrying only on a refusal sent inside the channel. Unauthenticated connections are limited per address and in total. |
| Pairing QR code | Host key, one-time token | Short expiry, single use, shown only on the host's own terminal. Whoever scans it in time pairs. `pair` prints the new device's name and id; compare the id with the one the app shows. Names are printable text only and escaped on output. |
| Host user account ↔ daemon | `pair`, `revoke`, `status` | Unix socket inside the 0700 state directory: only the same user. |
| Daemon ↔ agent CLIs | Terminal bytes | The CLIs run unmodified, as the user, with the user's own login. Sotdae never reads their credentials or calls their APIs. |
| App ↔ WebView | Output in, keystrokes out | Output is untrusted terminal data rendered by xterm.js; the page cannot navigate or load anything; the app accepts only well-formed input, resize, and ctrl messages from it. |
| Phone storage | Device key, host keys | OS secure store, this device only, after first unlock, not in backups. |

A paired device can type into any session, which is the same as a shell as
the host user. Pairing is therefore treated as granting the host user's
shell, like an SSH key without a passphrase: revoke lost phones with
`sotdae-host devices revoke`.

## How later milestones fit

- **M2 (agent-aware UI, approvals, push)** adds message types next to the
  terminal stream, negotiated through the protocol version in `hello`. The
  terminal stream stays the source of truth.
- **M3 (resilient sessions)** builds on the per-session sequence numbers and
  `attach` with `fromSeq`, which M1 already implements over a bounded buffer.
- **M4 (relay)** forwards the same WebSocket frames. The Noise channel is end
  to end between phone and host, so a relay sees only ciphertext and
  connection metadata.

## Platform support

| | Status |
| --- | --- |
| Host on macOS | Supported, tested |
| Host on Linux | Supported, tested in CI |
| Host on Windows | Not supported yet (see [apps/host/README.md](../apps/host/README.md)) |
| App on Android | Development build, tested on an emulator |
| App on iOS | Development build; needs Xcode to build |
