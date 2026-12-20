import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  IKInitiator,
  IKResponder,
  NoiseError,
  generateKeyPair,
  publicKeyFromSecret,
  type KeyPair,
} from '../src/noise.ts';

const hex = (text: string) => Uint8Array.from(Buffer.from(text, 'hex'));
const toHex = (bytes: Uint8Array) => Buffer.from(bytes).toString('hex');
const keyPair = (secret: string): KeyPair => {
  const secretKey = hex(secret);
  return { secretKey, publicKey: publicKeyFromSecret(secretKey) };
};

// Known-answer vector for Noise_IK_25519_ChaChaPoly_SHA256 from the public
// Noise test vectors published with the cacophony library (vectors/cacophony.txt).
const vector = {
  prologue: '4a6f686e2047616c74',
  initStatic: 'e61ef9919cde45dd5f82166404bd08e38bceb5dfdfded0a34c8df7ed542214d1',
  initEphemeral: '893e28b9dc6ca8d611ab664754b8ceb7bac5117349a4439a6b0569da977c464a',
  respStatic: '4a3acbfdb163dec651dfa3194dece676d437029c62a408b4c5ea9114246e4893',
  respEphemeral: 'bbdb4cdbd309f1a1f2e1456967fe288cadd6f712d65dc7b7793d5e63da6b375b',
  handshakeHash: '0b0f68fb0c27e03ce9b97565995ed4838cc0581b762ef72b062f6a546419fad7',
  messages: [
    ['4c756477696720766f6e204d69736573', 'ca35def5ae56cec33dc2036731ab14896bc4c75dbb07a61f879f8e3afa4c7944718da798efbcd91528520204f904b9bd6c7413dccdc214d951e15253e39987f18146e8cd0873654207148333479d4d16c289f0294b29960a72f48e0b7bba2e89083169825e59642148d492020664ccf7'],
    ['4d757272617920526f746862617264', '95ebc60d2b1fa672c1f46a8aa265ef51bfe38e7ccb39ec5be34069f1448088435361e70b2ed446e6c9ec387d1d6b3b840f194e373979d241b203c4acafccf5'],
    ['462e20412e20486179656b', '050e9f3c8fac16b68dbce8f8c4bfbf6617c897f9ada4aa29aa19c8'],
    ['4361726c204d656e676572', '344233a6cabb7141d80f3da2fedc311d9646bbb0f505afe403a667'],
    ['4a65616e2d426170746973746520536179', '62cdeeb172ad7ade7aa7d9e069da5790f12331bfa00177787a1d0810c67dc3b2b4'],
    ['457567656e2042f6686d20766f6e2042617765726b', '029bead1b40992327044d409d9a1f3ad8f36c3c452775d557e18bbeb2e8dfcead32d514024'],
  ],
};

test('matches the published Noise_IK_25519_ChaChaPoly_SHA256 test vector', () => {
  const responderStatic = keyPair(vector.respStatic);
  const initiator = new IKInitiator({
    prologue: hex(vector.prologue),
    staticKey: keyPair(vector.initStatic),
    remoteStaticKey: responderStatic.publicKey,
    ephemeralKey: keyPair(vector.initEphemeral),
  });
  const responder = new IKResponder({
    prologue: hex(vector.prologue),
    staticKey: responderStatic,
    ephemeralKey: keyPair(vector.respEphemeral),
  });
  const [m1, m2, ...transport] = vector.messages as [string, string][];

  const message1 = initiator.writeMessage1(hex(m1![0]));
  assert.equal(toHex(message1), m1![1]);
  const read1 = responder.readMessage1(message1);
  assert.equal(toHex(read1.payload), m1![0]);
  assert.equal(toHex(read1.remoteStaticKey), toHex(keyPair(vector.initStatic).publicKey));

  const written2 = responder.writeMessage2(hex(m2![0]));
  assert.equal(toHex(written2.message), m2![1]);
  const read2 = initiator.readMessage2(written2.message);
  assert.equal(toHex(read2.payload), m2![0]);
  assert.equal(toHex(read2.session.handshakeHash), vector.handshakeHash);
  assert.equal(toHex(written2.session.handshakeHash), vector.handshakeHash);

  transport.forEach(([payload, ciphertext], index) => {
    const [sender, receiver] =
      index % 2 === 0 ? [read2.session, written2.session] : [written2.session, read2.session];
    const encrypted = sender.encrypt(hex(payload));
    assert.equal(toHex(encrypted), ciphertext);
    assert.equal(toHex(receiver.decrypt(encrypted)), payload);
  });
});

function handshake(hostKey: KeyPair, deviceKey: KeyPair, expectedHostKey = hostKey.publicKey) {
  const prologue = Uint8Array.of(1, 2, 3);
  const initiator = new IKInitiator({ prologue, staticKey: deviceKey, remoteStaticKey: expectedHostKey });
  const responder = new IKResponder({ prologue, staticKey: hostKey });
  return { initiator, responder };
}

test('random keys complete a handshake with forward-secret, ordered transport', () => {
  const host = generateKeyPair();
  const device = generateKeyPair();
  const { initiator, responder } = handshake(host, device);
  const read1 = responder.readMessage1(initiator.writeMessage1(Uint8Array.of(7)));
  assert.deepEqual(read1.remoteStaticKey, device.publicKey);
  const { message, session: hostSession } = responder.writeMessage2(Uint8Array.of(8));
  const { payload, session: deviceSession } = initiator.readMessage2(message);
  assert.deepEqual(payload, Uint8Array.of(8));

  const first = deviceSession.encrypt(Uint8Array.of(1));
  const second = deviceSession.encrypt(Uint8Array.of(2));
  // Out of order: the counter-based nonce makes the second message fail first.
  assert.throws(() => hostSession.decrypt(second), NoiseError);
  assert.deepEqual(hostSession.decrypt(first), Uint8Array.of(1));
  assert.deepEqual(hostSession.decrypt(second), Uint8Array.of(2));
  // The host's send key differs from the device's.
  assert.deepEqual(deviceSession.decrypt(hostSession.encrypt(Uint8Array.of(3))), Uint8Array.of(3));
});

test('transport rejects replayed and tampered messages', () => {
  const { initiator, responder } = handshake(generateKeyPair(), generateKeyPair());
  responder.readMessage1(initiator.writeMessage1(new Uint8Array()));
  const { message, session: hostSession } = responder.writeMessage2(new Uint8Array());
  const { session: deviceSession } = initiator.readMessage2(message);

  const frame = deviceSession.encrypt(Uint8Array.of(1, 2, 3));
  assert.deepEqual(hostSession.decrypt(frame), Uint8Array.of(1, 2, 3));
  assert.throws(() => hostSession.decrypt(frame), NoiseError, 'replay');

  const next = deviceSession.encrypt(Uint8Array.of(4));
  next[0]! ^= 1;
  assert.throws(() => hostSession.decrypt(next), NoiseError, 'tamper');
});

test('a device that holds the wrong host key cannot get past message 1', () => {
  const host = generateKeyPair();
  const impostorKey = generateKeyPair().publicKey;
  const { initiator, responder } = handshake(host, generateKeyPair(), impostorKey);
  assert.throws(() => responder.readMessage1(initiator.writeMessage1(Uint8Array.of(1))), NoiseError);
});

test('an impostor host without the paired key cannot answer message 2', () => {
  const realHost = generateKeyPair();
  const impostor = generateKeyPair();
  const prologue = new Uint8Array();
  const initiator = new IKInitiator({ prologue, staticKey: generateKeyPair(), remoteStaticKey: realHost.publicKey });
  const message1 = initiator.writeMessage1(new Uint8Array());
  // The impostor cannot even decrypt message 1...
  assert.throws(() => new IKResponder({ prologue, staticKey: impostor }).readMessage1(message1), NoiseError);
  // ...and a forged message 2 from its own ephemeral key fails authentication.
  const forged = new Uint8Array(32 + 16);
  forged.set(generateKeyPair().publicKey);
  assert.throws(() => initiator.readMessage2(forged), NoiseError);
});

test('a different prologue breaks the handshake', () => {
  const host = generateKeyPair();
  const initiator = new IKInitiator({ prologue: Uint8Array.of(1), staticKey: generateKeyPair(), remoteStaticKey: host.publicKey });
  const responder = new IKResponder({ prologue: Uint8Array.of(2), staticKey: host });
  assert.throws(() => responder.readMessage1(initiator.writeMessage1(new Uint8Array())), NoiseError);
});

test('truncated and low-order inputs are rejected', () => {
  const host = generateKeyPair();
  const responder = new IKResponder({ prologue: new Uint8Array(), staticKey: host });
  assert.throws(() => responder.readMessage1(new Uint8Array(40)), NoiseError);
  const lowOrder = new Uint8Array(32 + 48 + 16); // all-zero ephemeral key is a low-order point
  assert.throws(() => new IKResponder({ prologue: new Uint8Array(), staticKey: host }).readMessage1(lowOrder), NoiseError);
});
