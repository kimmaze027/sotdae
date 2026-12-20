// The Claude Code adapter, driven by hook events recorded from a real Claude
// Code session (sanitized), and its hook endpoint over HTTP.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { agentEventSchema, type AgentEvent } from '@sotdae/protocol';
import type { AgentHost } from '../src/agents/adapter.ts';
import { ClaudeAdapter, ClaudeSession, HOOK_TOKEN_ENV, type HookReply } from '../src/agents/claude.ts';
import { silentLogger } from '../src/log.ts';

const CWD = '/tmp/demo';

function fixture(name: string): Record<string, unknown>[] {
  return readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

function fakeHost() {
  const events: AgentEvent[] = [];
  const typed: string[] = [];
  const states: string[] = [];
  const host: AgentHost = {
    // Every event must pass the protocol schema, as the session manager checks.
    emit: (event) => events.push(agentEventSchema.parse(event)),
    setState: (state) => states.push(state),
    writeTerminal: (data) => typed.push(data),
    log: silentLogger,
  };
  return { host, events, typed, states };
}

interface Reply extends HookReply {
  output: object | undefined;
  abort(): void;
}

function reply(): Reply {
  let onAbort: (() => void) | undefined;
  const r: Reply = {
    output: undefined,
    send(output) {
      r.output ??= output;
    },
    onAbort(listener) {
      onAbort = listener;
    },
    abort() {
      onAbort?.();
    },
  };
  return r;
}

/** Replays a fixture; `answer` runs when a PermissionRequest arrives. */
function replay(name: string, answer: (session: ClaudeSession, events: AgentEvent[], reply: Reply) => void) {
  const fake = fakeHost();
  const session = new ClaudeSession(fake.host, CWD);
  const replies: Reply[] = [];
  for (const event of fixture(name)) {
    const r = reply();
    replies.push(r);
    session.handle(event as Record<string, unknown> & { hook_event_name: string }, r);
    if (event.hook_event_name === 'PermissionRequest') answer(session, fake.events, r);
  }
  return { ...fake, session, replies };
}

function lastApproval(events: AgentEvent[]) {
  const approval = events.findLast((e) => e.type === 'approval');
  assert.ok(approval);
  return approval;
}

test('a session with a command and an edit becomes a conversation with tool calls and a diff', () => {
  let asked = 0;
  const { events, states, replies } = replay('claude-session.jsonl', (session, events, r) => {
    // The phone answers the first request; the second is answered in the terminal.
    if (asked++ === 0) {
      void session.approve(lastApproval(events).id, 'allow');
      assert.deepEqual(r.output, { hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'allow' } } });
    }
  });
  assert.deepEqual(states, ['ready']);
  const types = events.map((e) => e.type);
  assert.equal(types[0], 'turn_started');
  assert.equal(types.at(-1), 'turn_finished');

  const user = events.find((e) => e.type === 'message' && e.role === 'user');
  assert.deepEqual(user && user.type === 'message' && [user.text, user.done], ['Make the changes', true]);
  const assistant = events.filter((e) => e.type === 'message' && e.role === 'assistant').map((e) => e.type === 'message' && e.text);
  assert.deepEqual(assistant, ['I will create a file, then edit hello.py.', 'Created claude-file.txt and updated hello.py.']);

  const bash = events.filter((e) => e.type === 'tool' && e.name === 'Bash');
  assert.deepEqual(bash.map((e) => e.type === 'tool' && e.status), ['running', 'completed']);
  assert.equal(bash[0]!.type === 'tool' && bash[0]!.title, 'touch claude-file.txt');

  const approvals = events.filter((e) => e.type === 'approval');
  assert.equal(approvals.length, 2);
  const bashApproval = approvals[0]!.type === 'approval' ? approvals[0]! : undefined;
  assert.equal(bashApproval?.toolId, 'toolu_3_1');
  assert.deepEqual(bashApproval?.choices.map((c) => c.kind), ['approve', 'other', 'other', 'deny']);

  const resolved = events.filter((e) => e.type === 'approval_resolved');
  assert.deepEqual(
    resolved.map((e) => e.type === 'approval_resolved' && [e.choiceId, e.by]),
    [
      ['allow', 'phone'],
      [null, 'terminal'],
    ],
  );
  // The terminal's answer released the held hook without a decision.
  const editRequest = replies[6]!;
  assert.deepEqual(editRequest.output, {});

  // The edit shows as a diff of hello.py, first as planned and then as made, with real line numbers.
  const diffs = events.filter((e) => e.type === 'diff');
  assert.ok(diffs.every((d) => d.type === 'diff' && d.path === 'hello.py' && d.toolId === 'toolu_4_0'));
  const made = diffs.at(-1)!;
  assert.ok(made.type === 'diff');
  assert.equal(made.unified, "@@ -1,2 +1,2 @@\n def hello():\n-    return 'hi'\n+    return 'hello'\n");
  assert.deepEqual([made.additions, made.deletions, made.change], [1, 1, 'modify']);
});

test('a denial from the phone reaches Claude Code and the turn goes on', () => {
  const { events } = replay('claude-deny.jsonl', (session, events, r) => {
    void session.approve(lastApproval(events).id, 'deny');
    assert.deepEqual(r.output, {
      hookSpecificOutput: {
        hookEventName: 'PermissionRequest',
        decision: { behavior: 'deny', message: 'The user declined this from the Sotdae app.' },
      },
    });
  });
  assert.deepEqual(
    events.filter((e) => e.type === 'approval_resolved').map((e) => e.type === 'approval_resolved' && e.by),
    ['phone'],
  );
  const last = events.at(-1)!;
  assert.deepEqual(last.type === 'turn_finished' && last.status, 'completed');
});

test("the agent's own question is answered with one of its options", () => {
  const toolInput = fixture('claude-question.jsonl').find((e) => e.hook_event_name === 'PermissionRequest')!.tool_input;
  const { events } = replay('claude-question.jsonl', (session, events, r) => {
    const approval = lastApproval(events);
    assert.equal(approval.title, 'Which greeting should hello() return?');
    assert.deepEqual(approval.choices.map((c) => c.label), ['hello', 'Hello!', 'Answer in the terminal']);
    void session.approve(approval.id, 'o1');
    // AskUserQuestion is answered by allowing it with the answers added to its input.
    assert.deepEqual(r.output, {
      hookSpecificOutput: {
        hookEventName: 'PermissionRequest',
        decision: {
          behavior: 'allow',
          updatedInput: { ...(toolInput as object), answers: { 'Which greeting should hello() return?': 'Hello!' } },
        },
      },
    });
  });
  const tool = events.findLast((e) => e.type === 'tool');
  assert.ok(tool?.type === 'tool' && tool.status === 'completed' && tool.result?.includes('Hello!'));
});

test('a hook Claude Code gave up on settles its approval, and a late phone answer is refused', async () => {
  const fake = fakeHost();
  const session = new ClaudeSession(fake.host, CWD);
  const [submit, pre, permission] = fixture('claude-deny.jsonl');
  session.handle(submit as never, reply());
  session.handle(pre as never, reply());
  const r = reply();
  session.handle(permission as never, r);
  const id = lastApproval(fake.events).id;
  r.abort();
  assert.deepEqual(fake.events.at(-1), { type: 'approval_resolved', id, choiceId: null, by: 'agent' });
  await assert.rejects(session.approve(id, 'allow'), { code: 'not_found' });
});

test('a prompt from the phone is pasted as one block and submitted', async () => {
  const fake = fakeHost();
  const session = new ClaudeSession(fake.host, CWD);
  await session.prompt('line one\nline two\x1b[201~');
  assert.deepEqual(fake.typed, ['\x1b[200~line one\nline two[201~\x1b[201~', '\r']);
});

test('the hook endpoint takes events only with the session token', async () => {
  const adapter = new ClaudeAdapter();
  await adapter.start();
  try {
    const fake = fakeHost();
    const launch = adapter.launch({ sessionId: 's1', executable: '/usr/bin/claude', cwd: CWD, env: {}, host: fake.host });
    const settings = JSON.parse(launch.command[2]!) as { hooks: Record<string, { hooks: { url: string; headers: Record<string, string> }[] }[]> };
    const hook = settings.hooks.UserPromptSubmit![0]!.hooks[0]!;
    // The token is in the environment, not in the argv.
    assert.equal(hook.headers.Authorization, `Bearer $${HOOK_TOKEN_ENV}`);
    const token = launch.env[HOOK_TOKEN_ENV]!;
    assert.ok(!launch.command.join(' ').includes(token));

    const body = JSON.stringify({ hook_event_name: 'UserPromptSubmit', prompt: 'hi', prompt_id: 'p1' });
    const wrong = await fetch(hook.url, { method: 'POST', headers: { authorization: 'Bearer nope' }, body });
    assert.equal(wrong.status, 404);
    assert.equal(fake.events.length, 0);

    const right = await fetch(hook.url, { method: 'POST', headers: { authorization: `Bearer ${token}` }, body });
    assert.equal(right.status, 200);
    assert.deepEqual(await right.json(), {});
    assert.deepEqual(fake.events.map((e) => e.type), ['turn_started', 'message']);

    launch.driver.close();
    const closed = await fetch(hook.url, { method: 'POST', headers: { authorization: `Bearer ${token}` }, body });
    assert.equal(closed.status, 404);
  } finally {
    await adapter.close();
  }
});
