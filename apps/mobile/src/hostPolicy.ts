// Decisions about hosts that the app must get right whatever a peer sends:
// which id a paired host is stored under, which failures stop retrying, and
// when a new pairing would replace an existing one. Pure functions, so they
// run under `node --test` without React Native.
import { ConnectError, fingerprint, toBase64, type ConnectFailure, type PairingOffer } from '@sotdae/protocol';

/**
 * The id a host is stored under: the fingerprint of the host key the phone
 * pinned from the pairing code. Never the id the peer reports, which anyone
 * holding some other key could set to an existing host's id.
 */
export function hostIdFor(hostPublicKey: Uint8Array): string {
  return fingerprint(hostPublicKey);
}

/** Checks the id the host reported in message 2 against its pinned key. */
export function verifiedHostId(hostPublicKey: Uint8Array, reportedId: string): string {
  const id = hostIdFor(hostPublicKey);
  if (reportedId !== id) throw new ConnectError('protocol', 'The host reported an id that does not match its key.');
  return id;
}

// Failures that say something about the host, ranked above "unreachable".
const FAILURE_RANK: Record<ConnectFailure, number> = {
  network: 0,
  timeout: 1,
  protocol: 2,
  handshake_failed: 3,
  host_auth_failed: 4,
  unsupported_version: 5,
  rejected: 6,
};

/**
 * Failures that retrying cannot fix, so the app stops and asks the user to
 * act. Only failures the host proved inside the encrypted channel count:
 * anyone who answers one of the host's addresses can send a close code.
 */
export function isFatal(error: ConnectError): boolean {
  return error.authenticated && (error.failure === 'rejected' || error.failure === 'unsupported_version');
}

/** The more useful of two failures from different addresses; authenticated ones first. */
export function moreSpecific(current: ConnectError | null, next: ConnectError): ConnectError {
  if (!current) return next;
  if (next.authenticated !== current.authenticated) return next.authenticated ? next : current;
  return FAILURE_RANK[next.failure] > FAILURE_RANK[current.failure] ? next : current;
}

export interface KnownHost {
  id: string;
  name: string;
  /** Base64 host public key. */
  hostPublicKey: string;
}

/**
 * A paired host that pairing with `offer` would shadow: one with the same id
 * or the same name but a different key. The user confirms before that.
 */
export function conflictingHost<T extends KnownHost>(known: readonly T[], offer: PairingOffer): T | undefined {
  const key = toBase64(offer.hostPublicKey);
  const id = hostIdFor(offer.hostPublicKey);
  return known.find((host) => host.hostPublicKey !== key && (host.id === id || host.name === offer.hostName));
}
