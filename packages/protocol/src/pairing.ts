// The pairing offer the host shows as a QR code and the phone scans:
//
//   sotdae://pair?v=1&n=<host name>&a=<addr>,<addr>&p=<port>&k=<host key>&t=<token>&x=<expiry>
//
// k is the host's X25519 static public key and t the one-time pairing token,
// both base64url; x is the expiry in Unix seconds. The URI is a secret until
// it expires or is used: anyone holding it can pair a device.
import { fromBase64, toBase64Url } from './bytes.ts';
import { KEY_LENGTH } from './noise.ts';
import { PAIRING_TOKEN_BYTES } from './handshake.ts';
import { isPrintable } from './text.ts';

export const PAIRING_URI_PREFIX = 'sotdae://pair?';
export const PAIRING_URI_VERSION = 1;

export interface PairingOffer {
  hostName: string;
  /** IP addresses or host names to try, most likely first. */
  addresses: string[];
  port: number;
  hostPublicKey: Uint8Array;
  token: Uint8Array;
  /** Milliseconds since the Unix epoch. */
  expiresAt: number;
}

export class PairingUriError extends Error {
  override name = 'PairingUriError';
}

const ADDRESS = /^[A-Za-z0-9.:%-]{1,253}$/;
const MAX_ADDRESSES = 8;

const MAX_HOST_NAME = 256;

export function encodePairingUri(offer: PairingOffer): string {
  const name = offer.hostName;
  if (name.length === 0 || name.length > MAX_HOST_NAME || !isPrintable(name)) {
    throw new PairingUriError('invalid host name');
  }
  const params: [string, string][] = [
    ['v', String(PAIRING_URI_VERSION)],
    ['n', offer.hostName],
    ['a', offer.addresses.join(',')],
    ['p', String(offer.port)],
    ['k', toBase64Url(offer.hostPublicKey)],
    ['t', toBase64Url(offer.token)],
    ['x', String(Math.floor(offer.expiresAt / 1000))],
  ];
  return PAIRING_URI_PREFIX + params.map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join('&');
}

function decodeKey(value: string | undefined, length: number, what: string): Uint8Array {
  if (!value || !/^[A-Za-z0-9_-]+$/.test(value)) throw new PairingUriError(`missing ${what}`);
  const bytes = fromBase64(value);
  if (bytes.length !== length) throw new PairingUriError(`invalid ${what}`);
  return bytes;
}

/** Parses a scanned pairing URI. Throws PairingUriError on anything malformed. */
export function decodePairingUri(uri: string): PairingOffer {
  const text = uri.trim();
  if (!text.startsWith(PAIRING_URI_PREFIX)) throw new PairingUriError('not a Sotdae pairing code');
  const params = new Map<string, string>();
  for (const part of text.slice(PAIRING_URI_PREFIX.length).split('&')) {
    const eq = part.indexOf('=');
    if (eq <= 0) continue;
    try {
      params.set(part.slice(0, eq), decodeURIComponent(part.slice(eq + 1)));
    } catch {
      throw new PairingUriError('malformed pairing code');
    }
  }
  if (params.get('v') !== String(PAIRING_URI_VERSION)) {
    throw new PairingUriError('this pairing code needs a newer version of Sotdae');
  }
  const hostName = params.get('n') ?? '';
  if (hostName.length === 0 || hostName.length > MAX_HOST_NAME || !isPrintable(hostName)) {
    throw new PairingUriError('invalid host name');
  }
  const addresses = (params.get('a') ?? '').split(',').filter((a) => a.length > 0);
  if (addresses.length === 0 || addresses.length > MAX_ADDRESSES || !addresses.every((a) => ADDRESS.test(a))) {
    throw new PairingUriError('invalid host addresses');
  }
  const port = Number(params.get('p'));
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new PairingUriError('invalid port');
  const expiry = Number(params.get('x'));
  if (!Number.isInteger(expiry) || expiry <= 0) throw new PairingUriError('invalid expiry');
  return {
    hostName,
    addresses,
    port,
    hostPublicKey: decodeKey(params.get('k'), KEY_LENGTH, 'host key'),
    token: decodeKey(params.get('t'), PAIRING_TOKEN_BYTES, 'pairing token'),
    expiresAt: expiry * 1000,
  };
}
