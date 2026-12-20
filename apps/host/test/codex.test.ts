// The Codex adapter, driven by the JSON-RPC messages recorded between a real
// Codex terminal interface and `codex app-server` (sanitized).
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { agentEventSchema, type AgentEvent } from '@sotdae/protocol';
import type { AgentHost } from '../src/agents/adapter.ts';
import { CodexSession } from '../src/agents/codex.ts';
import { silentLogger } from '../src/log.ts';

const THREAD = '01a29315-87e7-7b33-a50e-f3973ebf59ac';

interface Line {
  dir: 'c2s' | 's2c' | 'phone';
  msg: Record<string, unknown>;
}

const lines: Line[] = readFileSync(new URL('./fixtures/codex-session.jsonl', import.meta.url), 'utf8')
  .split('\n')
  .filter(Boolean)
  .map((line) => JSON.parse(line) as Line);

function threadOf(msg: Record<string, unknown>): unknown {
  const params = msg.params;
  return typeof params === 'object' && params !== null && 'threadId' in params ? params.threadId : undefined;
}

function setUp() {
  const events: AgentEvent[] = [];
  const states: string[] = [];
  const toServer: string[] = [];
  const toTui: string[] = [];
  const host: AgentHost = {
    emit: (event) => events.push(agentEventSchema.parse(event)),
    setState: (state) => states.push(state),
    writeTerminal: () => assert.fail('Codex prompts go through the app server'),
    log: silentLogger,
  };
  const session = new CodexSession(host, '/tmp/demo', { toServer: (l) => toServer.push(l), toTui: (l) => toTui.push(l) });
  return { session, events, states, toServer, toTui };
}

/** Replays the recording; the phone answers where the recording says it did. */
function replay() {
  const run = setUp();
  for (const { dir, msg } of lines) {
    if (dir === 's2c') run.session.fromServer(JSON.stringify(msg));
    else if (dir === 'c2s') run.session.fromTui(JSON.stringify(msg));
    else {
      const approval = run.events.findLast((e) => e.type === 'approval');
      assert.ok(approval);
      const accept = approval.choices.find((c) => c.label === 'Yes');
      assert.ok(accept);
      void run.session.approve(approval.id, accept.id);
    }
  }
  return run;
}

test('the bridge passes every message through unchanged, except the one the phone answered', () => {
  const { toServer, toTui } = replay();
  const s2c = lines.filter((l) => l.dir === 's2c').map((l) => JSON.stringify(l.msg));
  assert.deepEqual(toTui, s2c);
  // The phone's answer goes to the app server in the place it was given.
  assert.deepEqual(
    toServer,
    lines.filter((l) => l.dir !== 's2c').map((l) => JSON.stringify(l.msg)),
  );
});

test('a recorded session becomes a conversation with a command, a diff, and two approvals', () => {
  const { events, states } = replay();
  assert.deepEqual(states, ['ready']);
  // The interface's ephemeral side thread (naming the conversation) is not shown.
  assert.deepEqual(
    events.filter((e) => e.type === 'turn_started' || e.type === 'turn_finished').map((e) => e.type),
    ['turn_started', 'turn_finished', 'turn_started', 'turn_finished'],
  );

  const messages = new Map<string, string>();
  for (const e of events) if (e.type === 'message') messages.set(`${e.role}:${e.id}`, (messages.get(`${e.role}:${e.id}`) ?? '') + e.text);
  assert.deepEqual(
    [...messages].map(([key, text]) => `${key.split(':')[0]}: ${text}`),
    [
      'user: Make the changes',
      'assistant: I will create a file and edit hello.py.',
      'assistant: Created the file and updated hello.py.',
      'user: second prompt from phone',
      'assistant: Second answer from the mock.',
    ],
  );
  assert.ok(events.filter((e) => e.type === 'message' && e.done).length === 5);

  const command = events.filter((e) => e.type === 'tool' && e.id === 'call_1_1');
  assert.deepEqual(command.map((e) => e.type === 'tool' && [e.name, e.title, e.status]), [
    ['shell', "/bin/zsh -lc 'touch made-by-codex.txt'", 'running'],
    ['shell', "/bin/zsh -lc 'touch made-by-codex.txt'", 'completed'],
  ]);

  const approvals = events.filter((e) => e.type === 'approval');
  assert.deepEqual(
    approvals.map((e) => e.type === 'approval' && [e.title, e.toolId, e.choices.map((c) => c.label)]),
    [
      ['Run this command?', 'call_1_1', ['Yes', "Yes, and don't ask again", 'No, and stop']],
      ['Apply these changes?', 'call_3_0', ['Yes', 'Yes, for this session', 'No', 'No, and stop']],
    ],
  );
  // The command exactly as the app server will run it, not a summary of its actions.
  assert.equal(
    approvals[0]!.type === 'approval' && approvals[0]!.detail,
    "/bin/zsh -lc 'touch made-by-codex.txt'\n\nDirectory: /tmp/demo\nReason: Create the demo file?",
  );
  assert.deepEqual(
    events.filter((e) => e.type === 'approval_resolved').map((e) => e.type === 'approval_resolved' && [e.choiceId, e.by]),
    [
      ['d0', 'phone'],
      ['d0', 'terminal'],
    ],
  );

  const diff = events.findLast((e) => e.type === 'diff');
  assert.deepEqual(diff, {
    type: 'diff',
    id: 'call_3_0:hello.py',
    toolId: 'call_3_0',
    path: 'hello.py',
    change: 'modify',
    unified: "@@ -1,2 +1,2 @@\n def hello():\n-    return 'hi'\n+    return 'hello'\n",
    additions: 1,
    deletions: 1,
    truncated: false,
  });
});

test("the terminal's late answer to a request the phone answered is dropped", () => {
  const run = setUp();
  const upTo = lines.findIndex((l) => l.dir === 'phone');
  for (const { dir, msg } of lines.slice(0, upTo)) {
    if (dir === 's2c') run.session.fromServer(JSON.stringify(msg));
    else if (dir === 'c2s') run.session.fromTui(JSON.stringify(msg));
  }
  const approval = run.events.findLast((e) => e.type === 'approval')!;
  void run.session.approve(approval.id, 'd0');
  const sent = run.toServer.length;
  run.session.fromTui(JSON.stringify({ id: 0, result: { decision: 'cancel' } }));
  assert.equal(run.toServer.length, sent);
});

test('phone prompts start a turn, or steer the running one, and interrupt stops it', async () => {
  const run = setUp();
  const upTo = lines.findIndex((l) => l.dir === 's2c' && l.msg.method === 'turn/completed' && threadOf(l.msg) === THREAD);
  // Before the conversation is open there is nothing to send a prompt to.
  await assert.rejects(run.session.prompt('too early'), { code: 'unsupported' });
  // Here the terminal answers every approval, the phone's one included.
  for (const { dir, msg } of lines.slice(0, upTo)) {
    if (dir === 's2c') run.session.fromServer(JSON.stringify(msg));
    else run.session.fromTui(JSON.stringify(msg));
  }

  const answer = (method: string) => {
    const request = JSON.parse(run.toServer.at(-1)!) as { id: string; method: string; params: Record<string, unknown> };
    assert.equal(request.method, method);
    run.session.fromServer(JSON.stringify({ id: request.id, result: {} }));
    return request.params;
  };

  // A turn is running: the prompt steers it, and interrupt names it.
  const steering = run.session.prompt('also add a test');
  const steer = answer('turn/steer');
  await steering;
  assert.equal(steer.threadId, THREAD);
  assert.equal(steer.expectedTurnId, '01a29315-97e9-7963-a05c-29ea0a481e39');
  assert.deepEqual(steer.input, [{ type: 'text', text: 'also add a test', text_elements: [] }]);
  const interrupting = run.session.interrupt();
  assert.deepEqual(answer('turn/interrupt'), { threadId: THREAD, turnId: '01a29315-97e9-7963-a05c-29ea0a481e39' });
  await interrupting;
  // The daemon's own replies are not passed to the terminal interface.
  assert.ok(!run.toTui.some((l) => l.includes('sotdae-')));

  // After the turn ends, a prompt starts a new one.
  run.session.fromServer(JSON.stringify(lines[upTo]!.msg));
  const starting = run.session.prompt('next');
  assert.equal(answer('turn/start').threadId, THREAD);
  await starting;
});
