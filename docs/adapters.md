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
  can also be answered in the terminal. The host decides each request once,
  by whichever answer it sees first, withdraws the other side's card or
  prompt, and refuses a later answer from the phone.
- The adapter relies only on what the CLI's documentation guarantees. Where
  the documentation is silent, the adapter takes the choice that keeps the
  terminal in charge, and says so here.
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
  terminalInput?(): boolean;  // before typed input reaches the CLI; true drops it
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

`approvals.ts` holds the open approvals of a session and settles each one
exactly once: `add` emits `approval`, a phone's `answer` delivers the choice
and emits `approval_resolved` with `by: "phone"`, and `settle` records an
answer given in the terminal (`terminal`) or a request that ended otherwise
(`agent`). An answer to a settled request fails with `not_found`, which the
phone shows as "already answered".

Text that reaches the phone goes through `text.ts`: titles and results are
cut to the protocol limits, and diffs are built with the paths relative to
the session's directory. An approval's `detail` is the agent's text exactly
(the command, the file, the plan), with no characters removed; when it had to
be cut, or the diff needed to review an edit was cut, the approval is marked
`truncated` and offers only its deny choices. The phone shows control,
format, and separator characters in it as visible codes. A choice that
changes permissions beyond this request carries a `scope` that says what it
saves and where.

## Claude Code

Interfaces, all documented in the Claude Code hooks and settings references:

- `--settings <file>` adds hook settings for this session only; the user's
  own settings files are not touched.
- HTTP hooks (`type: "http"`) post each hook's input to the daemon at
  `http://127.0.0.1:<port>/hooks/<session key>`, with
  `Authorization: Bearer <token>`. The token is random per session and
  compared in constant time; any other request gets 404. It is written into
  the settings file (mode 0600, in a fresh 0700 temporary directory, deleted
  when the session ends), so it is neither in the argv other local users can
  see nor in the environment that commands Claude Code runs inherit.
- Hook output answers `PermissionRequest` with
  `hookSpecificOutput.decision` (`allow`, with `updatedPermissions` for the
  "don't ask again" style suggestions, or `deny`). Output without a decision
  leaves the request to Claude Code's own prompt.

Minimum version: 2.1.335, the first release with every hook used below.
`probe` runs `claude --version` and reports an older or unreadable version.

| Hook | Agent events |
| --- | --- |
| `UserPromptSubmit` | `turn_started`, the user `message` |
| `MessageDisplay` | assistant `message` chunks, as displayed |
| `PreToolUse` | `tool` running; for `Edit`, `MultiEdit`, `Write`, `NotebookEdit` also the planned `diff` |
| `PermissionRequest` | `approval` (see below) |
| `PostToolUse` | `tool` completed with a result summary; the final `diff` of file tools |
| `PostToolUseFailure` | `tool` failed, or declined when interrupted |
| `Stop`, `StopFailure`, `Interrupt` | `turn_finished` completed, failed, or interrupted |
| `SessionStart`, `SessionEnd` | agent `ready` |

Any hook other than `PostToolUse` and `PostToolUseFailure` of a parallel
call means Claude Code went on, so it settles the open approvals.

### Approvals

What the hooks reference guarantees: a `PermissionRequest` hook "runs when
Claude Code is about to ask you for permission", a decision it returns
answers the request, and a hook that returns no decision or times out leaves
the request to the normal permission flow. It does not say whether the
terminal shows its prompt while the hook runs (it says hooks run alongside
the host only for `--permission-prompt-tool` and Agent SDK `canUseTool`
hosts). The adapter therefore has two modes.

**Default: the phone shows, the terminal answers.** The hook returns no
decision at once, so Claude Code asks in the terminal as it does without
Sotdae. The phone shows the request (title and exact detail) with no choices
and a button that opens the terminal. The card is settled when Claude Code
reports how the request ended:

| What happens at the prompt | Hooks that follow (recorded with 2.1.353) | Card |
| --- | --- | --- |
| Allowed | `PostToolUse` of that call | settled, `agent` |
| Denied (or `Esc`) | `Interrupt` with `reason: "permission_denied"`, `via: "terminal"` | settled, `terminal` |
| Anything else | the next hook of the session | settled, `agent` |

**Opt-in: phone approvals** (`sotdae-host start --claude-phone-approvals`).
The daemon holds the hook (hook timeout one hour) so a phone can answer, and
the hook's status message says "Waiting for an answer from the Sotdae app.
Press any key to answer here instead." The terminal stays in charge:

- Any key typed into the session while a request is held takes it back. The
  daemon releases the hook with no decision, settles the phone's card as
  `terminal`, and drops that key, so it cannot pick an option in the prompt
  Claude Code then shows. Typing again answers that prompt.
- A phone's answer goes to Claude Code as the hook's decision; the card is
  settled as `phone` and the next key typed reaches Claude Code unchanged.
- Each request is decided once: the daemon sees both the phone's answer and
  the terminal's input, takes the first, and refuses the other side's later
  answer with `not_found`.
- If Claude Code drops the held hook (timeout, or the session ends), the card
  is settled as `agent`.

Limit: in this mode the hook may hold Claude Code's prompt back until a key
is pressed (the documentation does not say either way; with 2.1.353 the
prompt was shown while the hook was held). It never decides anything without
a phone answer or a key press.

Choices in phone approvals: Allow, Deny, and one choice per permission
suggestion Claude Code offers, with a `scope` naming the rule, directory, or
mode and where it is saved (`session`, the project's
`.claude/settings.local.json` or `.claude/settings.json`, or
`~/.claude/settings.json`). Deny and ask rules, unknown destinations, and
modes other than `acceptEdits` are not offered. `AskUserQuestion` with one
single-choice question becomes an approval whose choices are its options,
plus "Answer in the terminal", which releases the hook with no decision.

Prompt and interrupt go through the terminal, as at the keyboard: a prompt is
pasted with bracketed paste and submitted with Enter; interrupt sends Esc.
While a request is open, a prompt from the phone is refused, because typed
text would land in the permission prompt.

A session whose hooks report nothing within a minute (hooks turned off by
`disableAllHooks`, `allowManagedHooksOnly`, or `allowedHttpHookUrls`, or a
prompt waiting in the terminal) is reported as `unavailable` with that
explanation.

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
shows its own prompt, and the daemon shows the same request on the phone.
Both answers pass through the daemon, so it decides which came first. A
phone's answer goes to the app server as the response to that request; the app
server then tells the terminal interface that the request is resolved
(`serverRequest/resolved`, documented in the app server guide), and a later
answer from the terminal is dropped. An answer typed in the terminal first
goes through unchanged and settles the phone's card as `terminal`; a request
the app server resolves otherwise (`serverRequest/resolved`) settles it as
`agent`.

The detail is the request's `command` exactly as the app server will run it,
with its `cwd` and `reason`, not the parsed `commandActions`; a network
request shows its `host` and `protocol` from `networkApprovalContext`, and a
file change its paths (the change itself is in its diffs). Choices are the
decisions the request offers, labeled as Codex labels them (Yes; Yes, for
this session; Yes, and don't ask again; No; No, and stop); the persistent
ones carry a `scope`, such as the command prefix an execpolicy amendment
saves. Decisions the adapter cannot describe are not offered.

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
| `apps/host/test/claude.test.ts` | Hook inputs recorded from real Claude Code sessions (`fixtures/claude-*.jsonl`, including requests answered at the terminal prompt), every order of phone and terminal answers, and the hook endpoint over HTTP |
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
user's Codex login and settings are never read. The demo host gets only an
allow-listed environment (`PATH`, terminal and locale variables, and the
demo's own `HOME`, `CODEX_HOME`, and key), so no API key or token of the
user's shell reaches it, and it offers only Codex and a shell
(`--presets codex,shell`). It listens on all interfaces like a real host. It
needs only Codex on the `PATH`.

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

With Codex 0.179 on macOS the edit sometimes never completes: the file
helper Codex starts for `apply_patch` stops responding, and the turn stays
"Working". This was also seen with Codex alone, without Sotdae. The diff is
shown before the edit runs; stop the turn from the phone or the terminal.
