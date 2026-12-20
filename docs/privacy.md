# Privacy

What Sotdae shows on the phone, such as prompts, agent replies, commands, diffs,
and terminal output, travels only over the end-to-end encrypted channel
between the phone and `sotdae-host` ([protocol.md](protocol.md)). The one
exception to "phone and computer only" is push notifications, which go
through third-party services. This document says what those services see.

## What leaves the computer

| Path | What | Who can read it |
| --- | --- | --- |
| Phone ↔ host, LAN WebSocket | Everything the app shows, and everything you type or approve | Only the phone and the host (Noise IK, see [protocol.md](protocol.md#threat-model)) |
| Host → Expo push service → FCM or APNs → phone | A notification that something happened in a session | Expo, Google (Android), Apple (iOS): see below |
| Agent CLI → its vendor | Whatever the agent sends to its own API | Not handled by Sotdae: the CLI runs unmodified, under your login, with your settings |

Sotdae has no server and no account. Nothing else leaves the computer or the
phone, and neither side collects analytics.

## Push notifications

### When the host sends one

A paired phone that has push turned on gets a notification when, in a session
started from an agent preset:

- the agent waits for an approval (`approval`),
- a turn ends normally (`finished`), or
- a turn ends with an error (`failed`).

No notification is sent:

- to a phone that is connected to the host at that moment; it sees the event
  live;
- when the approval was answered (on any phone or in the terminal), or the
  next turn started, within 3 seconds, so work you handle at the keyboard does
  not notify you;
- when the turn was interrupted, since whoever stopped it already knows;
- for a host or session you muted in the app (see below);
- to a device that was revoked.

### What a notification contains

The host sends one HTTPS request per batch to the Expo push service
(`https://exp.host/--/api/v2/push/send`). Each message is exactly:

```json
{
  "to": "ExponentPushToken[...]",
  "title": "Approval needed",
  "body": "An agent is waiting for your answer.",
  "data": { "type": "approval", "hostId": "3f2a-9c1e-77b0-d4e5", "sessionId": "Qm8xT2vLp0aZ" },
  "priority": "high",
  "sound": "default",
  "channelId": "agents"
}
```

| Field | Value |
| --- | --- |
| `to` | The phone's Expo push token. |
| `title`, `body` | One of three fixed texts, one per `type`. Never anything from the session. |
| `data.type` | `approval`, `finished`, or `failed`. |
| `data.hostId` | The fingerprint of the host's public key, as shown by `sotdae-host status`. It is not the computer's name or address. |
| `data.sessionId` | The session's random id. |

No prompt, agent output, command, file name, path, diff, project name,
computer name, user name, or terminal content is ever part of a notification.
When you tap one, the app connects to the host over the encrypted channel and
loads the session from there.

### What the push services can see

| Service | Sees |
| --- | --- |
| Expo push service | The push token, the message above, the time, and the host computer's public IP address (it makes the request). It can link notifications from the same host by `hostId` and to the same phone by token. |
| Firebase Cloud Messaging (Android) or Apple Push Notification service (iOS) | What Expo forwards: the device's platform push token and the same message. They can see that the app received a notification and when. |

Any of them could therefore learn how often your agents ask for approval or
finish a turn, and from which network address. None of them can learn what
the agents are doing.

### Why this path

A notification has to reach a phone that is asleep or has the app closed, and
on both platforms only the operating system's push service can do that: FCM
on Android, APNs on iOS. The choice is only how the host gets a message to
them. The options considered:

| Option | Trust footprint |
| --- | --- |
| **Expo push service** (chosen) | The host needs no credentials: the phone's push token is the whole address. Expo holds the FCM and APNs credentials of the app's publisher. One more party (Expo) sees the metadata above. |
| Host calls FCM and APNs directly | Every host would need the publisher's FCM service account key and APNs signing key. Shipping those to every user's computer gives anyone with a host install the power to push to every Sotdae user. |
| A Sotdae push server | Same metadata as Expo, plus a server the project would have to run, secure, and be trusted for. Not compatible with "no account system". |
| UnifiedPush or ntfy | No iOS support: Apple allows background delivery only through APNs. |

The Expo push service therefore has the smallest footprint that works on both
platforms: it sees only metadata, the host stores no secrets, and there is no
Sotdae server. The app does not enable Expo's optional push access token, so
anyone who learns a phone's push token can send it notifications. Such a
notification can at most open a session of a host the phone already paired
with: the app ignores a tapped notification whose `hostId` it does not know,
and it never trusts notification data for content.

### Where the push settings are kept

- On the phone: the push token comes from the OS and Expo each time the app
  starts. The mute settings are kept in the OS secure store.
- On the host: each paired device's token and mute settings are in
  `push.json` in the host's state directory (mode 0600). The phone sends them
  again on every connection, so the host always has the current ones. Revoking
  the device deletes its entry. A token the push service reports as no longer
  registered is dropped.
- The host logs whether push is on, muted, or off for a device, and failed
  deliveries by device id. It never logs the token.
- Forgetting a computer on the phone tells it to delete the phone's token. If
  the computer is out of reach at that moment, it keeps the token and may
  keep sending notifications until the app reaches it again: the app keeps
  the forgotten computer's address and key, retries when it starts or comes
  to the foreground, and then deletes them. While the app is open it does not
  show notifications from a computer that is not paired. To stop pushes for
  good right away, revoke the device on the computer
  (`sotdae-host devices revoke`).

### Turning it off

- The **Alerts** button in a chat's header mutes that session; the same button
  on a computer's session list mutes all of its sessions. Muting takes effect
  on the host, so a muted event is never sent to Expo at all.
- Denying the notification permission turns push off: the app then sends the
  host no token, and the host sends nothing.
- A phone build without push credentials (see
  [apps/mobile/README.md](../apps/mobile/README.md#push-notifications)) never
  registers a token.

## On the phone

The device key, paired hosts, computers forgotten while out of reach (until
they are told to stop pushing), and mute settings are in the OS secure store
(Keychain on iOS, Android Keystore-backed storage); on iOS the items are
readable only on this device after the first unlock. Conversations and
terminal output are kept in memory while the app runs and are not written to
storage.

## On the computer: Claude Code hook token

Each Claude Code session reports to the daemon with a random bearer token in
a settings file only the user can read, deleted when the session ends. It is
not in the command line or in the environment, so commands Claude Code runs
do not inherit it. A program running as the same user can still read the
file while the session runs; with the token it could post made-up hook events
for that session: chat text, approval cards (and their notifications), or
events that close an open card. It cannot approve anything: a phone's answer
only reaches the request it was given for, and a closed card leaves the
request to the terminal.
