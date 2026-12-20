// The client's connect state machine against a scripted peer: which failures
// it may treat as final, and which ones anyone on the network could forge.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ConnectError, SotdaeClient, type SocketLike } from '../src/client.ts';
import {
  CloseCode,
  NOISE_PROLOGUE,
  decodePayload,
  encodePayload,
  frameHandshake,
  initiatorPayloadSchema,
  responderPayloadSchema,
  unframeHandshake,
  type ResponderPayload,
} from '../src/handshake.ts';
import { decodeClientMessage, encodeServerMessage, type ServerMessage } from '../src/messages.ts';
import { IKResponder, generateKeyPair, type TransportSession } from '../src/noise.ts';

class FakeSocket implements SocketLike {
  binaryType = 'blob';
  onopen: ((event: unknown) => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onclose: ((event: { code: number; reason: string }) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  readonly sent: Uint8Array[] = [];
  closedWith: number | null = null;

  send(data: Uint8Array): void {
    this.sent.push(data);
  }

  close(code?: number): void {
    this.closedWith = code ?? 1000;
  }

  receive(data: Uint8Array): void {
    this.onmessage?.({ data: data.slice().buffer });
  }

  peerClose(code: number): void {
    this.onclose?.({ code, reason: '' });
  }
}

const hostKey = generateKeyPair();

function start(deviceName = 'phone'): { socket: FakeSocket; result: Promise<SotdaeClient> } {
  const socket = new FakeSocket();
  const result = SotdaeClient.connect({
    url: 'ws://192.0.2.1:7310',
    createSocket: () => socket,
    hostPublicKey: hostKey.publicKey,
    deviceKey: generateKeyPair(),
    deviceName,
    client: { name: 'test', version: '0' },
    timeoutMs: 2000,
  });
  return { socket, result };
}

/** Plays the real host up to message 2; returns the host's transport session. */
function answer(socket: FakeSocket, payload: ResponderPayload): TransportSession {
  socket.onopen?.({});
  const responder = new IKResponder({ prologue: NOISE_PROLOGUE, staticKey: hostKey });
  const read = responder.readMessage1(unframeHandshake(socket.sent[0]!));
  assert.equal(decodePayload(initiatorPayloadSchema, read.payload).kind, 'connect');
  const { message, session } = responder.writeMessage2(encodePayload(responderPayloadSchema, payload));
  socket.receive(frameHandshake(message));
  return session;
}

function send(socket: FakeSocket, session: TransportSession, message: ServerMessage): void {
  socket.receive(session.encrypt(encodeServerMessage(message)));
}

async function connectError(result: Promise<SotdaeClient>): Promise<ConnectError> {
  const error = await result.then(
    () => assert.fail('connected'),
    (e: unknown) => e,
  );
  assert.ok(error instanceof ConnectError, String(error));
  return error;
}

test('close codes before message 2 are never authenticated or final', async () => {
  for (const code of [CloseCode.handshakeFailed, CloseCode.notAuthorized, CloseCode.revoked, CloseCode.unsupportedVersion, 1006]) {
    const { socket, result } = start();
    socket.onopen?.({});
    socket.peerClose(code);
    const error = await connectError(result);
    assert.equal(error.authenticated, false, `code ${code}`);
    assert.notEqual(error.failure, 'rejected', `code ${code}`);
    assert.notEqual(error.failure, 'unsupported_version', `code ${code}`);
  }
});

test('a close code after message 2 is not authenticated either', async () => {
  const { socket, result } = start();
  answer(socket, { ok: true, host: { name: 'demo-host', id: 'x' } });
  socket.peerClose(CloseCode.revoked);
  assert.equal((await connectError(result)).authenticated, false);
});

test('an answer that is not from the pinned host key is not authenticated', async () => {
  const { socket, result } = start();
  socket.onopen?.({});
  socket.receive(frameHandshake(new Uint8Array(48 + 16)));
  const error = await connectError(result);
  assert.equal(error.failure, 'host_auth_failed');
  assert.equal(error.authenticated, false);
});

test('a refusal inside message 2 is authenticated', async () => {
  const { socket, result } = start();
  answer(socket, { ok: false, reason: 'unknown_device' });
  const error = await connectError(result);
  assert.equal(error.failure, 'rejected');
  assert.equal(error.rejectReason, 'unknown_device');
  assert.equal(error.authenticated, true);
});

test('an encrypted revoked error before welcome is an authenticated rejection', async () => {
  const { socket, result } = start();
  const session = answer(socket, { ok: true, host: { name: 'demo-host', id: 'x' } });
  assert.equal(decodeClientMessage(session.decrypt(socket.sent[1]!)).t, 'hello');
  send(socket, session, { t: 'error', code: 'revoked', message: 'This device was revoked.' });
  socket.peerClose(CloseCode.revoked);
  const error = await connectError(result);
  assert.equal(error.failure, 'rejected');
  assert.equal(error.authenticated, true);
});

test('a welcome with a version the client did not offer fails', async () => {
  const { socket, result } = start();
  const session = answer(socket, { ok: true, host: { name: 'demo-host', id: 'x' } });
  send(socket, session, { t: 'welcome', version: 99, host: { name: 'demo-host', version: '0' }, presets: [] });
  const error = await connectError(result);
  assert.equal(error.failure, 'unsupported_version');
  assert.equal(socket.closedWith, CloseCode.protocolError);
});

test('a live connection reports the host error that preceded the close', async () => {
  const { socket, result } = start();
  const session = answer(socket, { ok: true, host: { name: 'demo-host', id: 'x' } });
  send(socket, session, { t: 'welcome', version: 1, host: { name: 'demo-host', version: '0' }, presets: [] });
  const client = await result;
  const closed = new Promise((resolve) => client.onClose(resolve));
  send(socket, session, { t: 'error', code: 'revoked', message: 'This device was revoked.' });
  socket.peerClose(CloseCode.revoked);
  assert.deepEqual(await closed, {
    code: CloseCode.revoked,
    reason: '',
    hostError: { code: 'revoked', message: 'This device was revoked.' },
  });
});

test('a device name with control characters is refused before connecting', async () => {
  let opened = false;
  const error = await connectError(
    SotdaeClient.connect({
      url: 'ws://192.0.2.1:7310',
      createSocket: () => {
        opened = true;
        return new FakeSocket();
      },
      hostPublicKey: hostKey.publicKey,
      deviceKey: generateKeyPair(),
      deviceName: 'phone\x1b[2K',
      client: { name: 'test', version: '0' },
    }),
  );
  assert.equal(error.failure, 'protocol');
  assert.equal(opened, false);
});

/** Completes the handshake with a welcome for `version`; returns the client and the host side. */
async function connected(version: number, versions?: number[]) {
  const socket = new FakeSocket();
  const result = SotdaeClient.connect({
    url: 'ws://192.0.2.1:7310',
    createSocket: () => socket,
    hostPublicKey: hostKey.publicKey,
    deviceKey: generateKeyPair(),
    deviceName: 'phone',
    client: { name: 'test', version: '0' },
    timeoutMs: 2000,
    ...(versions ? { versions } : {}),
  });
  const session = answer(socket, { ok: true, host: { name: 'demo-host', id: 'x' } });
  const hello = decodeClientMessage(session.decrypt(socket.sent[1]!));
  send(socket, session, { t: 'welcome', version, host: { name: 'demo-host', version: '0' }, presets: [] });
  return { client: await result, socket, session, hello };
}

test('the client offers every supported version unless told otherwise', async () => {
  const v2 = await connected(2);
  assert.deepEqual(v2.hello.t === 'hello' && v2.hello.versions, [1, 2]);
  assert.equal(v2.client.supportsAgents, true);
  const v1 = await connected(1, [1]);
  assert.deepEqual(v1.hello.t === 'hello' && v1.hello.versions, [1]);
  assert.equal(v1.client.supportsAgents, false);
});

test('agent events reach listeners and approve resolves on ack', async () => {
  const { client, socket, session } = await connected(2);
  const events: unknown[] = [];
  client.onEvent((event) => events.push(event));
  const agent: ServerMessage = { t: 'agent', sessionId: 's1', seq: 3, event: { type: 'turn_started', turnId: 't1' } };
  send(socket, session, agent);
  assert.deepEqual(events, [agent]);

  const approved = client.approve('s1', 'a1', 'allow');
  const request = decodeClientMessage(session.decrypt(socket.sent.at(-1)!));
  assert.deepEqual(request, { t: 'approve', id: 1, sessionId: 's1', approvalId: 'a1', choiceId: 'allow' });
  send(socket, session, { t: 'ack', id: 1 });
  await approved;

  const prompted = client.prompt('s1', 'next');
  send(socket, session, { t: 'error', id: 2, code: 'unsupported', message: 'No agent.' });
  await assert.rejects(prompted, { code: 'unsupported' });
});
