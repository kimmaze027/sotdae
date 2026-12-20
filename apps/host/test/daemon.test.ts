// The daemon as `sotdae-host start` runs it, driven through the control
// socket like `sotdae-host pair` and `devices revoke`.
import assert from 'node:assert/strict';
import { statSync } from 'node:fs';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { decodePairingUri, generateKeyPair, SotdaeClient, type CloseInfo } from '@sotdae/protocol';
import { controlRequest, type ControlMessage, type PairingInfo } from '../src/control.ts';
import { startDaemon } from '../src/daemon.ts';
import { DeviceStore } from '../src/devices.ts';
import { silentLogger } from '../src/log.ts';
import type { PushMessage } from '../src/push.ts';
import { paths } from '../src/state.ts';
import { FakeAdapter, createSocket, tempDir } from './helpers.ts';

test('pair through the control socket, connect, and revoke', async () => {
  const { dir, remove } = tempDir();
  const stateDir = `${dir}/state`;
  const daemon = await startDaemon({
    stateDir,
    port: 0,
    listen: '127.0.0.1',
    log: silentLogger,
    hostName: 'ci-host',
    addresses: () => ['127.0.0.1'],
    presetsPath: '/usr/bin:/bin',
  });
  try {
    const files = paths(stateDir);
    assert.equal(statSync(stateDir).mode & 0o777, 0o700);
    assert.equal(statSync(files.hostKey).mode & 0o777, 0o600);
    assert.equal(statSync(files.controlSocket).mode & 0o777, 0o600);

    // A second daemon on the same state directory refuses to start.
    await assert.rejects(
      startDaemon({ stateDir, port: 0, listen: '127.0.0.1', log: silentLogger, presetsPath: '/bin' }),
      /already running/,
    );

    const messages: ControlMessage[] = [];
    let resolveInfo!: (info: PairingInfo) => void;
    const infoPromise = new Promise<PairingInfo>((resolve) => (resolveInfo = resolve));
    const pairing = controlRequest(files.controlSocket, { op: 'pair' }, (message) => {
      messages.push(message);
      if ('pairing' in message) resolveInfo(message.pairing);
      return 'event' in message;
    });
    const info = await infoPromise;
    const offer = decodePairingUri(info.uri);
    assert.deepEqual(offer.addresses, ['127.0.0.1']);
    assert.equal(offer.port, daemon.port);
    assert.equal(offer.hostName, 'ci-host');

    const deviceKey = generateKeyPair();
    const client = await SotdaeClient.connect({
      url: `ws://${offer.addresses[0]}:${offer.port}/`,
      createSocket,
      hostPublicKey: offer.hostPublicKey,
      deviceKey,
      deviceName: 'iPhone',
      client: { name: 'test', version: '0' },
      pairingToken: offer.token,
    });
    await pairing.done;
    const paired = messages.at(-1)!;
    assert.ok('event' in paired && paired.event === 'paired' && paired.device.name === 'iPhone');
    assert.equal(statSync(files.devices).mode & 0o777, 0o600);
    assert.ok(client.welcome.presets.some((p) => p.id === 'shell'));

    let status: unknown;
    await controlRequest(files.controlSocket, { op: 'status' }, (message) => {
      if ('status' in message) status = message.status;
      return true;
    }).done;
    assert.ok(status && typeof status === 'object' && 'connections' in status && status.connections === 1);

    // `devices revoke` goes through the daemon, which edits the file and
    // closes the connection in one step.
    const closed = new Promise<CloseInfo>((resolve) => client.onClose(resolve));
    let answer: ControlMessage | undefined;
    await controlRequest(files.controlSocket, { op: 'revoke', device: paired.device.id.slice(0, 6) }, (message) => {
      answer = message;
      return true;
    }).done;
    assert.deepEqual(answer, { ok: true, revoked: { id: paired.device.id, name: 'iPhone' }, disconnected: 1 });
    const closeInfo = await closed;
    assert.equal(closeInfo.code, 4009);
    assert.equal(closeInfo.hostError?.code, 'revoked', 'the revocation arrived inside the channel');
    assert.equal(new DeviceStore(files.devices).list().length, 0);

    await controlRequest(files.controlSocket, { op: 'revoke', device: paired.device.id }, (message) => {
      answer = message;
      return true;
    }).done;
    assert.deepEqual(answer, { ok: false, error: `No paired device matches "${paired.device.id}".` });
  } finally {
    await daemon.close();
    remove();
  }
});

test('cancelling `pair` withdraws its code', async () => {
  const { dir, remove } = tempDir();
  const daemon = await startDaemon({ stateDir: dir, port: 0, listen: '127.0.0.1', log: silentLogger, addresses: () => ['127.0.0.1'], presetsPath: '/bin' });
  try {
    let resolveInfo!: (info: PairingInfo) => void;
    const infoPromise = new Promise<PairingInfo>((resolve) => (resolveInfo = resolve));
    const pairing = controlRequest(paths(dir).controlSocket, { op: 'pair' }, (message) => {
      if ('pairing' in message) resolveInfo(message.pairing);
      return false;
    });
    const offer = decodePairingUri((await infoPromise).uri);
    pairing.cancel();
    await new Promise((resolve) => setTimeout(resolve, 100));
    await assert.rejects(
      SotdaeClient.connect({
        url: `ws://127.0.0.1:${offer.port}/`,
        createSocket,
        hostPublicKey: offer.hostPublicKey,
        deviceKey: generateKeyPair(),
        deviceName: 'late',
        client: { name: 'test', version: '0' },
        pairingToken: offer.token,
      }),
      { rejectReason: 'pairing_invalid' },
    );
  } finally {
    await daemon.close();
    remove();
  }
});

test('an agent waiting for approval is pushed to a paired phone that is not connected, and revoking ends it', async () => {
  const { dir, remove } = tempDir();
  const agent = new FakeAdapter();
  const sent: PushMessage[] = [];
  const daemon = await startDaemon({
    stateDir: dir,
    port: 0,
    listen: '127.0.0.1',
    log: silentLogger,
    addresses: () => ['127.0.0.1'],
    presetsPath: '/usr/bin:/bin',
    agents: [agent],
    pushDelayMs: 20,
    pushSender: {
      send: async (messages) => {
        sent.push(...messages);
        return messages.map(() => ({ ok: true }));
      },
    },
  });
  try {
    const files = paths(dir);
    let resolveInfo!: (info: PairingInfo) => void;
    const infoPromise = new Promise<PairingInfo>((resolve) => (resolveInfo = resolve));
    const pairing = controlRequest(files.controlSocket, { op: 'pair' }, (message) => {
      if ('pairing' in message) resolveInfo(message.pairing);
      return 'event' in message;
    });
    const offer = decodePairingUri((await infoPromise).uri);
    const client = await SotdaeClient.connect({
      url: `ws://127.0.0.1:${offer.port}/`,
      createSocket,
      hostPublicKey: offer.hostPublicKey,
      deviceKey: generateKeyPair(),
      deviceName: 'phone',
      client: { name: 'test', version: '0' },
      pairingToken: offer.token,
    });
    await pairing.done;
    await client.setPush({ token: { service: 'expo', token: 'ExponentPushToken[t]' }, muted: false, mutedSessions: [] });
    const session = await client.createSession({ preset: 'claude', cols: 80, rows: 24 });
    const host = agent.hosts.at(-1)!;

    // Connected: the phone sees the event live, so nothing is pushed.
    host.emit({ type: 'approval', id: 'a1', title: 'Run it?', detail: 'make', truncated: false, choices: [] });
    await sleep(100);
    assert.equal(sent.length, 0);

    // In the background the app closes its connection.
    const closed = new Promise((resolve) => client.onClose(resolve));
    client.close();
    await closed;
    host.emit({ type: 'turn_finished', turnId: 't1', status: 'completed' });
    await sleep(100);
    assert.deepEqual(
      sent.map((m) => m.data),
      [{ type: 'finished', hostId: daemon.hostId, sessionId: session.id }],
    );

    const devices = new DeviceStore(files.devices).list();
    await controlRequest(files.controlSocket, { op: 'revoke', device: devices[0]!.id }, () => true).done;
    host.emit({ type: 'turn_finished', turnId: 't2', status: 'failed' });
    await sleep(100);
    assert.equal(sent.length, 1, 'a revoked device gets nothing');
  } finally {
    await daemon.close();
    remove();
  }
});
