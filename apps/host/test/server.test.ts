// Host-to-client integration over a real TCP socket: the same client code the
// phone runs, talking to the real server, sessions, and pseudo-terminals.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { connect as netConnect, type Socket } from 'node:net';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import {
  CloseCode,
  ConnectError,
  MAX_MESSAGE_BYTES,
  MAX_NOISE_MESSAGE,
  RequestError,
  decodePayload,
  decodeServerMessage,
  encodeClientMessage,
  encodeServerMessage,
  frameHandshake,
  generateKeyPair,
  IKInitiator,
  NOISE_PROLOGUE,
  encodePayload,
  initiatorPayloadSchema,
  responderPayloadSchema,
  toBase64Url,
  unframeHandshake,
  type CloseInfo,
  type KeyPair,
  type SessionInfo,
  type SotdaeClient,
  type TransportSession,
} from '@sotdae/protocol';
import { connect, startTestHost, tempDir, waitForOutput, type TestHost } from './helpers.ts';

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
  const closed = new Promise<CloseInfo>((resolve) => client.onClose(resolve));
  host.devices.revoke(device.id);
  assert.equal(host.server.disconnectDevice(device.id), 1);
  const info = await closed;
  assert.equal(info.code, CloseCode.revoked);
  assert.equal(info.hostError?.code, 'revoked');
  const error = await expectConnectError(connect(host, { deviceKey }));
  assert.equal(error.rejectReason, 'unknown_device');
});

/** Message 1 of a `connect` handshake from `deviceKey`, and the initiator that wrote it. */
function connectMessage1(deviceKey: KeyPair): { initiator: IKInitiator; frame: Uint8Array } {
  const initiator = new IKInitiator({ prologue: NOISE_PROLOGUE, staticKey: deviceKey, remoteStaticKey: host.hostKey.publicKey });
  const frame = frameHandshake(initiator.writeMessage1(encodePayload(initiatorPayloadSchema, { kind: 'connect', deviceName: 'phone' })));
  return { initiator, frame };
}

/**
 * Sends message 1, and after message 2 calls `next` with the decoded payload
 * and transport, and sends what it returns. Resolves with every later frame
 * and the close code.
 */
function handshakeThen(
  frame: Uint8Array,
  initiator: IKInitiator | null,
  next: (session: TransportSession | null) => Uint8Array,
): Promise<{ code: number; after: Uint8Array[]; session: TransportSession | null }> {
  return new Promise((resolve) => {
    const socket = new WebSocket(host.url);
    socket.binaryType = 'arraybuffer';
    let session: TransportSession | null = null;
    let gotMessage2 = false;
    const after: Uint8Array[] = [];
    socket.onopen = () => socket.send(frame);
    socket.onmessage = (event) => {
      const bytes = new Uint8Array(event.data as ArrayBuffer);
      if (gotMessage2) return void after.push(bytes);
      gotMessage2 = true;
      if (initiator) {
        const read = initiator.readMessage2(unframeHandshake(bytes));
        assert.equal(decodePayload(responderPayloadSchema, read.payload).ok, true);
        session = read.session;
      }
      socket.send(next(session));
    };
    socket.onclose = (event) => resolve({ code: event.code, after, session });
  });
}

test('a replayed connect message 1 gets message 2 but nothing else', async () => {
  const { client, deviceKey } = await pairNewDevice('replay target');
  client.close();
  const device = () => host.devices.findByKey(deviceKey.publicKey)!;
  const lastSeen = device().lastSeenAt;
  assert.notEqual(lastSeen, null);

  // The attacker has the frame but not the ephemeral secret behind it, so it
  // cannot read message 2 or produce a valid transport frame.
  const { frame } = connectMessage1(deviceKey);
  const replayed = await handshakeThen(frame, null, () => encodeClientMessage({ t: 'hello', versions: [1], client: { name: 'x', version: '0' } }));
  assert.equal(replayed.code, CloseCode.protocolError);
  assert.equal(replayed.after.length, 0);
  const guessed = await handshakeThen(frame, null, () => new Uint8Array(64));
  assert.equal(guessed.code, CloseCode.protocolError);
  assert.equal(device().lastSeenAt, lastSeen, 'last-seen time unchanged');
});

test('a device revoked between message 1 and hello is told so inside the channel', async () => {
  const { client, deviceKey } = await pairNewDevice('revoked mid-handshake');
  client.close();
  const id = host.devices.findByKey(deviceKey.publicKey)!.id;
  const { initiator, frame } = connectMessage1(deviceKey);
  const result = await handshakeThen(frame, initiator, (session) => {
    host.devices.revoke(id);
    return session!.encrypt(encodeClientMessage({ t: 'hello', versions: [1], client: { name: 'test', version: '0' } }));
  });
  assert.equal(result.code, CloseCode.revoked);
  assert.equal(result.after.length, 1);
  const error = decodeServerMessage(result.session!.decrypt(result.after[0]!));
  assert.ok(error.t === 'error' && error.code === 'revoked' && !('id' in error && error.id !== undefined));
});

test('an oversized frame closes the connection', async () => {
  assert.equal((await sendRaw(new Uint8Array(MAX_NOISE_MESSAGE + 2))).code, 1009);
});

/** Opens a WebSocket by hand that never answers the host's close frame. */
function deafSocket(url: string): Promise<Socket> {
  const { hostname, port } = new URL(url);
  return new Promise((resolve, reject) => {
    const socket = netConnect(Number(port), hostname, () => {
      socket.write(
        `GET / HTTP/1.1\r\nHost: ${hostname}:${port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n` +
          `Sec-WebSocket-Key: ${randomBytes(16).toString('base64')}\r\nSec-WebSocket-Version: 13\r\n\r\n`,
      );
    });
    socket.once('data', (data) => {
      if (!data.toString('latin1').startsWith('HTTP/1.1 101')) return reject(new Error('upgrade refused'));
      // A masked binary frame (mask key 0) with 3 bytes that are not a handshake.
      socket.write(Buffer.from([0x82, 0x83, 0, 0, 0, 0, 1, 2, 3]));
      resolve(socket);
    });
    socket.once('error', reject);
  });
}

function silentSocket(url: string): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url);
    socket.onopen = () => resolve(socket);
    socket.onerror = () => reject(new Error('could not open'));
  });
}

function closeCode(socket: WebSocket): Promise<number> {
  return new Promise((resolve) => (socket.onclose = (event) => resolve(event.code)));
}

test('unauthenticated connections are limited per address, closing ones included', async () => {
  const limited = await startTestHost({ server: { maxPendingPerAddress: 2, closeTimeoutMs: 300 } });
  try {
    // Two refused peers that never finish the closing handshake still hold
    // this address's quota until the host drops them.
    const deaf = [await deafSocket(limited.url), await deafSocket(limited.url)];
    const busy = await silentSocket(limited.url);
    assert.equal(await closeCode(busy), CloseCode.busy);
    await Promise.all(deaf.map((socket) => new Promise((resolve) => socket.once('close', resolve))));

    // Once they are gone, the paired phone gets in again.
    const deviceKey = generateKeyPair();
    const client = await connect(limited, { deviceKey, token: limited.pairing.issue().token });
    // Authenticated connections do not count against the limit.
    const idle = [await silentSocket(limited.url), await silentSocket(limited.url)];
    const third = await silentSocket(limited.url);
    assert.equal(await closeCode(third), CloseCode.busy);
    idle.forEach((socket) => socket.close());
    assert.ok((await client.ping()) >= 0);
    client.close();
  } finally {
    await limited.close();
  }
});

test('session descriptions stay small however long the argv and directory are', async () => {
  const big = await startTestHost();
  const { dir, remove } = tempDir();
  try {
    let deep = dir;
    for (let i = 0; i < 4; i++) deep = join(deep, `${i}${'d'.repeat(180)}`);
    mkdirSync(deep, { recursive: true });
    const client = await connect(big, { token: big.pairing.issue().token });
    const args = Array.from({ length: 100 }, (_, i) => `"\x1b${i}${'あ'.repeat(120)}`);
    const exited = new Set<string>();
    let latest: SessionInfo[] = [];
    client.onEvent((event) => {
      if (event.t !== 'sessions') return;
      latest = event.sessions;
      for (const s of event.sessions) if (s.state === 'exited') exited.add(s.id);
    });
    for (let i = 0; i < 32; i++) {
      const info = await client.createSession({ command: ['/bin/sh', '-c', 'sleep 0.3', ...args], cwd: deep, cols: 80, rows: 24 });
      assert.equal(info.command.at(-1), '\u2026');
      assert.ok(info.cwd.startsWith('\u2026') && deep.endsWith(info.cwd.slice(1)));
      assert.ok(!/[\x00-\x1f]/.test(info.command.join('') + info.title));
    }
    const listed = await client.listSessions();
    assert.equal(listed.length, 32);
    assert.ok(encodeServerMessage({ t: 'sessions', sessions: listed }).length <= MAX_MESSAGE_BYTES);
    // Every exit broadcasts the full list from a pty callback; the host survives it.
    const deadline = Date.now() + 10_000;
    while (exited.size < 32 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(exited.size, 32);
    assert.equal(latest.length, 32);
    assert.equal((await client.listSessions()).length, 32);
    client.close();
  } finally {
    await big.close();
    remove();
  }
});
