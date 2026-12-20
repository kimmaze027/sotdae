# Sotdae protocol

Versions 1 and 2. Version 2 adds structured agent events and the requests
that answer them ([Version 2: agent events](#version-2-agent-events)); a
version 2 host still serves version 1 phones. This document specifies how the Sotdae app on a phone talks to
`sotdae-host` on a computer: pairing, the encrypted handshake, and the
application messages. The reference implementation is
[`packages/protocol`](../packages/protocol); the host side lives in
[`apps/host`](../apps/host).

## Overview

```text
phone (initiator)                                   host (responder)
  |  WebSocket over TCP, LAN address from pairing           |
  |-- [0x01] Noise IK message 1: e, es, s, ss, payload ----->|  host checks device key or pairing token
  |<- [0x01] Noise IK message 2: e, ee, se, payload ---------|  ok / rejected
  |== Noise transport: hello ==============================>|
  |<= Noise transport: welcome =============================|
  |<=> requests, replies, terminal output, input ===========|
```

- The phone always initiates. The host listens on one TCP port (default
  7310) and speaks WebSocket (RFC 6455) on it, using binary frames only.
- Every frame after the handshake is one Noise transport message, which
  carries exactly one application message (UTF-8 JSON).
- The WebSocket layer itself is not encrypted (`ws://`). Confidentiality,
  integrity, and authentication come from the Noise channel, which does not
  depend on certificates, DNS, or the network path.

## Keys

| Key | Type | Lives in | Purpose |
| --- | --- | --- | --- |
| Host static key | X25519 key pair | host state directory, `host-key.json`, mode 0600 | Identifies the host. The public key is in the pairing QR code. |
| Device static key | X25519 key pair | phone OS secure store (Keychain / Android Keystore-backed storage) | Identifies one phone install. The host stores the public key when pairing. |
| Pairing token | 32 random bytes | host memory only; QR code | One-time proof that the person pairing can see the host's terminal. |
| Ephemeral keys | X25519 key pairs | memory, one per connection | Forward secrecy. |

## Pairing

1. The user runs `sotdae-host pair` on the computer. The running daemon
   creates a pairing token (32 bytes from the OS CSPRNG) that expires after
   5 minutes and is valid for one successful use. The token is never written
   to disk or to logs.
2. The CLI shows the pairing offer as a QR code and as text:

   ```text
   sotdae://pair?v=1&n=<host name>&a=<addr>,<addr>&p=<port>&k=<host key>&t=<token>&x=<expiry>
   ```

   | Field | Meaning |
   | --- | --- |
   | `v` | Pairing URI version, `1`. |
   | `n` | Host display name. |
   | `a` | Comma-separated LAN addresses to try, most likely first (at most 8). |
   | `p` | TCP port. |
   | `k` | Host static public key, base64url without padding (32 bytes). |
   | `t` | Pairing token, base64url without padding (32 bytes). |
   | `x` | Expiry, Unix seconds. |

   Values are percent-encoded. The QR code is a secret until it expires or is
   used.
3. The phone generates its device key pair on first use and connects to the
   addresses in order, running the handshake below with
   `kind: "pair"` and the token. The host checks the token:
   - unknown token, or a token that was already used: `pairing_invalid`;
   - a token past its expiry: `pairing_expired`;
   - otherwise the token is consumed **before** message 2 is sent, and the
     device public key is stored in `devices.json` (mode 0600).
4. The phone stores the host record (name, addresses, port, host public key)
   only after it receives a successful message 2. It computes the host id
   itself from the pinned host key (see [Fingerprints](#fingerprints)) and
   refuses a message 2 that reports a different id, so a host cannot take
   over another host's entry on the phone.

Later connections use `kind: "connect"`; the host accepts them only from a
stored device key.

### Fingerprints

A key's fingerprint is the first 8 bytes of the SHA-256 of the 32-byte
public key, as 16 lowercase hex digits in groups of 4
(`4bc6-32e4-b07a-1018`). The host id is the fingerprint of the host static
key; a device id is the fingerprint of the device key. `sotdae-host pair`
prints both the host id and, once a phone pairs, the device id; the app shows
the same two values, so the user can compare them.

### Names

Device names, host names, and the client and host names in `hello` and
`welcome` are shown to people: the device name in the host operator's
terminal and logs, the host name on the phone. They must not contain control
characters (Unicode category Cc, which includes ESC), format characters (Cf,
which includes bidi overrides and zero-width characters), or U+2028/U+2029.
Receivers reject messages that break this rule, and the host also escapes
names when it prints them.

## Handshake

The handshake is the [Noise Protocol Framework](https://noiseprotocol.org/noise.html)
(revision 34) pattern **IK** with the protocol name
`Noise_IK_25519_ChaChaPoly_SHA256`:

```text
IK:
  <- s
  ...
  -> e, es, s, ss
  <- e, ee, se
```

- Prologue: the ASCII bytes `sotdae handshake v1`.
- DH: X25519 (RFC 7748). Low-order public keys are rejected.
- Cipher: ChaCha20-Poly1305 (RFC 8439), Noise nonce encoding.
- Hash: SHA-256, HKDF as defined by Noise.
- Implementation: the Noise state machine is in
  [`packages/protocol/src/noise.ts`](../packages/protocol/src/noise.ts); the
  primitives come from the audited `@noble/curves`, `@noble/ciphers`, and
  `@noble/hashes` libraries. A test checks the implementation against the
  public Noise test vector for this protocol name.

### Frames

| # | Direction | WebSocket binary frame |
| --- | --- | --- |
| 1 | phone → host | `0x01` (handshake version), then Noise message 1 |
| 2 | host → phone | `0x01`, then Noise message 2 |
| 3+ | both | one Noise transport message (ciphertext + 16-byte tag), at most 65535 bytes |

Text frames are a protocol error.

### Handshake payloads

Message 1 payload (encrypted to the host's static key, JSON):

```json
{ "kind": "connect", "deviceName": "Pixel 9" }
{ "kind": "pair", "deviceName": "Pixel 9", "token": "<43 base64url chars>" }
```

Message 2 payload (encrypted, authenticated by the host's static key):

```json
{ "ok": true, "host": { "name": "studio-mac", "id": "<host key fingerprint>" } }
{ "ok": false, "reason": "unknown_device" | "pairing_invalid" | "pairing_expired" }
```

After `ok: false` the host closes the WebSocket with code 4003. A rejection is
sent inside message 2 so that the phone can trust it came from the real host
and show the reason.

WebSocket close frames are not authenticated: anyone who answers the address
(another machine that holds the same LAN address on another network, or an
attacker on the path) can send any close code. A client therefore treats a
close code only as a description of a failure and keeps retrying. It stops
only on a failure the host proved inside the Noise channel:

- `ok: false` in message 2;
- an `error` message with code `unsupported_version` or `revoked` before
  `welcome`.

When a device is revoked after message 1, or while it is connected, the host
sends `{t:"error", code:"revoked"}` inside the channel before it closes with
4009.

### Host behavior during the handshake

- Message 1 must arrive within 10 seconds of the WebSocket upgrade, and the
  whole handshake plus `hello` within 10 seconds. Otherwise the host closes
  with 4008.
- If message 1 cannot be decrypted (the phone holds a different host key, or
  the frame is corrupted), the host closes with 4001 and sends nothing else.
- The host limits unauthenticated connections to 4 per remote IP address
  and 16 in total, and closes the extra ones with 4013. A connection counts
  until its TCP socket is gone, not just until the host sends a close frame,
  and the host drops a socket that has not completed the closing handshake
  within 2 seconds. It also limits the WebSocket frame size (64 KiB).

### WebSocket close codes

These are hints for display and logs; see above for why a client must not
treat them as authoritative.

| Code | Meaning |
| --- | --- |
| 1000 | Normal close. |
| 1001 | Host shutting down. |
| 1011 | Internal error: the host could not send a message (a host bug). |
| 4000 | Protocol error: undecryptable transport frame, invalid message, text frame. |
| 4001 | Handshake failed: message 1 could not be read (wrong host key). |
| 4003 | Not authorized: see the reason in message 2. |
| 4008 | Handshake timeout. |
| 4009 | The device was revoked (after an encrypted `revoked` error). |
| 4010 | No common protocol version. |
| 4013 | Host busy. |

## Application messages

Each transport message carries one JSON object with a type field `t`.
Requests carry a client-chosen integer `id` (0 to 2^31-1); the host answers
with the same `id`. Receivers ignore unknown fields; a change that removes or
redefines a field needs a new protocol version. Schemas, with limits, are in
[`messages.ts`](../packages/protocol/src/messages.ts).

### Version negotiation

The first message from the phone is `hello`:

```json
{ "t": "hello", "versions": [1, 2], "client": { "name": "Sotdae", "version": "0.1.0" } }
```

The host picks the highest version in both lists and answers `welcome`:

```json
{ "t": "welcome", "version": 2, "host": { "name": "studio-mac", "version": "0.1.0" },
  "presets": [ { "id": "shell", "label": "Shell (zsh)", "command": ["/bin/zsh", "-l"] } ] }
```

With no common version, it sends `error` with code `unsupported_version`
and closes with 4010.

### Requests and replies

| Request | Reply | Notes |
| --- | --- | --- |
| `{t:"list", id}` | `{t:"sessions", id, sessions}` | |
| `{t:"create", id, preset? , command?, cwd?, cols, rows}` | `{t:"created", id, session}` | `preset` is an id from `welcome.presets`; `command` is an argv array. Exactly one of them. |
| `{t:"attach", id, sessionId, fromSeq?}` | `{t:"attached", id, session, replayFrom, truncated}` | Starts streaming; see below. |
| `{t:"detach", id, sessionId}` | `{t:"detached", id, sessionId}` | Stops streaming; the process keeps running. |
| `{t:"kill", id, sessionId}` | `{t:"killed", id, sessionId}` | Sends SIGHUP to the session's process group, then SIGKILL to it after 3 s. Jobs that an interactive shell moved into process groups of their own get the shell's own SIGHUP handling, not the SIGKILL. |
| `{t:"ping", id}` | `{t:"pong", id}` | Liveness check. |

Messages without a reply:

| Message | Meaning |
| --- | --- |
| `{t:"input", sessionId, data}` | Bytes to write to the terminal, base64, at most 16 KiB decoded. |
| `{t:"resize", sessionId, cols, rows}` | New terminal size (1-1000 each). The last resize from any client wins. |

Errors: `{t:"error", id?, code, message}` with `code` one of `bad_request`,
`unsupported_version`, `not_found`, `spawn_failed`, `limit`, `internal`,
`revoked`, and, in version 2, `unsupported`. An error without `id` is about the connection; `revoked` and
`unsupported_version` are followed by a close.

A session is described by:

```json
{ "id": "k3J9...", "title": "bash", "command": ["/bin/bash", "-l"], "cwd": "/Users/me",
  "createdAt": 1766217600000, "cols": 80, "rows": 24,
  "state": "running", "exitCode": null, "lastSeq": 128 }
```

The host also sends `{t:"sessions", sessions}` without an `id` whenever the
session list changes (created, exited, removed).

`command` and `cwd` in a session description are for display. The host
shortens long argument lists, long arguments, and long paths so that the full
session list always fits in one message.

### Stream messages and sequence numbers

| Message | Meaning |
| --- | --- |
| `{t:"output", sessionId, seq, data}` | Terminal output bytes, base64, at most 16 KiB decoded. |
| `{t:"exit", sessionId, seq, exitCode, signal}` | The process ended. Last stream message of the session. |

Every stream message of a session carries `seq`, which starts at 1 and grows
by exactly one per stream message of that session, independently of which
client is attached. `lastSeq` in the session info is the newest one.

The host keeps the most recent output of each session in a bounded buffer
(in version 1, 256 KiB counting 64 bytes of overhead per message, and at
most 4096 messages). It merges output that arrives within a few
milliseconds into one message. `attach` with `fromSeq: N` means "I already have
everything before N". The host replies `attached` with `replayFrom`: every
buffered message of the attached streams from that `seq` on follows. It then
replays them and continues live:

- `fromSeq` omitted: replay everything still buffered.
- `fromSeq` older than the buffer: replay the whole buffer and set
  `truncated: true`. The client resets its terminal before it writes the
  replay, because the missing output may have changed terminal modes (for
  example the alternate screen) that the replay alone cannot restore.
- `fromSeq` newer than `lastSeq + 1`: treated as `lastSeq + 1`.

A client sees no duplicates and no reordering within one attachment. In
version 2, agent events take sequence numbers from the same counter; a
version 1 connection never receives them, so it sees gaps where they were,
and a client that attaches to terminal output only sees the same gaps. A
client must therefore treat `seq` as increasing, not as contiguous. This is the hook
for resumable sessions: a later version can keep a larger or persistent
buffer without changing the messages.

## Version 2: agent events

A session started from a preset with an `agent` field (`claude` or `codex`)
runs under a host adapter that reads the agent CLI's documented interfaces
and turns them into structured events; see [adapters.md](adapters.md). The
session is still a terminal: everything in version 1 works unchanged, and the
agent's own prompts stay answerable there.

Everything in this section needs version 2 on the connection. A host never
sends a version 2 message on a version 1 connection, and answers a version 2
request on one with `bad_request`.

### Additions to version 1 messages

| Message | Field | Meaning |
| --- | --- | --- |
| `welcome.presets[]` | `agent?` | `"claude"` or `"codex"`: sessions from this preset get agent events. |
| session description | `agent?` | `{kind, version, state, problem?}`. `version` is the CLI's own version string or null; `state` is `starting`, `ready`, or `unavailable`, with `problem` saying why (for example a CLI too old for the interface the adapter needs). |
| `attach` | `streams?` | `["terminal"]` (default), `["agent"]`, or both. `exit` comes with either. |

A version 1 client ignores the new fields, as it ignores every unknown field.

### Agent stream messages

```json
{ "t": "agent", "sessionId": "k3J9...", "seq": 42, "event": { "type": "turn_started", "turnId": "t1" } }
```

`seq` comes from the session's counter (see above), so agent events and
terminal output have one order. `attach` with `streams` including `agent`
replays buffered agent events from `fromSeq` like output. The host buffers
agent events apart from terminal output (1 MiB and at most 8192 events per
session), so a busy terminal does not push the conversation out of the
replay; `truncated` refers only to the streams attached.

| `event.type` | Fields | Meaning |
| --- | --- | --- |
| `turn_started` | `turnId` | The agent started working on a prompt. |
| `turn_finished` | `turnId` (or null), `status`, `error?` | `status` is `completed`, `interrupted`, or `failed`. |
| `message` | `id`, `role`, `text`, `done` | A chunk of a user or assistant message. Chunks with the same `id` are appended in order; `done` marks the last one. Streaming text arrives as several chunks. At most 8 KiB of text per chunk. |
| `tool` | `id`, `name`, `title`, `status`, `result?`, `truncated?` | A tool call. Later events with the same `id` replace the state: `running`, then `completed`, `failed`, or `declined`. `title` summarizes the input (a command line, a path); `result` is the start or end of the output. Each at most 2 KiB. |
| `diff` | `id`, `toolId?`, `path`, `change`, `unified`, `additions`, `deletions`, `truncated` | The change to one file as a unified diff without the `---`/`+++` header, at most 8 KiB; `truncated` says the rest is in the terminal. `change` is `add`, `modify`, `delete`, or `rename`. Later events with the same `id` replace earlier ones. |
| `approval` | `id`, `toolId?`, `title`, `detail`, `truncated`, `choices` | The agent waits for a decision. `detail` is the command, file, or question exactly as the agent reported it, at most 6 KiB; `truncated` says it, or a diff of the same tool call, was cut. Each choice is `{id, label, kind, scope?}` with `kind` `approve`, `deny`, or `other` (the agent's own options); `scope` describes what the choice changes beyond this request, such as a saved permission rule. No choices means the request can only be answered in the terminal. |
| `approval_resolved` | `id`, `choiceId` (or null), `by` | The request is settled: by a phone (`phone`), in the terminal (`terminal`), or `agent` when the agent dropped it or it was settled where the host cannot tell who answered. |
| `error` | `message` | Something failed in the agent or the adapter. |

Unknown event types are a protocol error in version 2; new types need a new
protocol version.

Rules for showing an approval, because it is what a person reads before
letting the agent act on their computer:

- `detail` and `scope` can contain control and format characters (bidi
  overrides, zero-width characters, carriage returns, ANSI escapes) that make
  the text on screen differ from what runs. A client renders every
  character in Unicode categories Cc and Cf, and U+2028/U+2029, as a visible
  code in a distinct style (`revealUnprintable` in `@sotdae/protocol`); only
  line feeds and tabs are shown as whitespace.
- When `truncated` is true the host offers no `approve` or `other` choices,
  and a client offers none either, whatever the event lists: the full text
  can only be reviewed in the terminal.
- A client shows a choice's `scope` and asks for confirmation before sending
  a choice that has one.

Replay keeps the newest agent events. An `approval` evicted from the agent
buffer is not sent again on attach, so a reconnecting client may not see
every open request; it stays answerable in the terminal.

### Agent requests

| Request | Reply | Notes |
| --- | --- | --- |
| `{t:"approve", id, sessionId, approvalId, choiceId}` | `{t:"ack", id}` | Answers an approval. `not_found` if it was already settled, for example in the terminal. |
| `{t:"prompt", id, sessionId, text}` | `{t:"ack", id}` | Sends the next prompt (1 to 8192 code units) the way the user would type it. |
| `{t:"interrupt", id, sessionId}` | `{t:"ack", id}` | Stops the current turn. |
| `{t:"push", id, token, muted, mutedSessions}` | `{t:"ack", id}` | Replaces this device's push settings on this host; see [privacy.md](privacy.md). `token` is `{service:"expo", token}` or null. |

`approve`, `prompt`, and `interrupt` on a session without an agent adapter,
or whose adapter is unavailable, fail with `unsupported`.

The terminal always stays usable. The host settles each approval exactly
once, by whichever side it accepts first, and reports the outcome with
`approval_resolved`; an `approve` after that fails with `not_found`. Which
side may answer depends on what the agent's documented interfaces allow; a
request the phone may not answer comes with no choices.

## Threat model

Pairing gives the phone full control of a terminal on the host, under the
host user's account. Treat a paired device key like an SSH key with no
passphrase.

### Assets

- The ability to run commands on the host (via `create` and `input`).
- Terminal output, which may contain source code, secrets printed by tools,
  and agent transcripts.
- The host static secret key, device secret keys, and live pairing tokens.
- Agent conversations, diffs, and approval decisions (version 2), which carry
  the same content as the terminal and the same power: approving a command
  runs it.

### Attackers considered

| Attacker | Can | Protection |
| --- | --- | --- |
| Passive network observer on the LAN | Read all traffic | Noise encryption; forward secrecy from `ee` and `se`. Recording traffic and later stealing the host or device static key does not decrypt past sessions. |
| Active network attacker (ARP or DNS spoofing, rogue Wi-Fi) | Modify, drop, replay, inject, impersonate either side | The phone pins the host static key from the QR code, so an impostor host fails message 2 (`host_auth_failed`). The host only accepts device keys it paired, so an impostor phone gets `unknown_device`. Transport messages use counter nonces, so replayed, reordered, or modified frames fail decryption and end the connection. Close codes are not authenticated, so the phone never gives up on a host because of one; it only stops on a refusal sent inside the channel. |
| Someone who photographs the QR code after the user paired | Use the token | Tokens are single-use and consumed before message 2. |
| Someone who photographs the QR code before the user pairs | Pair their own device | Mitigated only by the 5-minute expiry and by `sotdae-host pair` printing the paired device's name and id. Compare that id with the device id the app shows on its pair screen; names are restricted to printable characters and escaped on output, but anyone can pick any name. Check `sotdae-host devices list` and revoke unknown devices. Do not show the QR code in screen shares. |
| Attacker replaying a captured message 1 | Re-send a pairing attempt or a connection | A pairing token is already consumed, so the host answers `pairing_invalid`. For `connect`, the host answers message 2, which only the holder of the device's ephemeral secret can decrypt, and does nothing else until it receives a valid `hello` transport message: any other frame closes the connection with 4000, and the device's last-seen time does not change. |
| Attacker guessing tokens | Brute force | 256-bit tokens, checked inside the encrypted message 1, so nothing can be guessed offline. |
| Lost or stolen phone | Use the stored device key | `sotdae-host devices revoke <id>` asks the running daemon to remove the key and close its live connections (encrypted `revoked` error, then 4009) in one step. The device key is in the OS secure store. |
| Web page in a browser on the LAN or the host | Open a WebSocket to the host port | Cannot complete the handshake without a paired device key. |
| Other local users on the host | Read state files, use the control socket | State directory 0700, files 0600, control socket inside it. |
| Other local processes on the host | Post fake Claude Code hook events (a fake conversation or approval card) to the loopback hook endpoint | Each session's hook URL needs a random 256-bit bearer token, passed to Claude Code in the environment (not the argv) and compared in constant time; anything else gets 404. A process running as the same user can read that environment, but it can already type into the terminal. |
| Other local users, against the Codex bridge | Connect to the session's Unix socket and drive Codex | The socket is inside the 0700 state directory, or a fresh 0700 temporary directory. |
| Push services (Expo, FCM, APNs) | See notification metadata | Payloads hold only an event type and opaque host and session ids; see [privacy.md](privacy.md). |

### Out of scope

- A compromised host account or a compromised phone OS. Either one already
  has what Sotdae protects.
- Denial of service on the LAN. The host limits pending handshakes per
  address and in total, and frame sizes, so one idle peer cannot lock out the
  paired phone, but it cannot stop a flood from many addresses.
- Traffic analysis: connection timing and message sizes are visible.
- Identity hiding for the device: IK encrypts the device's static key to the
  host's key, but an attacker who later steals the host secret key can learn
  which devices connected in recorded traffic.
- Reaching the host from outside the LAN. A relay is planned (see
  [roadmap](roadmap.md)) and will keep this end-to-end channel inside it.

### Logging

Neither side logs keys, tokens, pairing URIs, input, output, agent events, or
push tokens. The host logs device names (escaped), device key fingerprints,
addresses, and session lifecycle events; for a session started from an argv
it logs the program name and the argument count, not the arguments.
