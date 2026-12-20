// Push notifications: which agent events lead to one, what a payload carries,
// the Expo push service's answers, and push settings over a real connection.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { statSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { RequestError, generateKeyPair, fingerprint, type AgentEvent } from '@sotdae/protocol';
import { silentLogger } from '../src/log.ts';
import { ExpoPushSender, Notifier, PushStore, type PushMessage, type PushResult, type PushSender } from '../src/push.ts';
import { connect, startTestHost, tempDir } from './helpers.ts';

const DELAY = 30;

class RecordingSender implements PushSender {
  readonly sent: PushMessage[] = [];
  results: (message: PushMessage) => PushResult = () => ({ ok: true });

  async send(messages: PushMessage[]): Promise<PushResult[]> {
    this.sent.push(...messages);
    return messages.map((m) => this.results(m));
  }
}

function setup(devices: Record<string, { token: string | null; muted?: boolean; mutedSessions?: string[] }>, connected: string[] = []) {
  const { dir, remove } = tempDir();
  const store = new PushStore(join(dir, 'push.json'), silentLogger);
  for (const [id, d] of Object.entries(devices)) {
    store.set(id, { token: d.token ? { service: 'expo', token: d.token } : null, muted: d.muted ?? false, mutedSessions: d.mutedSessions ?? [] });
  }
  const paired = new Set(Object.keys(devices));
  const sender = new RecordingSender();
  const notifier = new Notifier({
    hostId: 'host-1',
    store,
    sender,
    pairedDevices: () => paired,
    isConnected: (id) => connected.includes(id),
    log: silentLogger,
    delayMs: DELAY,
  });
  const events = (sessionId: string, ...list: AgentEvent[]) => list.forEach((event) => notifier.onAgentEvent(sessionId, event));
  const settle = async () => {
    await sleep(DELAY * 3);
    await notifier.close();
  };
  return { dir, remove, store, paired, sender, notifier, events, settle };
}

const approval = (id: string): AgentEvent => ({ type: 'approval', id, title: 'Run rm -rf build?', detail: 'rm -rf build', truncated: false, choices: [] });
const resolved = (id: string): AgentEvent => ({ type: 'approval_resolved', id, choiceId: null, by: 'terminal' });

test('an open approval is pushed with nothing but its kind and opaque ids', async () => {
  const t = setup({ phone: { token: 'ExponentPushToken[abc]' } });
  t.events('s1', { type: 'turn_started', turnId: 't1' }, { type: 'message', id: 'm1', role: 'assistant', text: 'secret plan', done: true }, approval('a1'));
  await t.settle();
  assert.deepEqual(t.sender.sent, [
    {
      to: 'ExponentPushToken[abc]',
      title: 'Approval needed',
      body: 'An agent is waiting for your answer.',
      data: { type: 'approval', hostId: 'host-1', sessionId: 's1' },
      priority: 'high',
      sound: 'default',
      channelId: 'agents',
    },
  ]);
  const payload = JSON.stringify(t.sender.sent);
  for (const secret of ['rm -rf', 'build', 'secret plan']) assert.ok(!payload.includes(secret), secret);
  t.remove();
});

test('what is handled at the keyboard before the delay is not pushed', async () => {
  const t = setup({ phone: { token: 'tok' } });
  // Answered in the terminal.
  t.events('s1', approval('a1'), approval('a2'), resolved('a1'));
  assert.ok(t.notifier.isPending('s1'), 'one approval still open');
  t.events('s1', resolved('a2'));
  assert.ok(!t.notifier.isPending('s1'));
  // The next prompt typed right after the turn ended.
  t.events('s2', { type: 'turn_finished', turnId: 't1', status: 'completed' }, { type: 'turn_started', turnId: 't2' });
  // Stopped by the user.
  t.events('s3', approval('a3'), { type: 'turn_finished', turnId: 't1', status: 'interrupted' });
  await t.settle();
  assert.deepEqual(t.sender.sent, []);
  t.remove();
});

test('finished and failed turns are pushed per session; a turn start does not cancel an open approval', async () => {
  const t = setup({ phone: { token: 'tok' } });
  t.events('s1', { type: 'turn_finished', turnId: 't1', status: 'completed' });
  t.events('s2', { type: 'turn_finished', turnId: 't1', status: 'failed' });
  t.events('s3', approval('a1'), { type: 'turn_started', turnId: 't2' });
  await t.settle();
  assert.deepEqual(
    t.sender.sent.map((m) => `${m.data.sessionId} ${m.data.type} ${m.title}`).sort(),
    ['s1 finished Turn finished', 's2 failed Turn failed', 's3 approval Approval needed'],
  );
  t.remove();
});

test('muted hosts and sessions, connected devices, devices without a token, and unpaired devices get nothing', async () => {
  const t = setup(
    {
      muted: { token: 'muted', muted: true },
      session: { token: 'session', mutedSessions: ['s1'] },
      connected: { token: 'connected' },
      off: { token: null },
      gone: { token: 'gone' },
      wanted: { token: 'wanted' },
    },
    ['connected'],
  );
  t.paired.delete('gone');
  t.events('s1', approval('a1'));
  await t.settle();
  assert.deepEqual(t.sender.sent.map((m) => m.to), ['wanted']);
  assert.equal(t.store.get('gone'), undefined, 'settings of an unpaired device are dropped');
  t.remove();
});

test('a token the push service no longer accepts is dropped, and stays dropped across restarts', async () => {
  const t = setup({ a: { token: 'stale' }, b: { token: 'fine' } });
  t.sender.results = (m) => (m.to === 'stale' ? { ok: false, unregistered: true, error: 'DeviceNotRegistered' } : { ok: true });
  t.events('s1', approval('a1'));
  await t.settle();
  assert.equal(t.store.get('a')?.token, null);
  assert.equal(t.store.get('b')?.token?.token, 'fine');
  const file = join(t.dir, 'push.json');
  assert.equal(statSync(file).mode & 0o777, 0o600);
  const reloaded = new PushStore(file, silentLogger);
  assert.equal(reloaded.get('a')?.token, null);
  assert.equal(reloaded.get('b')?.token?.token, 'fine');
  t.remove();
});

test('the Expo sender posts the messages and reads the tickets in order', async () => {
  const bodies: unknown[] = [];
  let status = 200;
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (chunk: Buffer) => (body += chunk.toString()));
    req.on('end', () => {
      bodies.push(JSON.parse(body));
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          data: [
            { status: 'ok', id: 'x' },
            { status: 'error', message: 'not registered', details: { error: 'DeviceNotRegistered' } },
            { status: 'error', message: 'too big', details: { error: 'MessageTooBig' } },
          ],
        }),
      );
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const sender = new ExpoPushSender(`http://127.0.0.1:${(server.address() as AddressInfo).port}/send`);
  const message = (to: string): PushMessage => ({
    to,
    title: 't',
    body: 'b',
    data: { type: 'finished', hostId: 'h', sessionId: 's' },
    priority: 'high',
    sound: 'default',
    channelId: 'agents',
  });
  const results = await sender.send([message('1'), message('2'), message('3')]);
  assert.deepEqual(results, [
    { ok: true },
    { ok: false, unregistered: true, error: 'DeviceNotRegistered' },
    { ok: false, unregistered: false, error: 'MessageTooBig' },
  ]);
  assert.deepEqual((bodies[0] as PushMessage[]).map((m) => m.to), ['1', '2', '3']);
  status = 500;
  const failed = await sender.send([message('1')]);
  assert.deepEqual(failed, [{ ok: false, unregistered: false, error: 'push service answered HTTP 500' }]);
  server.close();
});

test('a version 2 phone sets its push settings; a version 1 connection cannot', async () => {
  let store: PushStore | undefined;
  const host = await startTestHost({ push: (dir) => (store = new PushStore(join(dir, 'push.json'), silentLogger)) });
  const deviceKey = generateKeyPair();
  const client = await connect(host, { token: host.pairing.issue().token, deviceKey });
  const settings = { token: { service: 'expo' as const, token: 'ExponentPushToken[xyz]' }, muted: false, mutedSessions: ['abc'] };
  await client.setPush(settings);
  assert.deepEqual(store!.get(fingerprint(deviceKey.publicKey)), settings);
  await client.setPush({ token: null, muted: true, mutedSessions: [] });
  assert.deepEqual(store!.get(fingerprint(deviceKey.publicKey)), { token: null, muted: true, mutedSessions: [] });
  // A token with spaces or control characters never reaches the host.
  await assert.rejects(client.setPush({ token: { service: 'expo', token: 'a b' }, muted: false, mutedSessions: [] }));
  assert.equal(store!.get(fingerprint(deviceKey.publicKey))?.muted, true);
  client.close();

  const v1 = await connect(host, { deviceKey, versions: [1] });
  await assert.rejects(v1.setPush(settings), RequestError);
  v1.close();
  await host.close();
});
