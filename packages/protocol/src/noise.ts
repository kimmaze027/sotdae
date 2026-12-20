// Noise Protocol Framework (revision 34), pattern IK with X25519, ChaCha20-Poly1305
// and SHA-256: Noise_IK_25519_ChaChaPoly_SHA256.
//
//   IK:
//     <- s
//     ...
//     -> e, es, s, ss
//     <- e, ee, se
//
// The initiator (phone) knows the responder's (host's) static public key from
// pairing. Message 1 authenticates the initiator's static key and carries an
// encrypted payload; message 2 completes mutual authentication and gives both
// sides forward-secret transport keys. Primitives come from the audited
// @noble libraries; this file only implements the Noise state machines.
// Specification: https://noiseprotocol.org/noise.html
import { chacha20poly1305 } from '@noble/ciphers/chacha.js';
import { x25519 } from '@noble/curves/ed25519.js';
import { hmac } from '@noble/hashes/hmac.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { concatBytes, utf8Encode } from './bytes.ts';

export const NOISE_PROTOCOL_NAME = 'Noise_IK_25519_ChaChaPoly_SHA256';
/** Largest Noise message (handshake or transport) in bytes, per the spec. */
export const MAX_NOISE_MESSAGE = 65535;
export const KEY_LENGTH = 32;
export const TAG_LENGTH = 16;
/** Largest plaintext that fits in one transport message. */
export const MAX_TRANSPORT_PLAINTEXT = MAX_NOISE_MESSAGE - TAG_LENGTH;

const HASH_LENGTH = 32;
// Nonces stay below 2^53 so they fit a JS number exactly; at one message per
// microsecond that is 285 years per connection.
const MAX_NONCE = Number.MAX_SAFE_INTEGER;
const EMPTY = new Uint8Array(0);

export interface KeyPair {
  publicKey: Uint8Array;
  secretKey: Uint8Array;
}

export class NoiseError extends Error {
  override name = 'NoiseError';
}

export function generateKeyPair(): KeyPair {
  const { secretKey, publicKey } = x25519.keygen();
  return { secretKey, publicKey };
}

export function publicKeyFromSecret(secretKey: Uint8Array): Uint8Array {
  return x25519.getPublicKey(secretKey);
}

/**
 * Short, human-comparable fingerprint of a public key: the first 8 bytes of
 * its SHA-256 as 16 hex digits in groups of 4. The host's id is the
 * fingerprint of its static key, and a device's id that of its key, so either
 * side can compute the other's id from the key it holds.
 */
export function fingerprint(publicKey: Uint8Array): string {
  const digest = sha256(publicKey);
  let hex = '';
  for (let i = 0; i < 8; i++) hex += digest[i]!.toString(16).padStart(2, '0');
  return hex.match(/.{4}/g)!.join('-');
}

function dh(secretKey: Uint8Array, publicKey: Uint8Array): Uint8Array {
  try {
    // Rejects low-order points (an all-zero result) by throwing.
    return x25519.getSharedSecret(secretKey, publicKey);
  } catch {
    throw new NoiseError('invalid public key');
  }
}

function nonceBytes(n: number): Uint8Array {
  // 32 zero bits followed by the 64-bit little-endian counter.
  const nonce = new Uint8Array(12);
  const view = new DataView(nonce.buffer);
  view.setUint32(4, n % 0x1_0000_0000, true);
  view.setUint32(8, Math.floor(n / 0x1_0000_0000), true);
  return nonce;
}

function hkdf(chainingKey: Uint8Array, ikm: Uint8Array): [Uint8Array, Uint8Array] {
  const tempKey = hmac(sha256, chainingKey, ikm);
  const out1 = hmac(sha256, tempKey, Uint8Array.of(1));
  const out2 = hmac(sha256, tempKey, concatBytes(out1, Uint8Array.of(2)));
  return [out1, out2];
}

class CipherState {
  private key: Uint8Array | null = null;
  private nonce = 0;

  constructor(key?: Uint8Array) {
    if (key) this.key = key;
  }

  initializeKey(key: Uint8Array): void {
    this.key = key;
    this.nonce = 0;
  }

  encryptWithAd(ad: Uint8Array, plaintext: Uint8Array): Uint8Array {
    if (!this.key) return plaintext;
    if (this.nonce >= MAX_NONCE) throw new NoiseError('nonce exhausted');
    const out = chacha20poly1305(this.key, nonceBytes(this.nonce), ad).encrypt(plaintext);
    this.nonce++;
    return out;
  }

  decryptWithAd(ad: Uint8Array, ciphertext: Uint8Array): Uint8Array {
    if (!this.key) return ciphertext;
    if (this.nonce >= MAX_NONCE) throw new NoiseError('nonce exhausted');
    let out: Uint8Array;
    try {
      out = chacha20poly1305(this.key, nonceBytes(this.nonce), ad).decrypt(ciphertext);
    } catch {
      throw new NoiseError('decryption failed');
    }
    this.nonce++;
    return out;
  }
}

class SymmetricState {
  private chainingKey: Uint8Array;
  private hash: Uint8Array;
  private readonly cipher = new CipherState();

  constructor(protocolName: string) {
    const name = utf8Encode(protocolName);
    if (name.length <= HASH_LENGTH) {
      this.hash = new Uint8Array(HASH_LENGTH);
      this.hash.set(name);
    } else {
      this.hash = sha256(name);
    }
    this.chainingKey = this.hash.slice();
  }

  get handshakeHash(): Uint8Array {
    return this.hash.slice();
  }

  mixKey(ikm: Uint8Array): void {
    const [chainingKey, tempKey] = hkdf(this.chainingKey, ikm);
    this.chainingKey = chainingKey;
    this.cipher.initializeKey(tempKey);
  }

  mixHash(data: Uint8Array): void {
    this.hash = sha256(concatBytes(this.hash, data));
  }

  encryptAndHash(plaintext: Uint8Array): Uint8Array {
    const ciphertext = this.cipher.encryptWithAd(this.hash, plaintext);
    this.mixHash(ciphertext);
    return ciphertext;
  }

  decryptAndHash(ciphertext: Uint8Array): Uint8Array {
    const plaintext = this.cipher.decryptWithAd(this.hash, ciphertext);
    this.mixHash(ciphertext);
    return plaintext;
  }

  split(): [CipherState, CipherState] {
    const [k1, k2] = hkdf(this.chainingKey, EMPTY);
    return [new CipherState(k1), new CipherState(k2)];
  }
}

/** Transport keys after a completed handshake. Messages must arrive in order. */
export class TransportSession {
  readonly handshakeHash: Uint8Array;
  private readonly sendCipher: CipherState;
  private readonly receiveCipher: CipherState;

  constructor(send: CipherState, receive: CipherState, handshakeHash: Uint8Array) {
    this.sendCipher = send;
    this.receiveCipher = receive;
    this.handshakeHash = handshakeHash;
  }

  encrypt(plaintext: Uint8Array): Uint8Array {
    if (plaintext.length > MAX_TRANSPORT_PLAINTEXT) throw new NoiseError('message too large');
    return this.sendCipher.encryptWithAd(EMPTY, plaintext);
  }

  /** Throws NoiseError on a forged, reordered, replayed, or truncated message. */
  decrypt(ciphertext: Uint8Array): Uint8Array {
    if (ciphertext.length < TAG_LENGTH || ciphertext.length > MAX_NOISE_MESSAGE) {
      throw new NoiseError('invalid transport message length');
    }
    return this.receiveCipher.decryptWithAd(EMPTY, ciphertext);
  }
}

function checkKey(key: Uint8Array, what: string): void {
  if (key.length !== KEY_LENGTH) throw new NoiseError(`${what} must be ${KEY_LENGTH} bytes`);
}

export interface InitiatorOptions {
  prologue: Uint8Array;
  staticKey: KeyPair;
  remoteStaticKey: Uint8Array;
  /** Only for deterministic tests. */
  ephemeralKey?: KeyPair;
}

export class IKInitiator {
  private readonly state = new SymmetricState(NOISE_PROTOCOL_NAME);
  private readonly staticKey: KeyPair;
  private readonly remoteStaticKey: Uint8Array;
  private ephemeralKey: KeyPair | undefined;
  private step: 'write1' | 'read2' | 'done' = 'write1';

  constructor(options: InitiatorOptions) {
    checkKey(options.remoteStaticKey, 'remote static key');
    this.staticKey = options.staticKey;
    this.remoteStaticKey = options.remoteStaticKey;
    this.ephemeralKey = options.ephemeralKey;
    this.state.mixHash(options.prologue);
    this.state.mixHash(options.remoteStaticKey);
  }

  /** -> e, es, s, ss, payload */
  writeMessage1(payload: Uint8Array): Uint8Array {
    if (this.step !== 'write1') throw new NoiseError('unexpected handshake step');
    this.step = 'read2';
    const e = (this.ephemeralKey ??= generateKeyPair());
    this.state.mixHash(e.publicKey);
    this.state.mixKey(dh(e.secretKey, this.remoteStaticKey));
    const encryptedStatic = this.state.encryptAndHash(this.staticKey.publicKey);
    this.state.mixKey(dh(this.staticKey.secretKey, this.remoteStaticKey));
    const encryptedPayload = this.state.encryptAndHash(payload);
    const message = concatBytes(e.publicKey, encryptedStatic, encryptedPayload);
    if (message.length > MAX_NOISE_MESSAGE) throw new NoiseError('handshake payload too large');
    return message;
  }

  /** <- e, ee, se, payload. Throws NoiseError if the responder is not the expected host. */
  readMessage2(message: Uint8Array): { payload: Uint8Array; session: TransportSession } {
    if (this.step !== 'read2' || !this.ephemeralKey) throw new NoiseError('unexpected handshake step');
    this.step = 'done';
    if (message.length < KEY_LENGTH + TAG_LENGTH || message.length > MAX_NOISE_MESSAGE) {
      throw new NoiseError('invalid handshake message length');
    }
    const remoteEphemeral = message.subarray(0, KEY_LENGTH);
    this.state.mixHash(remoteEphemeral);
    this.state.mixKey(dh(this.ephemeralKey.secretKey, remoteEphemeral));
    this.state.mixKey(dh(this.staticKey.secretKey, remoteEphemeral));
    const payload = this.state.decryptAndHash(message.subarray(KEY_LENGTH));
    const [toResponder, toInitiator] = this.state.split();
    return { payload, session: new TransportSession(toResponder, toInitiator, this.state.handshakeHash) };
  }
}

export interface ResponderOptions {
  prologue: Uint8Array;
  staticKey: KeyPair;
  /** Only for deterministic tests. */
  ephemeralKey?: KeyPair;
}

export class IKResponder {
  private readonly state = new SymmetricState(NOISE_PROTOCOL_NAME);
  private readonly staticKey: KeyPair;
  private ephemeralKey: KeyPair | undefined;
  private remoteEphemeral: Uint8Array | undefined;
  private remoteStatic: Uint8Array | undefined;
  private step: 'read1' | 'write2' | 'done' = 'read1';

  constructor(options: ResponderOptions) {
    this.staticKey = options.staticKey;
    this.ephemeralKey = options.ephemeralKey;
    this.state.mixHash(options.prologue);
    this.state.mixHash(options.staticKey.publicKey);
  }

  /**
   * -> e, es, s, ss, payload. Returns the initiator's static public key, which
   * the caller must check against its list of paired devices. Throws
   * NoiseError when the initiator used a different host key.
   */
  readMessage1(message: Uint8Array): { remoteStaticKey: Uint8Array; payload: Uint8Array } {
    if (this.step !== 'read1') throw new NoiseError('unexpected handshake step');
    this.step = 'write2';
    const minimum = KEY_LENGTH + (KEY_LENGTH + TAG_LENGTH) + TAG_LENGTH;
    if (message.length < minimum || message.length > MAX_NOISE_MESSAGE) {
      throw new NoiseError('invalid handshake message length');
    }
    const remoteEphemeral = message.slice(0, KEY_LENGTH);
    this.state.mixHash(remoteEphemeral);
    this.state.mixKey(dh(this.staticKey.secretKey, remoteEphemeral));
    const remoteStatic = this.state.decryptAndHash(
      message.subarray(KEY_LENGTH, KEY_LENGTH * 2 + TAG_LENGTH),
    );
    this.state.mixKey(dh(this.staticKey.secretKey, remoteStatic));
    const payload = this.state.decryptAndHash(message.subarray(KEY_LENGTH * 2 + TAG_LENGTH));
    this.remoteEphemeral = remoteEphemeral;
    this.remoteStatic = remoteStatic;
    return { remoteStaticKey: remoteStatic.slice(), payload };
  }

  /** <- e, ee, se, payload */
  writeMessage2(payload: Uint8Array): { message: Uint8Array; session: TransportSession } {
    if (this.step !== 'write2' || !this.remoteEphemeral || !this.remoteStatic) {
      throw new NoiseError('unexpected handshake step');
    }
    this.step = 'done';
    const e = (this.ephemeralKey ??= generateKeyPair());
    this.state.mixHash(e.publicKey);
    this.state.mixKey(dh(e.secretKey, this.remoteEphemeral));
    this.state.mixKey(dh(e.secretKey, this.remoteStatic));
    const encryptedPayload = this.state.encryptAndHash(payload);
    const message = concatBytes(e.publicKey, encryptedPayload);
    if (message.length > MAX_NOISE_MESSAGE) throw new NoiseError('handshake payload too large');
    const [toResponder, toInitiator] = this.state.split();
    return { message, session: new TransportSession(toInitiator, toResponder, this.state.handshakeHash) };
  }
}
