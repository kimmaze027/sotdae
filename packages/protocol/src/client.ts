// Client side of the Sotdae protocol: opens a WebSocket, runs the Noise IK
// handshake as initiator, negotiates the protocol version, and exposes typed
// requests and events. Platform neutral: the caller supplies the WebSocket
// (React Native's global WebSocket on the phone, Node's in tests).
import { toBase64, toBase64Url } from './bytes.ts';
import {
  CloseCode,
  NOISE_PROLOGUE,
  decodePayload,
  encodePayload,
  frameHandshake,
  initiatorPayloadSchema,
  responderPayloadSchema,
  unframeHandshake,
  type InitiatorPayload,
  type RejectReason,
} from './handshake.ts';
import {
  AGENT_PROTOCOL_VERSION,
  MAX_DATA_BYTES,
  ProtocolError,
  SUPPORTED_PROTOCOL_VERSIONS,
  decodeServerMessage,
  encodeClientMessage,
  type AgentMessage,
  type ClientMessage,
  type ErrorCode,
  type ExitMessage,
  type OutputMessage,
  type PushSettings,
  type ServerMessage,
  type SessionInfo,
  type StreamName,
  type Welcome,
} from './messages.ts';
import { IKInitiator, NoiseError, type KeyPair, type TransportSession } from './noise.ts';

/** The subset of the WHATWG WebSocket API the client uses. */
export interface SocketLike {
  binaryType: string;
  onopen: ((event: unknown) => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
  onclose: ((event: { code: number; reason: string }) => void) | null;
  onerror: ((event: unknown) => void) | null;
  send(data: Uint8Array): void;
  close(code?: number, reason?: string): void;
}

export type ConnectFailure =
  /** Could not reach the host, or the connection dropped during setup. */
  | 'network'
  | 'timeout'
  /** The peer closed with 4001: it could not read our handshake (wrong host key, or not our host). */
  | 'handshake_failed'
  /** The peer did not prove it holds the host key we paired with. */
  | 'host_auth_failed'
  /** The host refused this device (not paired, revoked, or a bad pairing code). Always authenticated. */
  | 'rejected'
  | 'unsupported_version'
  | 'protocol';

export class ConnectError extends Error {
  override name = 'ConnectError';
  readonly failure: ConnectFailure;
  readonly rejectReason: RejectReason | undefined;
  /**
   * True when the host proved inside the Noise channel that it sent this
   * failure: an `ok: false` message 2, or an encrypted `error` before
   * `welcome`. Anything else (close codes, undecryptable answers, timeouts)
   * may come from whoever answered the address, so only an authenticated
   * failure should stop a client from retrying.
   */
  readonly authenticated: boolean;

  constructor(
    failure: ConnectFailure,
    message: string,
    options: { rejectReason?: RejectReason; authenticated?: boolean } = {},
  ) {
    super(message);
    this.failure = failure;
    this.rejectReason = options.rejectReason;
    this.authenticated = options.authenticated ?? false;
  }
}

export class RequestError extends Error {
  override name = 'RequestError';
  readonly code: ErrorCode | 'timeout' | 'closed';

  constructor(code: ErrorCode | 'timeout' | 'closed', message: string) {
    super(message);
    this.code = code;
  }
}

export interface ConnectOptions {
  url: string;
  createSocket: (url: string) => SocketLike;
  hostPublicKey: Uint8Array;
  deviceKey: KeyPair;
  deviceName: string;
  client: { name: string; version: string };
  /** Present only for the first connection, which pairs this device. */
  pairingToken?: Uint8Array;
  /** Time allowed for open + handshake + hello. Default 10 s. */
  timeoutMs?: number;
  /** Time allowed for each request. Default 15 s. */
  requestTimeoutMs?: number;
  /** Protocol versions to offer. Default: every version this build supports. */
  versions?: readonly number[];
}

export interface CloseInfo {
  /** WebSocket close code. Not authenticated; see CloseCode. */
  code: number;
  reason: string;
  /** Set when the client closed the connection because of a local error. */
  error?: Error;
  /** The last connection-level `error` the host sent inside the channel (e.g. `revoked`). */
  hostError?: { code: ErrorCode; message: string };
}

export type ClientEvent =
  | OutputMessage
  | ExitMessage
  | AgentMessage
  | { t: 'sessions'; sessions: SessionInfo[] };

type ReplyType = Exclude<ServerMessage['t'], 'welcome' | 'output' | 'exit' | 'agent' | 'error'>;
type ReplyOf<T extends ReplyType> = Extract<ServerMessage, { t: T }>;
type RequestMessage = Extract<ClientMessage, { id: number }>;

interface Pending {
  expect: ReplyType;
  resolve: (message: ServerMessage) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

function toBytes(data: unknown): Uint8Array | null {
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  return null;
}

/**
 * Describes a close before `welcome`. Close frames are unauthenticated, so
 * none of these is final: the real host sends its refusals inside the channel
 * first, and a bare close code may come from another machine at that address.
 */
function closeFailure(code: number): ConnectError {
  switch (code) {
    case CloseCode.handshakeFailed:
      return new ConnectError(
        'handshake_failed',
        'The computer at this address could not read the handshake. It may be another computer, or the pairing may be out of date.',
      );
    case CloseCode.handshakeTimeout:
      return new ConnectError('timeout', 'The host timed out the handshake.');
    case CloseCode.busy:
      return new ConnectError('network', 'The host is busy. Try again.');
    default:
      return new ConnectError('network', `Connection closed (code ${code}).`);
  }
}

export class SotdaeClient {
  readonly welcome: Welcome;
  readonly host: { name: string; id: string };
  private readonly socket: SocketLike;
  private readonly transport: TransportSession;
  private readonly requestTimeoutMs: number;
  private readonly pending = new Map<number, Pending>();
  private readonly eventListeners = new Set<(event: ClientEvent) => void>();
  private readonly closeListeners = new Set<(info: CloseInfo) => void>();
  private nextId = 1;
  private closed: CloseInfo | null = null;
  private hostError: CloseInfo['hostError'];

  private constructor(
    socket: SocketLike,
    transport: TransportSession,
    welcome: Welcome,
    host: { name: string; id: string },
    requestTimeoutMs: number,
  ) {
    this.socket = socket;
    this.transport = transport;
    this.welcome = welcome;
    this.host = host;
    this.requestTimeoutMs = requestTimeoutMs;
    socket.onmessage = (event) => this.onFrame(event.data);
    socket.onclose = (event) => this.finish({ code: event.code, reason: event.reason });
    socket.onerror = () => {};
  }

  /** Opens a connection and completes the handshake; rejects with ConnectError. */
  static connect(options: ConnectOptions): Promise<SotdaeClient> {
    return new Promise<SotdaeClient>((resolve, reject) => {
      let settled = false;
      let socket: SocketLike;
      let transport: TransportSession | null = null;
      let host: { name: string; id: string } | null = null;
      const offered = options.versions ?? SUPPORTED_PROTOCOL_VERSIONS;
      const initiator = new IKInitiator({
        prologue: NOISE_PROLOGUE,
        staticKey: options.deviceKey,
        remoteStaticKey: options.hostPublicKey,
      });

      let message1: Uint8Array;
      try {
        const payload: InitiatorPayload = options.pairingToken
          ? { kind: 'pair', deviceName: options.deviceName, token: toBase64Url(options.pairingToken) }
          : { kind: 'connect', deviceName: options.deviceName };
        message1 = frameHandshake(initiator.writeMessage1(encodePayload(initiatorPayloadSchema, payload)));
      } catch (error) {
        reject(new ConnectError('protocol', `Invalid handshake: ${error instanceof Error ? error.message : String(error)}`));
        return;
      }

      const fail = (error: ConnectError, closeCode: number = CloseCode.normal) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        socket.onopen = socket.onmessage = socket.onclose = socket.onerror = null;
        try {
          socket.close(closeCode);
        } catch {
          // Already closed.
        }
        reject(error);
      };

      const timer = setTimeout(
        () => fail(new ConnectError('timeout', 'The host did not answer in time.')),
        options.timeoutMs ?? 10_000,
      );

      try {
        socket = options.createSocket(options.url);
      } catch (error) {
        clearTimeout(timer);
        reject(new ConnectError('network', `Cannot open ${options.url}: ${String(error)}`));
        return;
      }
      socket.binaryType = 'arraybuffer';

      socket.onopen = () => socket.send(message1);

      socket.onmessage = (event) => {
        const bytes = toBytes(event.data);
        if (!bytes) return fail(new ConnectError('protocol', 'Unexpected text frame.'), CloseCode.protocolError);
        try {
          if (!transport) {
            const result = initiator.readMessage2(unframeHandshake(bytes));
            const answer = decodePayload(responderPayloadSchema, result.payload);
            if (!answer.ok) {
              return fail(
                new ConnectError('rejected', rejectMessage(answer.reason), { rejectReason: answer.reason, authenticated: true }),
              );
            }
            transport = result.session;
            host = answer.host;
            const hello: ClientMessage = {
              t: 'hello',
              versions: [...offered],
              client: options.client,
            };
            socket.send(transport.encrypt(encodeClientMessage(hello)));
            return;
          }
          // From here on every message is authenticated by the Noise channel.
          const message = decodeServerMessage(transport.decrypt(bytes));
          if (message.t === 'welcome' && host) {
            if (!offered.includes(message.version)) {
              return fail(
                new ConnectError('unsupported_version', `The host chose protocol version ${message.version}, which was not offered.`, {
                  authenticated: true,
                }),
                CloseCode.protocolError,
              );
            }
            settled = true;
            clearTimeout(timer);
            resolve(new SotdaeClient(socket, transport, message, host, options.requestTimeoutMs ?? 15_000));
          } else if (message.t === 'error' && message.code === 'unsupported_version') {
            fail(new ConnectError('unsupported_version', message.message, { authenticated: true }));
          } else if (message.t === 'error' && message.code === 'revoked') {
            fail(
              new ConnectError('rejected', rejectMessage('unknown_device'), { rejectReason: 'unknown_device', authenticated: true }),
            );
          } else {
            fail(new ConnectError('protocol', `Unexpected ${message.t} before welcome.`), CloseCode.protocolError);
          }
        } catch (error) {
          if (error instanceof NoiseError && !transport) {
            fail(new ConnectError('host_auth_failed', 'The host did not prove its identity. It may not be the host you paired with.'));
          } else {
            fail(new ConnectError('protocol', String(error instanceof Error ? error.message : error)), CloseCode.protocolError);
          }
        }
      };

      socket.onerror = () => {};
      socket.onclose = (event) => fail(closeFailure(event.code));
    });
  }

  get isClosed(): boolean {
    return this.closed !== null;
  }

  /** True when the host speaks version 2: agent events, approvals, prompts, push. */
  get supportsAgents(): boolean {
    return this.welcome.version >= AGENT_PROTOCOL_VERSION;
  }

  onEvent(listener: (event: ClientEvent) => void): () => void {
    this.eventListeners.add(listener);
    return () => this.eventListeners.delete(listener);
  }

  /** Called once when the connection ends, for any reason. */
  onClose(listener: (info: CloseInfo) => void): () => void {
    if (this.closed) {
      listener(this.closed);
      return () => {};
    }
    this.closeListeners.add(listener);
    return () => this.closeListeners.delete(listener);
  }

  async listSessions(): Promise<SessionInfo[]> {
    return (await this.request({ t: 'list', id: 0 }, 'sessions')).sessions;
  }

  async createSession(options: {
    preset?: string;
    command?: string[];
    cwd?: string;
    cols: number;
    rows: number;
  }): Promise<SessionInfo> {
    return (await this.request({ t: 'create', id: 0, ...options }, 'created')).session;
  }

  /**
   * Starts streaming a session; buffered stream messages from `fromSeq` are
   * replayed. `streams` needs version 2; the default is terminal output only.
   */
  attach(sessionId: string, fromSeq?: number, streams?: StreamName[]): Promise<ReplyOf<'attached'>> {
    return this.request(
      {
        t: 'attach',
        id: 0,
        sessionId,
        ...(fromSeq === undefined ? {} : { fromSeq }),
        ...(streams === undefined ? {} : { streams }),
      },
      'attached',
    );
  }

  /** Answers an agent's approval request (version 2). */
  async approve(sessionId: string, approvalId: string, choiceId: string): Promise<void> {
    await this.request({ t: 'approve', id: 0, sessionId, approvalId, choiceId }, 'ack');
  }

  /** Sends the next prompt to a session's agent (version 2). */
  async prompt(sessionId: string, text: string): Promise<void> {
    await this.request({ t: 'prompt', id: 0, sessionId, text }, 'ack');
  }

  /** Stops the agent's current turn (version 2). */
  async interrupt(sessionId: string): Promise<void> {
    await this.request({ t: 'interrupt', id: 0, sessionId }, 'ack');
  }

  /** Replaces this device's push notification settings on the host (version 2). */
  async setPush(settings: PushSettings): Promise<void> {
    await this.request({ t: 'push', id: 0, ...settings }, 'ack');
  }

  async detach(sessionId: string): Promise<void> {
    await this.request({ t: 'detach', id: 0, sessionId }, 'detached');
  }

  async kill(sessionId: string): Promise<void> {
    await this.request({ t: 'kill', id: 0, sessionId }, 'killed');
  }

  /** Round-trip time in milliseconds. */
  async ping(): Promise<number> {
    const start = Date.now();
    await this.request({ t: 'ping', id: 0 }, 'pong');
    return Date.now() - start;
  }

  sendInput(sessionId: string, data: Uint8Array): void {
    for (let offset = 0; offset < data.length; offset += MAX_DATA_BYTES) {
      this.send({ t: 'input', sessionId, data: toBase64(data.subarray(offset, offset + MAX_DATA_BYTES)) });
    }
  }

  resize(sessionId: string, cols: number, rows: number): void {
    this.send({ t: 'resize', sessionId, cols, rows });
  }

  close(): void {
    try {
      this.socket.close(CloseCode.normal);
    } catch {
      // Already closed.
    }
    this.finish({ code: CloseCode.normal, reason: 'closed by client' });
  }

  private send(message: ClientMessage): void {
    if (this.closed) throw new RequestError('closed', 'The connection is closed.');
    this.socket.send(this.transport.encrypt(encodeClientMessage(message)));
  }

  private request<T extends ReplyType>(
    message: RequestMessage,
    expect: T,
  ): Promise<ReplyOf<T>> {
    return new Promise<ReplyOf<T>>((resolve, reject) => {
      if (this.closed) return reject(new RequestError('closed', 'The connection is closed.'));
      const id = this.nextId++;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new RequestError('timeout', `The host did not answer ${message.t} in time.`));
      }, this.requestTimeoutMs);
      this.pending.set(id, {
        expect,
        resolve: resolve as (message: ServerMessage) => void,
        reject,
        timer,
      });
      try {
        this.send({ ...message, id });
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  private onFrame(data: unknown): void {
    if (this.closed) return;
    const bytes = toBytes(data);
    let message: ServerMessage;
    try {
      if (!bytes) throw new ProtocolError('unexpected text frame');
      message = decodeServerMessage(this.transport.decrypt(bytes));
    } catch (error) {
      // Any undecryptable or invalid frame ends the connection: the stream is
      // either corrupted or tampered with, and its order can't be trusted.
      try {
        this.socket.close(CloseCode.protocolError);
      } catch {
        // Already closed.
      }
      this.finish({
        code: CloseCode.protocolError,
        reason: 'invalid frame',
        error: error instanceof Error ? error : new Error(String(error)),
      });
      return;
    }

    if (message.t === 'output' || message.t === 'exit' || message.t === 'agent') return this.emit(message);
    if (message.t === 'error' && message.id === undefined) {
      this.hostError = { code: message.code, message: message.message };
      return;
    }
    if (message.t === 'sessions' && message.id === undefined) {
      return this.emit({ t: 'sessions', sessions: message.sessions });
    }
    if ('id' in message && message.id !== undefined) {
      const pending = this.pending.get(message.id);
      if (!pending) return;
      this.pending.delete(message.id);
      clearTimeout(pending.timer);
      if (message.t === 'error') pending.reject(new RequestError(message.code, message.message));
      else if (message.t === pending.expect) pending.resolve(message);
      else pending.reject(new RequestError('internal', `Expected ${pending.expect}, got ${message.t}.`));
    }
  }

  private emit(event: ClientEvent): void {
    for (const listener of this.eventListeners) listener(event);
  }

  private finish(info: CloseInfo): void {
    if (this.closed) return;
    const closed = this.hostError ? { ...info, hostError: this.hostError } : info;
    this.closed = closed;
    this.socket.onmessage = this.socket.onclose = null;
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(new RequestError('closed', 'The connection closed.'));
    }
    this.pending.clear();
    for (const listener of this.closeListeners) listener(closed);
    this.closeListeners.clear();
  }
}

export function rejectMessage(reason: RejectReason): string {
  switch (reason) {
    case 'unknown_device':
      return 'This device is not paired with the host, or it was revoked. Pair it again.';
    case 'pairing_expired':
      return 'The pairing code expired. Run `sotdae-host pair` for a new one.';
    case 'pairing_invalid':
      return 'The pairing code is not valid or was already used. Run `sotdae-host pair` for a new one.';
  }
}
