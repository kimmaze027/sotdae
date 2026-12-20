// An M1 phone against this host: the frozen version 1 client from the M1
// release must pair, run a session, and never see a version 2 message.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { generateKeyPair } from '@sotdae/protocol';
import { SotdaeClient as M1Client, type ClientEvent } from '../../../packages/protocol/test/m1/client.ts';
import { FakeAdapter, connect, createSocket, startTestHost, type TestHost } from './helpers.ts';

let host: TestHost;
const agent = new FakeAdapter();
before(async () => {
  host = await startTestHost({ agent });
});
after(async () => {
  await host.close();
});

function connectM1(token?: Uint8Array, deviceKey = generateKeyPair()): Promise<M1Client> {
  return M1Client.connect({
    url: host.url,
    createSocket,
    hostPublicKey: host.hostKey.publicKey,
    deviceKey,
    deviceName: 'old phone',
    client: { name: 'sotdae-android', version: '0.0.0' },
    ...(token ? { pairingToken: token } : {}),
    timeoutMs: 3000,
  });
}

test('an M1 phone pairs, runs a session, and gets version 1 messages only', async () => {
  const deviceKey = generateKeyPair();
  const client = await connectM1(host.pairing.issue().token, deviceKey);
  assert.equal(client.welcome.version, 1);

  const events: ClientEvent[] = [];
  client.onEvent((event) => events.push(event));
  const session = await client.createSession({ preset: 'cat', cols: 80, rows: 24 });
  await client.attach(session.id, 1);
  let text = '';
  const echoed = new Promise<void>((resolve) => {
    client.onEvent((event) => {
      if (event.t === 'output') text += Buffer.from(event.data, 'base64').toString('utf8');
      if (text.includes('old client')) resolve();
    });
  });
  client.sendInput(session.id, new TextEncoder().encode('old client\r'));
  await echoed;
  await client.kill(session.id);
  assert.ok(events.every((e) => ['sessions', 'output', 'exit'].includes(e.t)), JSON.stringify(events.map((e) => e.t)));
  client.close();
});

test('an M1 phone runs an agent session as a terminal and never sees agent events', async () => {
  const client = await connectM1(host.pairing.issue().token);
  // The M1 client decodes the version 2 preset and session fields by ignoring them.
  assert.ok(client.welcome.presets.some((p) => p.id === 'agent'));
  const session = await client.createSession({ preset: 'agent', cols: 80, rows: 24 });
  const kinds: string[] = [];
  let text = '';
  const echoed = new Promise<void>((resolve) => {
    client.onEvent((event) => {
      if (event.t === 'sessions' || event.sessionId !== session.id) return;
      kinds.push(event.t);
      if (event.t === 'output') text += Buffer.from(event.data, 'base64').toString('utf8');
      if (text.includes('typed')) resolve();
    });
  });
  const attached = await client.attach(session.id, 1);
  const agentHost = agent.hosts.at(-1)!;
  agentHost.emit({ type: 'turn_started', turnId: 't1' });
  agentHost.emit({ type: 'message', id: 'm1', role: 'assistant', text: 'hidden from M1', done: true });
  client.sendInput(session.id, new TextEncoder().encode('typed\r'));
  await echoed;
  // The agent events took sequence numbers: the M1 client sees a gap, not a message.
  const exited = new Promise<number>((resolve) => client.onEvent((event) => event.t === 'exit' && event.sessionId === session.id && resolve(event.seq)));
  await client.kill(session.id);
  const exitSeq = await exited;
  assert.ok(kinds.every((t) => t === 'output' || t === 'exit'), JSON.stringify(kinds));
  assert.ok(exitSeq >= attached.replayFrom + 3);
  client.close();
});

test('version 2 requests on a version 1 connection are refused as bad requests', async () => {
  const deviceKey = generateKeyPair();
  const v1 = await connect(host, { token: host.pairing.issue().token, deviceKey, versions: [1] });
  assert.equal(v1.welcome.version, 1);
  await assert.rejects(v1.interrupt('s1'), { code: 'bad_request' });
  v1.close();

  const v2 = await connect(host, { deviceKey });
  assert.equal(v2.welcome.version, 2);
  // A plain terminal session has no agent to interrupt.
  const session = await v2.createSession({ preset: 'cat', cols: 80, rows: 24 });
  await assert.rejects(v2.interrupt(session.id), { code: 'unsupported' });
  await v2.kill(session.id);
  v2.close();
});

test('an attachment to agent events only gets no terminal output', async () => {
  const client = await connect(host, { token: host.pairing.issue().token });
  const session = await client.createSession({ preset: 'cat', cols: 80, rows: 24 });
  const kinds: string[] = [];
  client.onEvent((event) => {
    if (event.t !== 'sessions' && event.sessionId === session.id) kinds.push(event.t);
  });
  await client.attach(session.id, 1, ['agent']);
  client.sendInput(session.id, new TextEncoder().encode('hidden\r'));
  await new Promise((resolve) => setTimeout(resolve, 200));
  const exited = new Promise<void>((resolve) => client.onEvent((event) => event.t === 'exit' && resolve()));
  await client.kill(session.id);
  await exited;
  assert.deepEqual(kinds, ['exit']);
  client.close();
});
