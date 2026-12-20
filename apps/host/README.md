# sotdae-host

The computer side of Sotdae. It runs coding agents (Claude Code, Codex, or any
command) in pseudo-terminals on your machine, under your own login, and lets
the paired Sotdae app watch and type into them over the LAN.

Sotdae never sees your agent credentials and never calls an agent vendor's
API: it starts the official CLI you already installed and relays terminal
bytes over an end-to-end encrypted channel ([protocol](../../docs/protocol.md)).

## Requirements

- macOS or Linux.
- Node.js 26 (22.18 or later works: the CLI runs its TypeScript sources with
  Node's built-in type stripping).
- A C/C++ toolchain only on Linux, where `node-pty` builds from source during
  `pnpm install` (`build-essential` and `python3` on Debian/Ubuntu). macOS uses
  the prebuilt binary.

Windows is not supported yet: `node-pty` has a ConPTY backend and the control
channel uses a named pipe there, but nothing is tested on Windows and session
shutdown relies on POSIX process groups.

## Usage

From the repository root after `pnpm install`:

```sh
pnpm host start        # run the daemon in the foreground (Ctrl-C stops it and its sessions)
pnpm host pair         # in another terminal: show a QR code for the phone
pnpm host devices list
pnpm host devices revoke <id>
pnpm host status
```

`pnpm host <args>` is `node apps/host/bin/sotdae-host.js <args>`.

| Command | Options |
| --- | --- |
| `start` | `--port <n>` (default 7310), `--listen <address>` (default `0.0.0.0`), `--name <name>` (host name shown on the phone; default: the computer's name) |
| `pair` | `--ttl <seconds>` (default 300), `--address <addr>` (repeatable; overrides the detected LAN addresses), `--uri` (also print the code as text) |
| `devices list` | `--json` |
| all | `--state-dir <dir>` or `SOTDAE_HOST_HOME` |

The daemon offers these presets to the phone: your login shell, `bash` (when
it is not already your shell), and `claude` and `codex` when they are on the
`PATH` of your login shell. The phone can also start any other command.

Sessions keep running while no phone is connected and end when the daemon
stops.

### Agent sessions

Sessions started from the `claude` or `codex` preset also report a
structured conversation to the phone: messages, tool calls, diffs, and
approval requests. Codex requests can be answered on the phone or in the
terminal. Claude Code requests show on the phone and are answered in the
terminal, unless you start the daemon with `--claude-phone-approvals`; then
the phone can answer too, and a key pressed in the terminal takes the request
back.
The daemon starts the CLI with documented options only (Claude Code hook
settings; Codex `--remote` to an app server the daemon runs) and never reads
your agent credentials. It checks each CLI's version at startup: Claude Code
needs 2.1.335 or later; Codex needs `codex app-server` and `--remote`. With
an older CLI the session still runs as a terminal. Details:
[docs/adapters.md](../../docs/adapters.md).

To try it without an agent account, `node apps/host/demo/codex-demo.ts` runs
the real Codex CLI against a local scripted model, with an allow-listed
environment and only the Codex and shell presets; see
[docs/adapters.md](../../docs/adapters.md#demo-mode-without-an-agent-account).

### Push notifications

When a paired phone turned notifications on, the daemon sends a notification
through the Expo push service while that phone is not connected and an agent
waits for an approval or ends a turn. The host needs no credentials for it.
Notifications carry no content; see [docs/privacy.md](../../docs/privacy.md).

### Pairing

`pair` asks the running daemon for a one-time code that expires after five
minutes, shows it as a QR code, and waits until a phone uses it. Anyone who
sees the code before it is used can pair, so do not show it in a screen share.
When a phone pairs, `pair` prints its name and device id. The name is whatever
the phone chose; the id is derived from the phone's key, and the app shows the
same id on its pair screen, so compare the two. Check `devices list` now and
then and revoke devices you do not recognize. While the daemon runs, `devices
revoke` goes through it, so the device is removed and its live connections are
closed in one step.

### Running in the background

`start` stays in the foreground and logs to stderr. To keep it running, use
your service manager, for example a systemd user unit:

```ini
# ~/.config/systemd/user/sotdae-host.service
[Service]
ExecStart=/usr/bin/node /path/to/sotdae/apps/host/bin/sotdae-host.js start
Restart=on-failure

[Install]
WantedBy=default.target
```

or a launchd agent on macOS (`~/Library/LaunchAgents`, `RunAtLoad`,
`KeepAlive`). The daemon reads `PATH` from your login shell at startup, so
agent CLIs installed by your shell profile are found even under a minimal
service environment.

## State

| Platform | Directory |
| --- | --- |
| macOS | `~/Library/Application Support/sotdae-host` |
| Linux | `$XDG_STATE_HOME/sotdae-host` (default `~/.local/state/sotdae-host`) |

| File | Contents |
| --- | --- |
| `host-key.json` | The host's X25519 key pair. Deleting it unpairs every phone. |
| `devices.json` | Paired device public keys and names. |
| `control.sock` | Control socket used by `pair`, `status`, and `devices revoke`. |
| `push.json` | Each paired phone's push token and mutes. |
| `codex-*.sock` | Bridge sockets of running Codex sessions. |

The directory is created with mode 0700 and the files with 0600; the daemon
tightens them if they were loosened.

## Tests

```sh
pnpm --filter @sotdae/host test
```

The tests run real pseudo-terminals (`/bin/cat`, a small Node script as a fake
agent CLI) and a real WebSocket connection with the same client code the
phone uses.
