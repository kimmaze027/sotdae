// The daemon as `sotdae-host start` runs it, driven through the control
// socket like `sotdae-host pair` and `devices revoke`.
import assert from 'node:assert/strict';
import { statSync } from 'node:fs';
import { test } from 'node:test';
import { decodePairingUri, generateKeyPair, SotdaeClient, type CloseInfo } from '@sotdae/protocol';
import { controlRequest, type ControlMessage, type PairingInfo } from '../src/control.ts';
import { startDaemon } from '../src/daemon.ts';
import { DeviceStore } from '../src/devices.ts';
import { silentLogger } from '../src/log.ts';
import { paths } from '../src/state.ts';
import { createSocket, tempDir } from './helpers.ts';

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
