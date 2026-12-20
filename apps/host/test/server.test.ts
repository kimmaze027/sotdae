// Host-to-client integration over a real TCP socket: the same client code the
// phone runs, talking to the real server, sessions, and pseudo-terminals.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import {
  CloseCode,
  ConnectError,
  RequestError,
  frameHandshake,
  generateKeyPair,
  IKInitiator,
  NOISE_PROLOGUE,
  encodePayload,
  initiatorPayloadSchema,
  toBase64Url,
  type SotdaeClient,
} from '@sotdae/protocol';
import { connect, startTestHost, waitForOutput, type TestHost } from './helpers.ts';

let host: TestHost;
before(async () => {
  host = await startTestHost();
});
after(async () => {
  await host.close();
});

async function pairNewDevice(name = 'phone'): Promise<{ client: SotdaeClient; deviceKey: ReturnType<typeof generateKeyPair> }> {
  const deviceKey = generateKeyPair();
  const { token } = host.pairing.issue();
  const client = await connect(host, { deviceKey, token, deviceName: name });
  return { client, deviceKey };
}

async function expectConnectError(promise: Promise<SotdaeClient>): Promise<ConnectError> {
  try {
    const client = await promise;
    client.close();
  } catch (error) {
    assert.ok(error instanceof ConnectError, `expected ConnectError, got ${String(error)}`);
    return error;
  }
  assert.fail('connection unexpectedly succeeded');
}

/** Opens a raw socket, sends one frame, and resolves with the close code. */
function sendRaw(frame: Uint8Array | string): Promise<{ code: number; frames: number }> {
  return new Promise((resolve) => {
    const socket = new WebSocket(host.url);
    socket.binaryType = 'arraybuffer';
    let frames = 0;
    socket.onopen = () => socket.send(frame);
    socket.onmessage = () => frames++;
    socket.onclose = (event) => resolve({ code: event.code, frames });
  });
}

test('pairing, then reconnecting with the stored device key', async () => {
  const { client, deviceKey } = await pairNewDevice('Pixel');
  assert.equal(client.welcome.version, 1);
  assert.equal(client.host.name, 'test-host');
  assert.deepEqual(client.welcome.presets.map((p) => p.id), ['cat', 'sh']);
  assert.equal(host.devices.list().some((d) => d.name === 'Pixel'), true);
  client.close();

  const again = await connect(host, { deviceKey });
  assert.ok(await again.ping() >= 0);
  again.close();
});

test('create a session, type into it, and see the output round-trip', async () => {
  const { client } = await pairNewDevice();
  const updates: number[] = [];
  client.onEvent((event) => {
    if (event.t === 'sessions') updates.push(event.sessions.length);
  });
  const session = await client.createSession({ preset: 'cat', cols: 80, rows: 24 });
  assert.equal(session.title, 'cat');
  const attached = await client.attach(session.id);
  assert.equal(attached.replayFrom, 1);
  assert.equal(attached.truncated, false);

  const output = waitForOutput(client, session.id, (text) => text.includes('hello sotdae'));
  client.sendInput(session.id, new TextEncoder().encode('hello sotdae\r'));
  const { events } = await output;
  const seqs = events.map((e) => ('seq' in e ? e.seq : 0));
  assert.deepEqual(seqs, seqs.map((_, i) => seqs[0]! + i), 'sequence numbers are contiguous');

  client.resize(session.id, 120, 40);
  const listed = await client.listSessions();
  const info = listed.find((s) => s.id === session.id)!;
  assert.deepEqual([info.cols, info.rows], [120, 40]);
  assert.ok(info.lastSeq >= seqs.at(-1)!);
  assert.ok(updates.length >= 1, 'sessions update pushed after create');

  // A second client attaching from seq 1 replays what the first one saw.
  const { client: other } = await pairNewDevice();
  const replay = waitForOutput(other, session.id, (text) => text.includes('hello sotdae'));
  await other.attach(session.id, 1);
  assert.match((await replay).text, /hello sotdae/);

  const exit = waitForOutput(client, session.id, () => false);
  await client.kill(session.id);
  const exitEvent = (await exit).events.at(-1)!;
  assert.equal(exitEvent.t, 'exit');
  client.close();
  other.close();
});

test('request errors come back typed', async () => {
  const { client } = await pairNewDevice();
  await assert.rejects(client.attach('missing'), (e: unknown) => e instanceof RequestError && e.code === 'not_found');
  await assert.rejects(client.createSession({ preset: 'nope', cols: 80, rows: 24 }), { code: 'not_found' });
  await assert.rejects(client.createSession({ command: ['no-such-binary-xyz'], cols: 80, rows: 24 }), { code: 'spawn_failed' });
  await assert.rejects(client.createSession({ cols: 80, rows: 24 }), { code: 'bad_request' });
  client.close();
});

test('a phone holding the wrong host key is rejected', async () => {
  const deviceKey = generateKeyPair();
  const { token } = host.pairing.issue();
  const error = await expectConnectError(connect(host, { deviceKey, token, hostPublicKey: generateKeyPair().publicKey }));
  assert.equal(error.failure, 'handshake_failed');
  // The token was not consumed by the failed attempt.
  const ok = await connect(host, { deviceKey, token });
  ok.close();
});

test('an unpaired device is rejected', async () => {
  const error = await expectConnectError(connect(host));
  assert.equal(error.failure, 'rejected');
  assert.equal(error.rejectReason, 'unknown_device');
});

test('an expired pairing code is rejected', async () => {
  let now = Date.now();
  const clockHost = await startTestHost({ now: () => now });
  try {
    const { token } = clockHost.pairing.issue(60_000);
    now += 61_000;
    const error = await expectConnectError(connect(clockHost, { token }));
    assert.equal(error.rejectReason, 'pairing_expired');
    assert.equal(clockHost.devices.list().length, 0);
  } finally {
    await clockHost.close();
  }
});

test('a pairing code works only once', async () => {
  const { token } = host.pairing.issue();
  const first = await connect(host, { token });
  first.close();
  const error = await expectConnectError(connect(host, { token }));
  assert.equal(error.rejectReason, 'pairing_invalid');
});

test('a replayed handshake message cannot pair a second time', async () => {
  const deviceKey = generateKeyPair();
  const { token } = host.pairing.issue();
  const initiator = new IKInitiator({ prologue: NOISE_PROLOGUE, staticKey: deviceKey, remoteStaticKey: host.hostKey.publicKey });
  const message1 = frameHandshake(
    initiator.writeMessage1(encodePayload(initiatorPayloadSchema, { kind: 'pair', deviceName: 'victim', token: toBase64Url(token) })),
  );
  const before = host.devices.list().length;
  const first = await sendRaw(message1);
  assert.equal(first.frames, 1, 'host answered message 2');
  assert.equal(host.devices.list().length, before + 1);
  const replay = await sendRaw(message1);
  assert.equal(replay.code, CloseCode.notAuthorized);
});

test('garbage and text frames are refused', async () => {
  assert.equal((await sendRaw(Uint8Array.of(1, 2, 3))).code, CloseCode.handshakeFailed);
  assert.equal((await sendRaw(Uint8Array.of(9, ...new Uint8Array(100)))).code, CloseCode.handshakeFailed);
  assert.equal((await sendRaw('{"t":"hello"}')).code, CloseCode.protocolError);
});

test('a silent connection is closed by the handshake timeout', async () => {
  const code = await new Promise<number>((resolve) => {
    const socket = new WebSocket(host.url);
    socket.onclose = (event) => resolve(event.code);
  });
  assert.equal(code, CloseCode.handshakeTimeout);
});

test('revoking a device closes its connection and blocks reconnects', async () => {
  const { client, deviceKey } = await pairNewDevice('lost phone');
  const device = host.devices.findByKey(deviceKey.publicKey)!;
  const closed = new Promise<number>((resolve) => client.onClose((info) => resolve(info.code)));
  host.devices.revoke(device.id);
  assert.equal(host.server.disconnectDevice(device.id), 1);
  assert.equal(await closed, CloseCode.revoked);
  const error = await expectConnectError(connect(host, { deviceKey }));
  assert.equal(error.rejectReason, 'unknown_device');
});
