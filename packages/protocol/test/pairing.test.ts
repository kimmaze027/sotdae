import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  CloseCode,
  decodePayload,
  encodePayload,
  frameHandshake,
  initiatorPayloadSchema,
  responderPayloadSchema,
  unframeHandshake,
} from '../src/handshake.ts';
import { ProtocolError } from '../src/messages.ts';
import { PairingUriError, decodePairingUri, encodePairingUri, type PairingOffer } from '../src/pairing.ts';
import { toBase64Url, utf8Encode } from '../src/bytes.ts';

const offer: PairingOffer = {
  hostName: 'Studio Mac & co',
  addresses: ['192.168.1.20', 'fe80::1%en0'],
  port: 7310,
  hostPublicKey: new Uint8Array(32).fill(7),
  token: new Uint8Array(32).fill(9),
  expiresAt: 1_800_000_000_000,
};

test('pairing URI round-trips', () => {
  const uri = encodePairingUri(offer);
  assert.ok(uri.startsWith('sotdae://pair?v=1&'));
  assert.deepEqual(decodePairingUri(uri), offer);
});

test('pairing URI rejects tampered or foreign codes', () => {
  const uri = encodePairingUri(offer);
  const cases = [
    'https://example.com',
    uri.replace('v=1', 'v=2'),
    uri.replace(/k=[^&]+/, 'k=AAAA'),
    uri.replace(/t=[^&]+/, 't='),
    uri.replace('p=7310', 'p=70000'),
    uri.replace(/a=[^&]+/, 'a=bad%20host'),
    uri.replace(/x=\d+/, 'x=soon'),
  ];
  for (const value of cases) assert.throws(() => decodePairingUri(value), PairingUriError, value);
});

test('handshake payloads validate', () => {
  const token = toBase64Url(new Uint8Array(32));
  const pair = { kind: 'pair' as const, deviceName: 'Pixel', token };
  assert.deepEqual(decodePayload(initiatorPayloadSchema, encodePayload(initiatorPayloadSchema, pair)), pair);
  assert.throws(() => decodePayload(initiatorPayloadSchema, utf8Encode('{"kind":"pair","deviceName":"x","token":"short"}')), ProtocolError);
  assert.throws(() => decodePayload(responderPayloadSchema, utf8Encode('{"ok":false,"reason":"why"}')), ProtocolError);
});

test('handshake frames carry a version byte', () => {
  const framed = frameHandshake(Uint8Array.of(5, 6));
  assert.deepEqual(unframeHandshake(framed), Uint8Array.of(5, 6));
  assert.throws(() => unframeHandshake(Uint8Array.of(2, 5, 6)), ProtocolError);
  assert.equal(CloseCode.handshakeFailed, 4001);
});
