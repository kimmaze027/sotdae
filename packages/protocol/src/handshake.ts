// Connection framing and handshake payloads. See docs/protocol.md.
//
// Frames are WebSocket binary messages:
//   1. client -> host: HANDSHAKE_VERSION byte, then Noise IK message 1
//   2. host -> client: HANDSHAKE_VERSION byte, then Noise IK message 2
//   3. both ways: one Noise transport message per frame, each carrying one
//      application message (see messages.ts)
import { z } from 'zod';
import { concatBytes, utf8Decode, utf8Encode } from './bytes.ts';
import { ProtocolError } from './messages.ts';
import { printableText } from './text.ts';

export const HANDSHAKE_VERSION = 1;
/** Bound into the Noise handshake hash so keys never mix with another protocol. */
export const NOISE_PROLOGUE = utf8Encode('sotdae handshake v1');
/** Length in bytes of the one-time pairing token. */
export const PAIRING_TOKEN_BYTES = 32;

/**
 * WebSocket close codes the host uses (4000-4999 is the application range).
 * Close frames are not authenticated: whoever answers the address can send
 * any of them, so a client uses them only to describe a failure and retries.
 * Failures the host must be able to prove travel inside the Noise channel
 * (message 2, or an `error` message before the close).
 */
export const CloseCode = {
  normal: 1000,
  goingAway: 1001,
  /** The host could not send a message it should have sent (a bug). */
  internalError: 1011,
  protocolError: 4000,
  /** Noise message 1 could not be decrypted: wrong host key or corrupted frame. */
  handshakeFailed: 4001,
  /** The host answered message 2 with ok=false (see the reason in the payload). */
  notAuthorized: 4003,
  handshakeTimeout: 4008,
  /** The device was revoked; the host sends an `error` with code `revoked` first. */
  revoked: 4009,
  unsupportedVersion: 4010,
  /** The host has too many connections in progress. */
  busy: 4013,
} as const;

const deviceName = printableText(1, 64);

export const initiatorPayloadSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('connect'), deviceName }),
  z.object({
    kind: z.literal('pair'),
    deviceName,
    /** Base64url pairing token from the QR code. */
    token: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
  }),
]);

export const rejectReasonSchema = z.enum(['unknown_device', 'pairing_invalid', 'pairing_expired']);

export const responderPayloadSchema = z.discriminatedUnion('ok', [
  z.object({
    ok: z.literal(true),
    host: z.object({ name: printableText(1, 256), id: z.string().max(64) }),
  }),
  z.object({ ok: z.literal(false), reason: rejectReasonSchema }),
]);

export type InitiatorPayload = z.infer<typeof initiatorPayloadSchema>;
export type ResponderPayload = z.infer<typeof responderPayloadSchema>;
export type RejectReason = z.infer<typeof rejectReasonSchema>;

export function encodePayload<T>(schema: z.ZodType<T>, payload: T): Uint8Array {
  return utf8Encode(JSON.stringify(schema.parse(payload)));
}

export function decodePayload<T>(schema: z.ZodType<T>, bytes: Uint8Array): T {
  let value: unknown;
  try {
    value = JSON.parse(utf8Decode(bytes));
  } catch {
    throw new ProtocolError('handshake payload is not JSON');
  }
  const result = schema.safeParse(value);
  if (!result.success) throw new ProtocolError('invalid handshake payload');
  return result.data;
}

export function frameHandshake(noiseMessage: Uint8Array): Uint8Array {
  return concatBytes(Uint8Array.of(HANDSHAKE_VERSION), noiseMessage);
}

/** Returns the Noise message inside a handshake frame; throws on another version. */
export function unframeHandshake(frame: Uint8Array): Uint8Array {
  if (frame.length < 1 || frame[0] !== HANDSHAKE_VERSION) {
    throw new ProtocolError('unsupported handshake version');
  }
  return frame.subarray(1);
}
