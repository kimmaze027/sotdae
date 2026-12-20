# Roadmap

Milestones are tracked on GitHub:
<https://github.com/kimmaze027/sotdae/milestones>. Each builds on the previous
one without replacing it.

## M1: Pair and watch over LAN

- Wire protocol with version negotiation and per-session sequence numbers
  ([protocol.md](protocol.md)).
- `sotdae-host`: a daemon that runs agent CLIs (or any command) in
  pseudo-terminals, keeps them alive while no phone is connected, and serves
  them over an end-to-end encrypted channel on the LAN.
- Pairing by QR code; device list and revocation on the host.
- Mobile app: pair, list hosts and sessions, start a session from a preset,
  and use a full terminal with an extra-keys row.

## M2: Agent-aware mobile UI

- A chat-style view for coding agents next to the raw terminal.
- Approve or deny agent permission requests from the phone.
- Push notifications when an agent needs attention or finishes.

## M3: Resilient sessions

- Resume a session after network changes, sleep, or app restarts without a
  visible reconnect, using the sequence numbers from M1 to replay missed
  output.
- Larger or persistent output buffers; sessions that survive a host daemon
  restart.

## M4: Reach from anywhere

- A self-hostable relay so the phone can reach the host outside the LAN.
- The relay forwards encrypted frames only; the end-to-end channel from M1
  stays inside it, so the relay never sees keys, input, or output.

## M5: Public release

- App Store and Google Play releases, `sotdae-host` on npm, signed builds,
  and release documentation.
