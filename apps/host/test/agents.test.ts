// Agent sessions end to end over a real connection, with an adapter whose
// events the test controls: numbering, replay, phone requests, and approvals.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import type { ClientEvent, SotdaeClient } from '@sotdae/protocol';
import { FakeAdapter, connect, startTestHost, type TestHost } from './helpers.ts';

let host: TestHost;
let client: SotdaeClient;
const agent = new FakeAdapter();

before(async () => {
  host = await startTestHost({ agent });
  client = await connect(host, { token: host.pairing.issue().token });
});
after(async () => {
  client.close();
  await host.close();
});

function until<T extends ClientEvent>(match: (event: ClientEvent) => event is T, timeoutMs = 3000): Promise<T> {
  const waiting = new Error('timed out');
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      off();
      reject(waiting);
    }, timeoutMs);
    const off = client.onEvent((event) => {
      if (!match(event)) return;
      clearTimeout(timer);
      off();
      resolve(event);
    });
  });
}

test('agent events share the session sequence with output and replay with it', async () => {
  // The adapter reports ready right after the session starts, possibly in the same read as `created`.
  const ready = until((e): e is ClientEvent => e.t === 'sessions' && e.sessions.some((s) => s.agent?.state === 'ready'));
  const session = await client.createSession({ preset: 'agent', cols: 80, rows: 24 });
  assert.deepEqual(session.agent, { kind: 'claude', version: '1.0.0', state: 'starting' });
  await ready;

  const events: ClientEvent[] = [];
  client.onEvent((event) => {
    if (event.t !== 'sessions' && event.sessionId === session.id) events.push(event);
  });
  await client.attach(session.id, 1, ['terminal', 'agent']);
  const agentHost = agent.hosts.at(-1)!;
  agentHost.emit({ type: 'turn_started', turnId: 't1' });
  const echoed = until((e): e is ClientEvent => e.t === 'output' && Buffer.from(e.data, 'base64').toString().includes('typed'));
  client.sendInput(session.id, new TextEncoder().encode('typed\r'));
  await echoed;
  agentHost.emit({ type: 'turn_finished', turnId: 't1', status: 'completed' });
  await until((e): e is ClientEvent => e.t === 'agent' && e.event.type === 'turn_finished');

  const seqs = events.map((e) => (e.t === 'sessions' ? 0 : e.seq));
  assert.deepEqual(seqs, seqs.map((_, i) => seqs[0]! + i), 'contiguous');
  assert.equal(events[0]!.t, 'agent');
  assert.equal(events.at(-1)!.t, 'agent');

  // A fresh attach for agent events only replays them without the output.
  const replayed: string[] = [];
  const off = client.onEvent((event) => {
    if (event.t === 'agent' && event.sessionId === session.id) replayed.push(event.event.type);
    if (event.t === 'output' && event.sessionId === session.id) replayed.push('output');
  });
  // The replay follows `attached`; it ends with the last event.
  const replayedAll = until((e): e is ClientEvent => e.t === 'agent' && e.event.type === 'turn_finished');
  await client.attach(session.id, 1, ['agent']);
  await replayedAll;
  off();
  assert.deepEqual(replayed, ['turn_started', 'turn_finished']);
  await client.kill(session.id);
});

test('a phone answers an approval once, prompts, and interrupts', async () => {
  const session = await client.createSession({ preset: 'agent', cols: 80, rows: 24 });
  await client.attach(session.id, 1, ['terminal', 'agent']);
  const index = agent.hosts.length - 1;
  agent.approvals[index]!.add(
    {
      type: 'approval',
      id: 'a1',
      title: 'Run this command?',
      detail: 'touch file',
      truncated: false,
      choices: [
        { id: 'allow', label: 'Allow', kind: 'approve' },
        { id: 'deny', label: 'Deny', kind: 'deny' },
      ],
    },
    () => {},
  );
  const resolved = until((e): e is ClientEvent => e.t === 'agent' && e.event.type === 'approval_resolved');
  await client.approve(session.id, 'a1', 'allow');
  const event = await resolved;
  assert.deepEqual(event.t === 'agent' && event.event, { type: 'approval_resolved', id: 'a1', choiceId: 'allow', by: 'phone' });
  // The second answer finds the approval settled.
  await assert.rejects(client.approve(session.id, 'a1', 'deny'), { code: 'not_found' });

  const echoed = until((e): e is ClientEvent => e.t === 'output' && Buffer.from(e.data, 'base64').toString().includes('next step'));
  await client.prompt(session.id, 'next step');
  await echoed;
  await client.interrupt(session.id);
  assert.deepEqual(agent.requests.slice(-3), ['approve a1 allow', 'prompt next step', 'interrupt']);
  await client.kill(session.id);
});

test('an approval still open when the session ends is settled before exit', async () => {
  const session = await client.createSession({ preset: 'agent', cols: 80, rows: 24 });
  await client.attach(session.id, 1, ['agent']);
  agent.approvals.at(-1)!.add(
    { type: 'approval', id: 'a1', title: 'Change this file?', detail: 'hello.py', truncated: false, choices: [{ id: 'allow', label: 'Allow', kind: 'approve' }] },
    () => {},
  );
  const tail: string[] = [];
  client.onEvent((event) => {
    if (event.t === 'agent' && event.sessionId === session.id) tail.push(`${event.event.type}${event.event.type === 'approval_resolved' ? ` ${event.event.by}` : ''}`);
    if (event.t === 'exit' && event.sessionId === session.id) tail.push('exit');
  });
  const exited = until((e): e is ClientEvent => e.t === 'exit' && e.sessionId === session.id);
  await client.kill(session.id);
  await exited;
  assert.deepEqual(tail.slice(-2), ['approval_resolved agent', 'exit']);
  await assert.rejects(client.approve(session.id, 'a1', 'allow'), { code: 'unsupported' });
});
