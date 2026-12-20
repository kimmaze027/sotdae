import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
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
import { fingerprint } from '../src/noise.ts';
import { cleanName, escapeUnprintable, isPrintable } from '../src/text.ts';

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

test('names that reach a person must be printable', () => {
  const token = toBase64Url(new Uint8Array(32));
  for (const deviceName of ['phone\x1b[2K\rforged', 'a\nb', 'evil\u202Eenohp', 'x\u0085', 'zero\u200Bwidth', 'line\u2028sep']) {
    const payload = { kind: 'pair' as const, deviceName, token };
    assert.throws(() => decodePayload(initiatorPayloadSchema, utf8Encode(JSON.stringify(payload))), ProtocolError, JSON.stringify(deviceName));
    assert.throws(() => encodePairingUri({ ...offer, hostName: deviceName }), PairingUriError);
    assert.throws(() => decodePairingUri(encodePairingUri(offer).replace(/n=[^&]+/, `n=${encodeURIComponent(deviceName)}`)), PairingUriError);
  }
  for (const deviceName of ['Pixel 9', "Kim’s iPhone", '김의 폰', 'Café ☕']) {
    const payload = { kind: 'pair' as const, deviceName, token };
    assert.equal(decodePayload(initiatorPayloadSchema, encodePayload(initiatorPayloadSchema, payload)).deviceName, deviceName);
  }
});

test('cleanName and escapeUnprintable make any name safe to show', () => {
  assert.equal(cleanName('  my\x1b[31m\tphone\r\n ', 64, 'phone'), 'my [31m phone');
  assert.equal(cleanName('\u202E\u200B', 64, 'phone'), 'phone');
  assert.equal(cleanName('ab😀cd', 3, 'x'), 'ab', 'does not split a surrogate pair');
  assert.equal(isPrintable(cleanName('a\u0000b\u2029c', 64, 'x')), true);
  assert.equal(escapeUnprintable('ok\x1b[2K\r\u202E'), 'ok\\u{1b}[2K\\u{d}\\u{202e}');
});

test('fingerprint is the first 8 bytes of SHA-256 in groups of 4 hex digits', () => {
  const key = new Uint8Array(32).fill(7);
  const hex = createHash('sha256').update(key).digest('hex').slice(0, 16);
  assert.equal(fingerprint(key), hex.match(/.{4}/g)!.join('-'));
});
