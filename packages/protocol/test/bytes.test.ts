import assert from 'node:assert/strict';
import { test } from 'node:test';
import { bytesEqual, fromBase64, toBase64, toBase64Url, utf8Decode, utf8Encode } from '../src/bytes.ts';

test('utf8 round-trips text across all encoded lengths', () => {
  const text = 'a ü € 𝄞 한글 \u0000 end';
  const encoded = utf8Encode(text);
  assert.deepEqual(encoded, new Uint8Array(Buffer.from(text, 'utf8')));
  assert.equal(utf8Decode(encoded), text);
});

test('utf8Decode replaces malformed and truncated sequences like the WHATWG decoder', () => {
  const samples = [
    Uint8Array.of(0xff, 0x41),
    Uint8Array.of(0xe2, 0x82),
    Uint8Array.of(0xc0, 0x80),
    Uint8Array.of(0xed, 0xa0, 0x80),
    Uint8Array.of(0xf0, 0x9d, 0x84, 0x9e, 0x80),
  ];
  for (const sample of samples) {
    assert.equal(utf8Decode(sample).replace(/\uFFFD+/g, '?'), new TextDecoder().decode(sample).replace(/\uFFFD+/g, '?'));
  }
});

test('base64 matches Buffer for every length remainder', () => {
  for (let length = 0; length < 70; length++) {
    const bytes = Uint8Array.from({ length }, (_, i) => (i * 37 + length) & 0xff);
    assert.equal(toBase64(bytes), Buffer.from(bytes).toString('base64'));
    assert.equal(toBase64Url(bytes), Buffer.from(bytes).toString('base64url'));
    assert.deepEqual(fromBase64(toBase64(bytes)), bytes);
    assert.deepEqual(fromBase64(toBase64Url(bytes)), bytes);
  }
});

test('fromBase64 rejects foreign characters and impossible lengths', () => {
  assert.throws(() => fromBase64('ab$d'));
  assert.throws(() => fromBase64('abcde'));
});

test('bytesEqual', () => {
  assert.equal(bytesEqual(Uint8Array.of(1, 2), Uint8Array.of(1, 2)), true);
  assert.equal(bytesEqual(Uint8Array.of(1, 2), Uint8Array.of(1, 3)), false);
  assert.equal(bytesEqual(Uint8Array.of(1), Uint8Array.of(1, 2)), false);
});
