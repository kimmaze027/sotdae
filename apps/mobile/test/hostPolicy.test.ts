/// <reference types="node" />
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ConnectError, fingerprint, generateKeyPair, toBase64, type PairingOffer } from '@sotdae/protocol';
import { conflictingHost, hostIdFor, isFatal, moreSpecific, verifiedHostId } from '../src/hostPolicy.ts';

function offer(hostName: string, hostPublicKey = generateKeyPair().publicKey): PairingOffer {
  return { hostName, hostPublicKey, addresses: ['10.0.2.2'], port: 7310, token: new Uint8Array(32), expiresAt: 0 };
}

test('the stored host id comes from the pinned key, not from the peer', () => {
  const real = generateKeyPair().publicKey;
  const impostor = generateKeyPair().publicKey;
  assert.equal(hostIdFor(real), fingerprint(real));
  assert.equal(verifiedHostId(real, fingerprint(real)), fingerprint(real));
  // A host holding another key claims the id of the real host.
  assert.throws(() => verifiedHostId(impostor, fingerprint(real)), (error: unknown) => {
    return error instanceof ConnectError && error.failure === 'protocol';
  });
  assert.throws(() => verifiedHostId(real, 'not-an-id'), ConnectError);
});

test('only failures the host proved inside the channel stop retrying', () => {
  for (const failure of ['rejected', 'unsupported_version'] as const) {
    assert.equal(isFatal(new ConnectError(failure, 'x', { authenticated: true })), true, failure);
    assert.equal(isFatal(new ConnectError(failure, 'x')), false, `${failure} from a close code`);
  }
  for (const failure of ['network', 'timeout', 'protocol', 'handshake_failed', 'host_auth_failed'] as const) {
    assert.equal(isFatal(new ConnectError(failure, 'x')), false, failure);
    assert.equal(isFatal(new ConnectError(failure, 'x', { authenticated: true })), false, failure);
  }
});

test('an authenticated failure from one address outranks forged ones from others', () => {
  const forged = new ConnectError('rejected', 'forged close code');
  const real = new ConnectError('unsupported_version', 'from the host', { authenticated: true });
  const network = new ConnectError('network', 'unreachable');
  assert.equal(moreSpecific(null, network), network);
  assert.equal(moreSpecific(network, forged), forged);
  assert.equal(moreSpecific(forged, real), real);
  assert.equal(moreSpecific(real, forged), real);
  assert.equal(moreSpecific(real, network), real);
});

test('pairing that would shadow a paired host needs confirmation', () => {
  const key = generateKeyPair().publicKey;
  const studio = { id: fingerprint(key), name: 'studio', hostPublicKey: toBase64(key) };
  const known = [studio];
  assert.equal(conflictingHost(known, offer('studio', key)), undefined, 're-pairing the same host');
  assert.equal(conflictingHost(known, offer('laptop')), undefined, 'a new host');
  assert.equal(conflictingHost(known, offer('studio')), studio, 'same name, other key');
  const sameId = { ...studio, hostPublicKey: toBase64(generateKeyPair().publicKey) };
  assert.equal(conflictingHost([sameId], offer('other', key)), sameId, 'same id, other key');
});
