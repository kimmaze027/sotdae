// One-time pairing tokens. They live only in the daemon's memory: a restart
// invalidates every outstanding QR code.
import { createHash, randomBytes } from 'node:crypto';
import { PAIRING_TOKEN_BYTES, fromBase64 } from '@sotdae/protocol';
import type { PairedDevice } from './devices.ts';

export const DEFAULT_PAIRING_TTL_MS = 5 * 60_000;
/** How long a used or expired token is remembered, to answer precisely. */
const REMEMBER_MS = 60 * 60_000;

interface Entry {
  expiresAt: number;
  used: boolean;
  onPaired: ((device: PairedDevice) => void) | undefined;
}

export type TokenCheck = 'ok' | 'expired' | 'invalid';

const key = (token: Uint8Array) => createHash('sha256').update(token).digest('hex');

export class PairingTokens {
  private readonly entries = new Map<string, Entry>();
  private readonly now: () => number;

  constructor(now: () => number = Date.now) {
    this.now = now;
  }

  issue(ttlMs = DEFAULT_PAIRING_TTL_MS, onPaired?: (device: PairedDevice) => void): { token: Uint8Array; expiresAt: number } {
    this.prune();
    const token = new Uint8Array(randomBytes(PAIRING_TOKEN_BYTES));
    const expiresAt = this.now() + ttlMs;
    this.entries.set(key(token), { expiresAt, used: false, onPaired });
    return { token, expiresAt };
  }

  /** Checks a base64url token and, when valid, consumes it. */
  consume(tokenBase64Url: string): TokenCheck {
    let token: Uint8Array;
    try {
      token = fromBase64(tokenBase64Url);
    } catch {
      return 'invalid';
    }
    const entry = this.entries.get(key(token));
    if (!entry || entry.used) return 'invalid';
    if (this.now() >= entry.expiresAt) return 'expired';
    entry.used = true;
    return 'ok';
  }

  /** Tells whoever issued the token (the `pair` command) which device used it. */
  notifyPaired(tokenBase64Url: string, device: PairedDevice): void {
    const entry = this.entries.get(key(fromBase64(tokenBase64Url)));
    const callback = entry?.onPaired;
    if (entry) entry.onPaired = undefined;
    callback?.(device);
  }

  /** Withdraws a token, e.g. when the `pair` command is interrupted. */
  cancel(token: Uint8Array): void {
    const entry = this.entries.get(key(token));
    if (entry) {
      entry.used = true;
      entry.onPaired = undefined;
    }
  }

  private prune(): void {
    const cutoff = this.now() - REMEMBER_MS;
    for (const [k, entry] of this.entries) if (entry.expiresAt < cutoff) this.entries.delete(k);
  }
}
