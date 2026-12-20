import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { AgentAdapter, AgentHost } from '../src/agents/adapter.ts';
import { SessionManager, type StreamEvent } from '../src/sessions.ts';
import { tempDir } from './helpers.ts';

function collect(manager: SessionManager, id: string, until: (events: StreamEvent[]) => boolean, fromSeq?: number) {
  return new Promise<{ events: StreamEvent[]; replayFrom: number; truncated: boolean }>((resolve, reject) => {
    const events: StreamEvent[] = [];
    const timer = setTimeout(() => reject(new Error('timeout')), 5000);
    const attachment = manager.attach(id, fromSeq, (event) => {
      events.push(event);
      if (until(events)) done();
    });
    const done = () => {
      clearTimeout(timer);
      attachment.detach();
      resolve({ events, replayFrom: attachment.replayFrom, truncated: attachment.truncated });
    };
    events.push(...attachment.replay);
    if (until(events)) done();
  });
}

const text = (events: StreamEvent[]) =>
  events.map((e) => (e.t === 'output' ? Buffer.from(e.data).toString('utf8') : '')).join('');

function assertContiguous(events: StreamEvent[]): void {
  for (let i = 1; i < events.length; i++) assert.equal(events[i]!.seq, events[i - 1]!.seq + 1);
}

test('a session echoes input through a real pty and numbers its stream', async () => {
  const { dir, remove } = tempDir();
  const manager = new SessionManager({ defaultCwd: dir, killGraceMs: 500 });
  let changes = 0;
  manager.onChange(() => changes++);
  const info = manager.create({ command: ['/bin/cat'], title: 'cat', cols: 80, rows: 24 });
  assert.equal(info.state, 'running');
  assert.equal(info.cwd, dir);
  assert.equal(changes, 1);

  const result = collect(manager, info.id, (events) => text(events).includes('pong'));
  manager.write(info.id, new TextEncoder().encode('ping pong\n'));
  const { events } = await result;
  assert.equal(events[0]!.seq, 1);
  assertContiguous(events);

  manager.resize(info.id, 100, 30);
  assert.deepEqual([manager.list()[0]!.cols, manager.list()[0]!.rows], [100, 30]);

  const exited = collect(manager, info.id, (all) => all.some((e) => e.t === 'exit'), info.lastSeq + 1);
  manager.kill(info.id);
  const exitEvents = (await exited).events;
  const exit = exitEvents.at(-1)!;
  assert.equal(exit.t, 'exit');
  assert.equal(manager.list()[0]!.state, 'exited');
  assert.equal(manager.list()[0]!.lastSeq, exit.seq);

  manager.kill(info.id); // removes the finished session
  assert.equal(manager.list().length, 0);
  assert.equal(changes, 3);
  remove();
});

test('a fake agent CLI runs to completion and reports its exit code', async () => {
  const { dir, remove } = tempDir();
  const manager = new SessionManager({ defaultCwd: dir });
  const script = 'process.stdout.write("agent ready\\n"); process.stdin.once("data", (d) => { process.stdout.write("got " + d); process.exit(3); });';
  const info = manager.create({ command: [process.execPath, '-e', script], title: 'agent', cols: 80, rows: 24 });
  const run = collect(manager, info.id, (events) => events.some((e) => e.t === 'exit'));
  await new Promise((r) => setTimeout(r, 300));
  manager.write(info.id, new TextEncoder().encode('hello\r'));
  const { events } = await run;
  assert.match(text(events), /agent ready/);
  assert.match(text(events), /got hello/);
  const exit = events.at(-1)!;
  assert.ok(exit.t === 'exit' && exit.exitCode === 3);
  assertContiguous(events);
  remove();
});

test('attach replays from a sequence number and reports truncation', async () => {
  const { dir, remove } = tempDir();
  // A tiny buffer forces old output out; no merging, so it holds several messages.
  const manager = new SessionManager({ defaultCwd: dir, bufferBytes: 2048, coalesceMs: 0 });
  const script = 'for (let i = 0; i < 200; i++) process.stdout.write(`line ${i} ${"x".repeat(40)}\\n`); setTimeout(() => {}, 200);';
  const info = manager.create({ command: [process.execPath, '-e', script], title: 'spam', cols: 80, rows: 24 });
  await collect(manager, info.id, (events) => events.some((e) => e.t === 'exit'));
  const last = manager.list()[0]!.lastSeq;

  const all = manager.attach(info.id, undefined, () => {});
  assert.equal(all.truncated, true, 'early output was dropped');
  assert.ok(all.replayFrom > 1);
  assert.equal(all.replay.at(-1)!.seq, last);
  assertContiguous(all.replay);
  assert.match(text(all.replay), /line 199/);

  const tail = manager.attach(info.id, last, () => {});
  assert.equal(tail.truncated, false);
  assert.deepEqual(tail.replay.map((e) => e.seq), [last]);

  const ahead = manager.attach(info.id, last + 50, () => {});
  assert.equal(ahead.replayFrom, last + 1);
  assert.equal(ahead.replay.length, 0);
  remove();
});

test('a busy terminal does not push agent events out of the replay', async () => {
  const { dir, remove } = tempDir();
  let agentHost: AgentHost | undefined;
  // Output well past the terminal buffer, after the agent event below.
  const script = 'setTimeout(() => { for (let i = 0; i < 200; i++) process.stdout.write(`line ${i} ${"x".repeat(40)}\\n`); }, 100); setTimeout(() => {}, 400);';
  const adapter: AgentAdapter = {
    kind: 'claude',
    label: 'Busy agent',
    executable: 'node',
    probe: async () => ({ version: '1.0.0' }),
    launch: (options) => {
      agentHost = options.host;
      const driver = { prompt: async () => {}, interrupt: async () => {}, approve: async () => {}, close: () => {} };
      return { command: [options.executable, '-e', script], env: {}, driver };
    },
  };
  const manager = new SessionManager({ defaultCwd: dir, bufferBytes: 2048, coalesceMs: 0, agents: [{ adapter, probe: { version: '1.0.0' } }] });
  const info = manager.create({ command: [process.execPath], agent: 'claude', title: 'agent', cols: 80, rows: 24 });
  agentHost!.emit({ type: 'turn_started', turnId: 't1' });
  await collect(manager, info.id, (events) => events.some((e) => e.t === 'exit'));

  const agent = manager.attach(info.id, 1, () => {}, { terminal: false, agent: true });
  assert.equal(agent.truncated, false);
  assert.deepEqual(agent.replay.map((e) => e.t), ['agent', 'exit']);

  const terminal = manager.attach(info.id, 1, () => {}, { terminal: true, agent: false });
  assert.equal(terminal.truncated, true);
  assert.ok(terminal.replay.every((e) => e.t !== 'agent'));
  assert.equal(terminal.replay.filter((e) => e.t === 'exit').length, 1);
  assertContiguous(terminal.replay);

  const both = manager.attach(info.id, 1, () => {}, { terminal: true, agent: true });
  assert.equal(both.truncated, true);
  assert.equal(both.replayFrom, terminal.replayFrom);
  assert.deepEqual(both.replay.map((e) => e.seq), terminal.replay.map((e) => e.seq));
  remove();
});

test('spawn failures and unknown sessions are reported', () => {
  const { dir, remove } = tempDir();
  const manager = new SessionManager({ defaultCwd: dir });
  assert.throws(() => manager.write('nope', new Uint8Array(1)), { code: 'not_found' });
  assert.throws(
    () => manager.create({ command: ['/bin/sh'], title: 'x', cwd: '/definitely/not/here', cols: 80, rows: 24 }),
    { code: 'spawn_failed' },
  );
  assert.throws(
    () => manager.create({ command: ['no-such-agent-cli'], title: 'x', cols: 80, rows: 24 }),
    { code: 'spawn_failed' },
  );
  remove();
});

test('shutdown ends running sessions', async () => {
  const { dir, remove } = tempDir();
  const manager = new SessionManager({ defaultCwd: dir, killGraceMs: 500 });
  manager.create({ command: ['/bin/sh', '-c', 'trap "" HUP; sleep 30'], title: 'stubborn', cols: 80, rows: 24 });
  manager.create({ command: ['/bin/cat'], title: 'cat', cols: 80, rows: 24 });
  await manager.shutdown();
  assert.deepEqual(manager.list().map((s) => s.state), ['exited', 'exited']);
  remove();
});

test('output that arrives in a burst is merged into few messages', async () => {
  const { dir, remove } = tempDir();
  const manager = new SessionManager({ defaultCwd: dir, coalesceMs: 50 });
  const script = 'for (let i = 0; i < 500; i++) process.stdout.write("x"); setTimeout(() => {}, 200);';
  const info = manager.create({ command: [process.execPath, '-e', script], title: 'burst', cols: 80, rows: 24 });
  const { events } = await collect(manager, info.id, (all) => all.some((e) => e.t === 'exit'));
  assert.equal(text(events).replace(/\s/g, ''), 'x'.repeat(500));
  assert.ok(events.filter((e) => e.t === 'output').length <= 5, `got ${events.length} messages`);
  assertContiguous(events);
  remove();
});

test('the replay buffer is bounded by message count, not just bytes', async () => {
  const { dir, remove } = tempDir();
  const manager = new SessionManager({ defaultCwd: dir, coalesceMs: 0, bufferEvents: 5 });
  const script = 'let i = 0; const t = setInterval(() => { process.stdout.write("."); if (++i === 30) clearInterval(t); }, 5);';
  const info = manager.create({ command: [process.execPath, '-e', script], title: 'drip', cols: 80, rows: 24 });
  await collect(manager, info.id, (all) => all.some((e) => e.t === 'exit'));
  const last = manager.list()[0]!.lastSeq;
  assert.ok(last > 5, `expected more than 5 messages, got ${last}`);
  const replay = manager.attach(info.id, 1, () => {});
  assert.equal(replay.truncated, true);
  assert.equal(replay.replay.length, 5);
  assert.equal(replay.replay.at(-1)!.seq, last);
  remove();
});
