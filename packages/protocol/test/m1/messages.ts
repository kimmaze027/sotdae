// Frozen copy of the version 1 (M1) messages module from the M1 release, used only by
// compatibility tests: it is what an M1 phone runs. Do not update it.

// Application messages exchanged inside the encrypted channel, after the Noise
// handshake. Every message is one UTF-8 JSON object with a `t` (type) field,
// carried in exactly one Noise transport message. Unknown fields are ignored so
// that newer peers can add optional fields without a version bump; removing or
// changing a field needs a new protocol version.
import { z } from 'zod';
import { utf8Decode, utf8Encode } from '../../src/bytes.ts';
import { printableText } from '../../src/text.ts';

/** Protocol versions this build can speak, newest last. */
export const SUPPORTED_PROTOCOL_VERSIONS: readonly number[] = [1];
export const PROTOCOL_VERSION = 1;

/**
 * Largest raw byte count carried by one `input` or `output` message. Base64
 * grows it by 4/3, which keeps the JSON well under one Noise message.
 */
export const MAX_DATA_BYTES = 16 * 1024;
/** Largest encoded application message accepted by either side. */
export const MAX_MESSAGE_BYTES = 64 * 1024 - 16;

const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;

const requestId = z.number().int().min(0).max(2 ** 31 - 1);
const sessionId = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);
const seq = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const cols = z.number().int().min(1).max(1000);
const rows = z.number().int().min(1).max(1000);
const data = z
  .string()
  .max(Math.ceil(MAX_DATA_BYTES / 3) * 4)
  .regex(BASE64);
const shortText = z.string().max(256);
/** Names and versions that people see; see text.ts. */
const label = printableText(0, 256);
const command = z.array(z.string().max(4096)).min(1).max(256);

// --- Client to host ---------------------------------------------------------

export const helloSchema = z.object({
  t: z.literal('hello'),
  versions: z.array(z.number().int().min(1)).min(1).max(32),
  client: z.object({ name: label, version: label }),
});

export const listSessionsSchema = z.object({ t: z.literal('list'), id: requestId });

export const createSessionSchema = z.object({
  t: z.literal('create'),
  id: requestId,
  /** A preset id from `welcome.presets`; or set `command` instead. */
  preset: z.string().max(64).optional(),
  command: command.optional(),
  cwd: z.string().max(4096).optional(),
  cols,
  rows,
});

export const attachSchema = z.object({
  t: z.literal('attach'),
  id: requestId,
  sessionId,
  /**
   * First output sequence number the client still needs. The host replays
   * buffered output from there; omit it to get everything still buffered.
   */
  fromSeq: seq.optional(),
});

export const detachSchema = z.object({ t: z.literal('detach'), id: requestId, sessionId });
export const killSchema = z.object({ t: z.literal('kill'), id: requestId, sessionId });

export const inputSchema = z.object({ t: z.literal('input'), sessionId, data });

export const resizeSchema = z.object({ t: z.literal('resize'), sessionId, cols, rows });

/** Liveness check; the host answers with `pong` and the same id. */
export const pingSchema = z.object({ t: z.literal('ping'), id: requestId });

export const clientMessageSchema = z.discriminatedUnion('t', [
  helloSchema,
  listSessionsSchema,
  createSessionSchema,
  attachSchema,
  detachSchema,
  killSchema,
  inputSchema,
  resizeSchema,
  pingSchema,
]);

// --- Host to client ---------------------------------------------------------

export const presetSchema = z.object({
  id: z.string().max(64),
  label: shortText,
  command,
});

export const sessionInfoSchema = z.object({
  id: sessionId,
  title: shortText,
  /** For display: the host may shorten long argument lists and arguments. */
  command,
  /** For display: the host may shorten a long path. */
  cwd: z.string().max(4096),
  /** Milliseconds since the Unix epoch. */
  createdAt: z.number().int().min(0),
  cols,
  rows,
  state: z.enum(['running', 'exited']),
  exitCode: z.number().int().nullable(),
  /** Sequence number of the last stream message (0 before any output). */
  lastSeq: seq,
});

export const welcomeSchema = z.object({
  t: z.literal('welcome'),
  version: z.number().int().min(1),
  host: z.object({ name: label, version: label }),
  presets: z.array(presetSchema).max(64),
});

/** Reply to `list` (with its `id`) or an unsolicited update (without `id`). */
export const sessionsSchema = z.object({
  t: z.literal('sessions'),
  id: requestId.optional(),
  sessions: z.array(sessionInfoSchema).max(1024),
});

export const createdSchema = z.object({ t: z.literal('created'), id: requestId, session: sessionInfoSchema });

export const attachedSchema = z.object({
  t: z.literal('attached'),
  id: requestId,
  session: sessionInfoSchema,
  /** First sequence number the host replays after this message. */
  replayFrom: seq,
  /** True when output the client asked for is no longer buffered. */
  truncated: z.boolean(),
});

export const detachedSchema = z.object({ t: z.literal('detached'), id: requestId, sessionId });
export const killedSchema = z.object({ t: z.literal('killed'), id: requestId, sessionId });
export const pongSchema = z.object({ t: z.literal('pong'), id: requestId });

export const errorCodeSchema = z.enum([
  'bad_request',
  'unsupported_version',
  'not_found',
  'spawn_failed',
  'limit',
  'internal',
  /** The device was revoked; sent without an id right before close code 4009. */
  'revoked',
]);

export const errorSchema = z.object({
  t: z.literal('error'),
  /** The request this error answers; absent for connection-level errors. */
  id: requestId.optional(),
  code: errorCodeSchema,
  message: z.string().max(1024),
});

/** Terminal output. `seq` increases by one per stream message of a session. */
export const outputSchema = z.object({ t: z.literal('output'), sessionId, seq, data });

/** The session's process ended; the last stream message of a session. */
export const exitSchema = z.object({
  t: z.literal('exit'),
  sessionId,
  seq,
  exitCode: z.number().int().nullable(),
  signal: z.number().int().nullable(),
});

export const serverMessageSchema = z.discriminatedUnion('t', [
  welcomeSchema,
  sessionsSchema,
  createdSchema,
  attachedSchema,
  detachedSchema,
  killedSchema,
  pongSchema,
  errorSchema,
  outputSchema,
  exitSchema,
]);

export type ClientMessage = z.infer<typeof clientMessageSchema>;
export type ServerMessage = z.infer<typeof serverMessageSchema>;
export type Hello = z.infer<typeof helloSchema>;
export type Welcome = z.infer<typeof welcomeSchema>;
export type Preset = z.infer<typeof presetSchema>;
export type SessionInfo = z.infer<typeof sessionInfoSchema>;
export type ErrorCode = z.infer<typeof errorCodeSchema>;
export type OutputMessage = z.infer<typeof outputSchema>;
export type ExitMessage = z.infer<typeof exitSchema>;
export type SessionsMessage = z.infer<typeof sessionsSchema>;

export class ProtocolError extends Error {
  override name = 'ProtocolError';
}

function decode<T>(schema: z.ZodType<T>, bytes: Uint8Array): T {
  if (bytes.length > MAX_MESSAGE_BYTES) throw new ProtocolError('message too large');
  let value: unknown;
  try {
    value = JSON.parse(utf8Decode(bytes));
  } catch {
    throw new ProtocolError('message is not JSON');
  }
  const result = schema.safeParse(value);
  if (!result.success) {
    const issue = result.error.issues[0];
    const where = issue && issue.path.length > 0 ? ` at ${issue.path.join('.')}` : '';
    throw new ProtocolError(`invalid message${where}: ${issue?.message ?? 'unknown error'}`);
  }
  return result.data;
}

function encode<T>(schema: z.ZodType<T>, message: T): Uint8Array {
  // Validate outgoing messages too: a bug on our side must not reach the peer.
  const parsed = schema.parse(message);
  const bytes = utf8Encode(JSON.stringify(parsed));
  if (bytes.length > MAX_MESSAGE_BYTES) throw new ProtocolError('message too large');
  return bytes;
}

export const encodeClientMessage = (message: ClientMessage): Uint8Array =>
  encode(clientMessageSchema, message);
export const decodeClientMessage = (bytes: Uint8Array): ClientMessage =>
  decode(clientMessageSchema, bytes);
export const encodeServerMessage = (message: ServerMessage): Uint8Array =>
  encode(serverMessageSchema, message);
export const decodeServerMessage = (bytes: Uint8Array): ServerMessage =>
  decode(serverMessageSchema, bytes);

/** Picks the newest version both sides support, or null when there is none. */
export function negotiateVersion(
  offered: readonly number[],
  supported: readonly number[] = SUPPORTED_PROTOCOL_VERSIONS,
): number | null {
  let best: number | null = null;
  for (const version of offered) {
    if (supported.includes(version) && (best === null || version > best)) best = version;
  }
  return best;
}
