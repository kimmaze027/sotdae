# Agent adapters

An adapter connects one agent CLI to `sotdae-host`. It starts the CLI so that
the CLI's documented interfaces report to the host, and turns what they report
into the agent events of protocol version 2 ([protocol.md](protocol.md#version-2-agent-events)).
The phone renders those events as a chat; the terminal of the same session
keeps working as it does without Sotdae.

Ground rules for every adapter:

- The CLI runs unmodified, in the session's pseudo-terminal, under the user's
  own login and settings. The adapter adds only documented flags or settings
  to its command line.
- The adapter never reads, stores, or forwards the user's agent credentials,
  and never calls the agent vendor's API.
- The user at the keyboard is never blocked. Anything the phone can answer
  can also be answered in the terminal, and whichever answer comes first wins.
- When the installed CLI lacks an interface the adapter needs, the session
  still starts as a plain terminal and the session description says why the
  chat is unavailable.

## The contract

`apps/host/src/agents/adapter.ts`:

```ts
interface AgentAdapter {
  kind: AgentKind;          // 'claude' | 'codex', the preset's `agent` field
  label: string;            // shown in presets
  executable: string;       // looked up on the session PATH
  start?(): Promise<void>;  // once at daemon start, for shared resources
  close?(): Promise<void>;
  probe(executable, env): Promise<{ version: string | null; problem?: string }>;
  launch(options): { command: string[]; env: Record<string, string>; driver: AgentDriver };
}

interface AgentDriver {    // carries out the phone's requests
  prompt(text): Promise<void>;
  interrupt(): Promise<void>;
  approve(approvalId, choiceId): Promise<void>;  // AgentError 'not_found' once settled
  close(): void;
}
```

`launch` receives an `AgentHost` with `emit(event)` (the session numbers the
event and adds it to the session's agent buffer), `setState(state, problem?)`,
`writeTerminal(data)` (types as the user would), and a logger.

Lifecycle of an agent session:

1. At startup the daemon finds the CLI on the login shell's `PATH`, runs the
   adapter's `probe` once, and offers a preset with `agent` set.
2. A session created from that preset reports the probe's `problem`, if any,
   as agent state `unavailable` with that text; the CLI still runs in the
   terminal, with its usual command line. Restart the daemon after updating
   the CLI.
3. Otherwise `launch` returns the argv and extra environment for the
   pseudo-terminal, and a driver. The agent state is `starting` until the
   adapter hears from the CLI, then `ready`.
4. When the process exits, the session manager calls `driver.close()`.

`approvals.ts` holds the open approvals of a session and implements "first
answer wins": `add` emits `approval`, a phone's `answer` delivers the choice
and emits `approval_resolved` with `by: "phone"`, and `settle` records an
answer given in the terminal (`terminal`) or a request the agent dropped
(`agent`). An answer to a settled request fails with `not_found`, which the
phone shows as "already answered".

Text that reaches the phone goes through `text.ts`: control characters are
removed, titles and results are cut to the protocol limits, and diffs are
built with the paths relative to the session's directory.

## Claude Code

Interfaces, all documented in the Claude Code hooks and settings references:

- `--settings <json>` adds hook settings for this session only; the user's
  own settings files are not touched.
- HTTP hooks (`type: "http"`) post each hook's input to the daemon at
  `http://127.0.0.1:<port>/hooks/<session key>`, with
  `Authorization: Bearer $SOTDAE_HOOK_TOKEN`. The token is random per
  session, passed in the environment (`allowedEnvVars`), and compared in
  constant time; any other request gets 404.
- Hook output answers `PermissionRequest` with
  `hookSpecificOutput.decision` (`allow`, with `updatedPermissions` for the
  "don't ask again" style suggestions, or `deny`).

Minimum version: 2.1.335, the first release with every hook used below.
`probe` runs `claude --version` and reports an older or unreadable version.

| Hook | Agent events |
| --- | --- |
| `UserPromptSubmit` | `turn_started`, the user `message` |
| `MessageDisplay` | assistant `message` chunks, as displayed |
| `PreToolUse` | `tool` running; for `Edit`, `MultiEdit`, `Write`, `NotebookEdit` also the planned `diff` |
| `PermissionRequest` | `approval` (held open, see below) |
| `PostToolUse` | `tool` completed with a result summary; the final `diff` of file tools |
| `PostToolUseFailure` | `tool` failed, or declined when interrupted |
| `Stop`, `StopFailure`, `Interrupt` | `turn_finished` completed, failed, or interrupted |
| `SessionStart`, `SessionEnd` | agent `ready`; open approvals settled |

Approvals: Claude Code runs the `PermissionRequest` hook alongside its own
permission dialog in the terminal. The daemon keeps the hook's HTTP request
open (hook timeout one hour) until a phone answers. If the user answers in
the terminal first, Claude Code goes on, the next hook for that tool call
(`PostToolUse` or `PostToolUseFailure`) settles the approval as `terminal`,
and the held request is closed with no decision. Choices are Allow, Deny,
and one choice per permission suggestion Claude Code offers. `AskUserQuestion`
becomes an approval whose choices are the question's options.

Prompt and interrupt go through the terminal, as at the keyboard: a prompt is
pasted with bracketed paste and submitted with Enter; interrupt sends Esc.

## Codex

Interfaces, documented in the Codex CLI reference and the Codex app server
guide:

- `codex app-server`: the JSON-RPC interface Codex's own clients use, over
  stdio. It carries threads, turns, items (messages, commands, file changes,
  tool calls), and server requests for approvals.
- `codex --remote unix://<socket>`: runs the regular terminal interface
  against an app server instead of an embedded one.

For each session the daemon starts `codex app-server` in the session's
directory and runs `codex --remote unix://<socket>` in the pseudo-terminal.
The socket is the daemon's: a WebSocket endpoint on a Unix socket in the
host's state directory (mode 0700), or in a fresh 0700 temporary directory
when that path is too long for a Unix socket. The daemon passes every message
between the two unchanged and reads them on the way. It sends its own
requests only for phone actions, with ids that cannot collide with the
terminal interface's, and drops their responses before they reach the
terminal.

`probe` checks, in order: `codex --version`, that `codex --help` lists
`--remote`, and that `codex app-server --help` succeeds. Tested with Codex
0.179.0. The app server's help marks it experimental, so its messages may
change between Codex releases; the adapter tolerates unknown methods and
fields, and the fixture test pins what it relies on.

| App server message | Agent events |
| --- | --- |
| `turn/started`, `turn/completed` | `turn_started`, `turn_finished` with the turn's status and error |
| `item/started`, `item/completed`: `userMessage`, `agentMessage` | user and assistant `message` |
| `item/agentMessage/delta` | streaming assistant `message` chunks |
| `item/*`: `commandExecution`, `mcpToolCall`, `dynamicToolCall`, `webSearch` | `tool` |
| `item/*`: `fileChange` | `tool`, and one `diff` per file |
| `item/commandExecution/requestApproval`, `item/fileChange/requestApproval`, `item/tool/requestUserInput`, `item/permissions/requestApproval` | `approval` |
| `serverRequest/resolved` | `approval_resolved` |
| `error` | `error` |

Approvals: the app server sends each request to the terminal interface, which
shows its own prompt, and the daemon shows the same request on the phone. A
phone's answer goes to the app server as the response to that request; the app
server then tells the terminal interface that the request is resolved, and a
later answer from the terminal is dropped. An answer typed in the terminal
first goes through unchanged, and `serverRequest/resolved` settles the phone's
card. Choices are the decisions the request offers, labeled as Codex labels
them (Yes; Yes, for this session; Yes, and don't ask again; No; No, and stop).

Prompt and interrupt use the app server: `turn/start` (or `turn/steer` while a
turn runs) and `turn/interrupt` on the thread the terminal interface opened.

## Adding an adapter

1. Pick documented interfaces that report the conversation and let an outside
   process answer approvals without taking the terminal away. If a needed
   capability is undocumented, the agent cannot get a chat view yet.
2. Implement `AgentAdapter` in `apps/host/src/agents/<name>.ts`, using
   `Approvals` for approvals and `text.ts` for anything shown on the phone.
3. Add the kind to `agentKindSchema` in `packages/protocol/src/agent.ts` (a protocol
   change: new kinds need a new protocol version) and register the adapter in
   `daemon.ts`.
4. Record a fixture stream from a real session, sanitize it (paths under
   `/tmp/demo`, no user names, host names, or credentials), and add a test
   that replays it through the adapter and checks every event against the
   protocol schema, as `claude.test.ts` and `codex.test.ts` do.

## Tests and fixtures

| Test | Drives the adapter with |
| --- | --- |
| `apps/host/test/claude.test.ts` | Hook inputs recorded from a real Claude Code session (`fixtures/claude-*.jsonl`), and the hook endpoint over HTTP |
| `apps/host/test/codex.test.ts` | JSON-RPC lines recorded between a real Codex terminal interface and `codex app-server` (`fixtures/codex-session.jsonl`) |
| `apps/host/test/agents.test.ts` | A fake adapter through the session manager and a real WebSocket client |
| `apps/host/test/compat.test.ts` | The frozen version 1 client against a version 2 host |

Fixtures are sanitized: paths are under `/tmp/demo` or `/home/user`, and ids
are the recorded random ids.

## Demo mode without an agent account

`apps/host/demo/codex-demo.ts` runs `sotdae-host` with the real, unmodified
Codex CLI whose model is a local stand-in replying from a fixed script. Codex
reaches it through its documented custom model provider setting
(`model_providers` in `config.toml`) in a Codex home of its own, so the
user's Codex login and settings are never read. It needs only Codex on the
`PATH`.

```sh
node apps/host/demo/codex-demo.ts --dir /tmp/sotdae-demo --name demo-mac
# in another terminal:
node apps/host/bin/sotdae-host.js pair --state-dir /tmp/sotdae-demo/state --uri
```

Start a Codex session from the phone and send any prompt. The scripted turn
asks to run `touch NOTES.md` outside the sandbox, which needs an approval,
then edits `hello.py` in the demo project, which shows a diff, and ends the
turn. Answer the approval on the phone or in the terminal. Later prompts get
a short canned reply; restart the demo to run the turn again.
