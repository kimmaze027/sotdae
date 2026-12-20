// The WebSocket server: Noise IK handshake as responder, device authorization,
// version negotiation, and dispatch of client messages to the session manager.
import type { AddressInfo } from 'node:net';
import {
  AGENT_PROTOCOL_VERSION,
  CloseCode,
  IKResponder,
  NOISE_PROLOGUE,
  NoiseError,
  ProtocolError,
  decodeClientMessage,
  decodePayload,
  encodePayload,
  encodeServerMessage,
  escapeUnprintable,
  fingerprint,
  frameHandshake,
  fromBase64,
  initiatorPayloadSchema,
  MAX_NOISE_MESSAGE,
  negotiateVersion,
  responderPayloadSchema,
  toBase64,
  unframeHandshake,
  type ClientMessage,
  type KeyPair,
  type Preset,
  type RejectReason,
  type ServerMessage,
  type TransportSession,
} from '@sotdae/protocol';
import { WebSocketServer, type RawData, type ServerOptions, type WebSocket } from 'ws';
import { AgentError } from './agents/adapter.ts';
import type { DeviceStore, PairedDevice } from './devices.ts';
import type { Logger } from './log.ts';
import type { PairingTokens } from './pairing.ts';
import type { PushStore } from './push.ts';
import { SessionError, type Attachment, type SessionManager, type StreamEvent } from './sessions.ts';

export interface HostServerOptions {
  hostKey: KeyPair;
  hostName: string;
  hostVersion: string;
  devices: DeviceStore;
  pairing: PairingTokens;
  sessions: SessionManager;
  presets: Preset[];
  log: Logger;
  /** Where phones' push settings are kept; without it the host refuses `push`. */
  push?: PushStore;
  /** Time from TCP accept to a valid `hello`. Default 10 s. */
  handshakeTimeoutMs?: number;
  /**
   * Unauthenticated connections allowed at once, in total and per remote
   * address. A connection counts from accept until it is authenticated or its
   * socket is gone. Defaults 16 and 4.
   */
  maxPendingConnections?: number;
  maxPendingPerAddress?: number;
  /** Time a closed connection may take to finish the closing handshake. Default 2 s. */
  closeTimeoutMs?: number;
  /** Interval of WebSocket pings that detect dead connections. Default 30 s. */
  heartbeatMs?: number;
}

/** A client that cannot keep up gets disconnected rather than buffering without bound. */
const MAX_BUFFERED_BYTES = 16 * 1024 * 1024;
/** Refused-handshake warnings logged per minute; the rest are counted. */
const REFUSAL_LOG_LIMIT = 10;
const REFUSAL_LOG_WINDOW_MS = 60_000;

function toBytes(data: RawData): Uint8Array {
  if (Array.isArray(data)) return Buffer.concat(data);
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  return data;
}

class Connection {
  private state: 'handshake' | 'hello' | 'ready' | 'closed' = 'handshake';
  /** The protocol version agreed in `hello`; 0 before that. */
  private version = 0;
  private readonly responder: IKResponder;
  private transport: TransportSession | null = null;
  device: PairedDevice | null = null;
  private readonly attachments = new Map<string, Attachment>();
  private readonly timer: ReturnType<typeof setTimeout>;
  alive = true;
  private readonly server: HostServer;
  private readonly socket: WebSocket;
  readonly remote: string;
  /** Stops counting this connection as unauthenticated. */
  private readonly authenticated: () => void;

  constructor(server: HostServer, socket: WebSocket, remote: string, timeoutMs: number, authenticated: () => void) {
    this.server = server;
    this.socket = socket;
    this.remote = remote;
    this.authenticated = authenticated;
    this.responder = new IKResponder({ prologue: NOISE_PROLOGUE, staticKey: server.options.hostKey });
    this.timer = setTimeout(() => this.close(CloseCode.handshakeTimeout, 'handshake timeout'), timeoutMs);
    socket.on('message', (data, isBinary) => this.onMessage(toBytes(data), isBinary));
    // 'close' fires once the TCP socket is gone; until then the server keeps counting it.
    socket.on('close', () => {
      this.end();
      server.forget(this);
    });
    socket.on('error', () => this.end());
    socket.on('pong', () => {
      this.alive = true;
    });
  }

  get isReady(): boolean {
    return this.state === 'ready';
  }

  get isClosed(): boolean {
    return this.state === 'closed';
  }

  close(code: number, reason: string): void {
    if (this.state === 'closed') return;
    this.socket.close(code, reason);
    this.end();
  }

  ping(): void {
    this.socket.ping();
  }

  terminate(): void {
    this.socket.terminate();
    this.end();
  }

  /** Sends inside the channel. Never throws: a message that cannot be sent closes this connection only. */
  send(message: ServerMessage): void {
    if (!this.transport || this.state === 'closed') return;
    if (this.socket.bufferedAmount > MAX_BUFFERED_BYTES) {
      this.server.options.log.warn(`disconnecting ${this.label()}: client is not reading fast enough`);
      this.close(CloseCode.protocolError, 'client too slow');
      return;
    }
    let frame: Uint8Array;
    try {
      frame = this.transport.encrypt(encodeServerMessage(message));
    } catch (error) {
      this.server.options.log.error(`could not send ${message.t} to ${this.label()}: ${String(error)}`);
      this.close(CloseCode.internalError, 'internal error');
      return;
    }
    this.socket.send(frame);
  }

  /** Tells the device inside the channel that it was revoked, then closes. */
  revoke(): void {
    this.send({ t: 'error', code: 'revoked', message: 'This device was revoked on the host.' });
    this.close(CloseCode.revoked, 'revoked');
  }

  label(): string {
    return this.device ? `${escapeUnprintable(this.device.name)} (${this.device.id})` : this.remote;
  }

  private end(): void {
    if (this.state === 'closed') return;
    const wasReady = this.state === 'ready';
    this.state = 'closed';
    clearTimeout(this.timer);
    for (const attachment of this.attachments.values()) attachment.detach();
    this.attachments.clear();
    if (wasReady) this.server.options.log.info(`disconnected ${this.label()}`);
  }

  private onMessage(bytes: Uint8Array, isBinary: boolean): void {
    if (this.state === 'closed') return;
    if (!isBinary) return this.close(CloseCode.protocolError, 'binary frames only');
    if (this.state === 'handshake') return this.onHandshake(bytes);

    let message: ClientMessage;
    try {
      message = this.decrypt(bytes);
    } catch (error) {
      if (error instanceof ProtocolError && this.state === 'ready') {
        // The frame was authentic but not a message we understand (perhaps from
        // a newer client): report it and carry on.
        this.send({ t: 'error', code: 'bad_request', message: error.message });
        return;
      }
      return this.close(CloseCode.protocolError, 'invalid frame');
    }

    if (this.state === 'hello') return this.onHello(message);
    try {
      this.dispatch(message);
    } catch (error) {
      const id = 'id' in message ? message.id : undefined;
      if (error instanceof SessionError) {
        this.send({ t: 'error', ...(id === undefined ? {} : { id }), code: error.code, message: error.message });
      } else {
        this.server.options.log.error(`request ${message.t} from ${this.label()} failed: ${String(error)}`);
        this.send({ t: 'error', ...(id === undefined ? {} : { id }), code: 'internal', message: 'Internal error.' });
      }
    }
  }

  private decrypt(bytes: Uint8Array): ClientMessage {
    let plaintext: Uint8Array;
    try {
      plaintext = this.transport!.decrypt(bytes);
    } catch (error) {
      if (error instanceof NoiseError) throw new Error('undecryptable frame');
      throw error;
    }
    return decodeClientMessage(plaintext);
  }

  private onHandshake(frame: Uint8Array): void {
    const { options } = this.server;
    let remoteStaticKey: Uint8Array;
    let payloadBytes: Uint8Array;
    try {
      ({ remoteStaticKey, payload: payloadBytes } = this.responder.readMessage1(unframeHandshake(frame)));
    } catch {
      // Wrong host key, another protocol, or garbage. Say nothing more.
      this.server.refused(`handshake from ${this.remote} failed: message 1 could not be read`);
      return this.close(CloseCode.handshakeFailed, 'handshake failed');
    }
    let payload;
    try {
      payload = decodePayload(initiatorPayloadSchema, payloadBytes);
    } catch {
      return this.close(CloseCode.protocolError, 'invalid handshake payload');
    }

    let device = options.devices.findByKey(remoteStaticKey) ?? null;
    let reject: RejectReason | null = null;
    if (payload.kind === 'pair') {
      const check = options.pairing.consume(payload.token);
      if (check === 'ok') {
        device = options.devices.add(payload.deviceName, remoteStaticKey);
        options.log.info(`paired ${escapeUnprintable(device.name)} (${device.id}) from ${this.remote}`);
        options.pairing.notifyPaired(payload.token, device);
      } else {
        reject = check === 'expired' ? 'pairing_expired' : 'pairing_invalid';
      }
    } else if (!device) {
      reject = 'unknown_device';
    }

    if (reject) {
      this.server.refused(`refused ${this.remote} (device ${fingerprint(remoteStaticKey)}): ${reject}`);
      const { message } = this.responder.writeMessage2(encodePayload(responderPayloadSchema, { ok: false, reason: reject }));
      this.socket.send(frameHandshake(message));
      return this.close(CloseCode.notAuthorized, reject);
    }

    const { message, session } = this.responder.writeMessage2(
      encodePayload(responderPayloadSchema, {
        ok: true,
        host: { name: options.hostName, id: fingerprint(options.hostKey.publicKey) },
      }),
    );
    this.device = device;
    this.transport = session;
    this.state = 'hello';
    this.socket.send(frameHandshake(message));
  }

  private onHello(message: ClientMessage): void {
    const { options } = this.server;
    if (message.t !== 'hello') return this.close(CloseCode.protocolError, 'expected hello');
    const version = negotiateVersion(message.versions);
    if (version === null) {
      this.send({ t: 'error', code: 'unsupported_version', message: 'No common protocol version.' });
      return this.close(CloseCode.unsupportedVersion, 'unsupported version');
    }
    // The device may have been revoked between message 1 and hello.
    if (!this.device || !options.devices.list().some((d) => d.id === this.device!.id)) return this.revoke();
    clearTimeout(this.timer);
    this.state = 'ready';
    this.version = version;
    this.authenticated();
    options.devices.touch(this.device.id);
    const client = `${escapeUnprintable(message.client.name)} ${escapeUnprintable(message.client.version)}`;
    options.log.info(`connected ${this.label()} from ${this.remote}, ${client}`);
    this.send({
      t: 'welcome',
      version,
      host: { name: options.hostName, version: options.hostVersion },
      presets: options.presets,
    });
  }

  private dispatch(message: ClientMessage): void {
    const { sessions, presets } = this.server.options;
    switch (message.t) {
      case 'hello':
        return this.send({ t: 'error', code: 'bad_request', message: 'Already said hello.' });
      case 'ping':
        return this.send({ t: 'pong', id: message.id });
      case 'list':
        return this.send({ t: 'sessions', id: message.id, sessions: sessions.list() });
      case 'create': {
        let command: string[];
        let title: string;
        /** What the log says: never the arguments, which may hold secrets. */
        let logged: string;
        let agent: Preset['agent'];
        if (message.preset !== undefined && message.command === undefined) {
          const preset = presets.find((p) => p.id === message.preset);
          if (!preset) {
            return this.send({ t: 'error', id: message.id, code: 'not_found', message: 'No such preset.' });
          }
          command = preset.command;
          title = preset.label;
          agent = preset.agent;
          logged = `preset ${preset.id}`;
        } else if (message.command !== undefined && message.preset === undefined) {
          command = message.command;
          title = command.join(' ');
          const program = command[0]!.split('/').at(-1)!;
          logged = `${escapeUnprintable(program)} with ${command.length - 1} argument(s)`;
        } else {
          return this.send({ t: 'error', id: message.id, code: 'bad_request', message: 'Give either preset or command.' });
        }
        const info = sessions.create({
          command,
          title,
          cols: message.cols,
          rows: message.rows,
          ...(message.cwd === undefined ? {} : { cwd: message.cwd }),
          ...(agent === undefined ? {} : { agent }),
        });
        this.server.options.log.info(`${this.label()} started session ${info.id}: ${logged}`);
        return this.send({ t: 'created', id: message.id, session: info });
      }
      case 'attach': {
        this.attachments.get(message.sessionId)?.detach();
        const streams = {
          terminal: message.streams?.includes('terminal') ?? true,
          // Version 1 clients cannot decode agent events.
          agent: this.version >= AGENT_PROTOCOL_VERSION && (message.streams?.includes('agent') ?? false),
        };
        const attachment = sessions.attach(message.sessionId, message.fromSeq, (event) => this.sendStream(event, streams), streams);
        this.attachments.set(message.sessionId, attachment);
        this.send({
          t: 'attached',
          id: message.id,
          session: attachment.info,
          replayFrom: attachment.replayFrom,
          truncated: attachment.truncated,
        });
        for (const event of attachment.replay) this.sendStream(event, streams);
        return;
      }
      case 'detach':
        this.attachments.get(message.sessionId)?.detach();
        this.attachments.delete(message.sessionId);
        return this.send({ t: 'detached', id: message.id, sessionId: message.sessionId });
      case 'kill':
        sessions.kill(message.sessionId);
        return this.send({ t: 'killed', id: message.id, sessionId: message.sessionId });
      case 'input':
        return sessions.write(message.sessionId, fromBase64(message.data));
      case 'resize':
        return sessions.resize(message.sessionId, message.cols, message.rows);
      case 'approve':
      case 'prompt':
      case 'interrupt':
      case 'push':
        if (this.version < AGENT_PROTOCOL_VERSION) {
          return this.send({ t: 'error', id: message.id, code: 'bad_request', message: `\`${message.t}\` needs protocol version 2.` });
        }
        if (message.t === 'push') return this.setPush(message);
        return void this.agentRequest(message);
    }
  }

  private setPush(message: Extract<ClientMessage, { t: 'push' }>): void {
    const { push, log } = this.server.options;
    if (!push) return this.send({ t: 'error', id: message.id, code: 'unsupported', message: 'This host does not send push notifications.' });
    push.set(this.device!.id, { token: message.token, muted: message.muted, mutedSessions: message.mutedSessions });
    log.info(`push for ${this.label()}: ${message.token ? (message.muted ? 'muted' : 'on') : 'off'}`);
    this.send({ t: 'ack', id: message.id });
  }

  /** Carries out a phone's request to a session's agent; replies `ack` once it was. */
  private async agentRequest(message: Extract<ClientMessage, { t: 'approve' | 'prompt' | 'interrupt' }>): Promise<void> {
    try {
      const driver = this.server.options.sessions.driver(message.sessionId);
      if (message.t === 'approve') await driver.approve(message.approvalId, message.choiceId);
      else if (message.t === 'prompt') await driver.prompt(message.text);
      else await driver.interrupt();
      this.send({ t: 'ack', id: message.id });
    } catch (error) {
      if (error instanceof SessionError || error instanceof AgentError) {
        this.send({ t: 'error', id: message.id, code: error.code, message: error.message });
      } else {
        this.server.options.log.error(`request ${message.t} from ${this.label()} failed: ${String(error)}`);
        this.send({ t: 'error', id: message.id, code: 'internal', message: 'Internal error.' });
      }
    }
  }

  private sendStream(event: StreamEvent, streams: { terminal: boolean; agent: boolean }): void {
    if (event.t === 'exit') this.send(event);
    else if (event.t === 'agent') {
      if (streams.agent) this.send(event);
    } else if (streams.terminal) this.send({ ...event, data: toBase64(event.data) });
  }
}

export class HostServer {
  readonly options: HostServerOptions;
  private wss: WebSocketServer | null = null;
  private readonly connections = new Set<Connection>();
  /** Sockets not (yet) authenticated, per remote address and in total, until they are gone. */
  private readonly pendingByAddress = new Map<string, number>();
  private pendingTotal = 0;
  private refusals = { windowStart: 0, logged: 0, suppressed: 0 };
  private heartbeat: ReturnType<typeof setInterval> | undefined;
  private readonly unsubscribe: () => void;

  constructor(options: HostServerOptions) {
    this.options = options;
    this.unsubscribe = options.sessions.onChange(() => {
      const sessions = options.sessions.list();
      for (const connection of this.connections) if (connection.isReady) connection.send({ t: 'sessions', sessions });
    });
  }

  /** Counts a socket as unauthenticated until the returned function runs or the socket closes. */
  private holdPending(address: string, socket: WebSocket): () => void {
    this.pendingTotal++;
    this.pendingByAddress.set(address, (this.pendingByAddress.get(address) ?? 0) + 1);
    let held = true;
    const release = () => {
      if (!held) return;
      held = false;
      this.pendingTotal--;
      const left = this.pendingByAddress.get(address)! - 1;
      if (left === 0) this.pendingByAddress.delete(address);
      else this.pendingByAddress.set(address, left);
    };
    socket.once('close', release);
    return release;
  }

  private accept(socket: WebSocket, address: string, remote: string): void {
    const maxTotal = this.options.maxPendingConnections ?? 16;
    const maxPerAddress = this.options.maxPendingPerAddress ?? 4;
    if (this.pendingTotal >= maxTotal || (this.pendingByAddress.get(address) ?? 0) >= maxPerAddress) {
      // A refused socket still counts until it is gone, so a peer that never
      // finishes the closing handshake only fills its own quota. Past a hard
      // bound, drop sockets without a closing handshake.
      if (this.pendingTotal >= maxTotal * 4) {
        socket.terminate();
      } else {
        this.holdPending(address, socket);
        socket.close(CloseCode.busy, 'busy');
      }
      this.refused(`refused ${remote}: too many unauthenticated connections`);
      return;
    }
    const authenticated = this.holdPending(address, socket);
    this.connections.add(new Connection(this, socket, remote, this.options.handshakeTimeoutMs ?? 10_000, authenticated));
  }

  /** Logs a refused or failed handshake, at most REFUSAL_LOG_LIMIT a minute. */
  refused(message: string): void {
    const now = Date.now();
    const r = this.refusals;
    if (now - r.windowStart >= REFUSAL_LOG_WINDOW_MS) {
      if (r.suppressed > 0) this.options.log.warn(`${r.suppressed} more refused connection(s) not logged`);
      this.refusals = { windowStart: now, logged: 0, suppressed: 0 };
    }
    if (this.refusals.logged < REFUSAL_LOG_LIMIT) {
      this.refusals.logged++;
      this.options.log.warn(message);
    } else {
      this.refusals.suppressed++;
    }
  }

  listen(port: number, host: string): Promise<AddressInfo> {
    return new Promise((resolve, reject) => {
      // `closeTimeout` bounds how long a closed socket waits for the peer's
      // close frame (ws 8.18+; missing from its type definitions).
      const serverOptions: ServerOptions & { closeTimeout: number } = {
        host,
        port,
        maxPayload: MAX_NOISE_MESSAGE + 1,
        perMessageDeflate: false,
        clientTracking: false,
        closeTimeout: this.options.closeTimeoutMs ?? 2000,
      };
      const wss = new WebSocketServer(serverOptions);
      this.wss = wss;
      wss.once('error', reject);
      wss.once('listening', () => {
        wss.off('error', reject);
        wss.on('error', (error) => this.options.log.error(`server error: ${error.message}`));
        resolve(wss.address() as AddressInfo);
      });
      wss.on('connection', (socket, request) => {
        const address = request.socket.remoteAddress ?? '?';
        this.accept(socket, address, `${address}:${request.socket.remotePort ?? '?'}`);
      });
      this.heartbeat = setInterval(() => {
        for (const connection of this.connections) {
          if (connection.isClosed) continue;
          if (!connection.alive) {
            connection.terminate();
            continue;
          }
          connection.alive = false;
          connection.ping();
        }
      }, this.options.heartbeatMs ?? 30_000);
      this.heartbeat.unref();
    });
  }

  /** Closes the connections of a revoked device; returns how many there were. */
  disconnectDevice(deviceId: string): number {
    let count = 0;
    for (const connection of this.connections) {
      if (!connection.isClosed && connection.device?.id === deviceId) {
        connection.revoke();
        count++;
      }
    }
    return count;
  }

  /** Whether the device has an authenticated connection open. */
  isDeviceConnected(deviceId: string): boolean {
    for (const connection of this.connections) if (connection.isReady && connection.device?.id === deviceId) return true;
    return false;
  }

  get connectionCount(): number {
    return [...this.connections].filter((c) => c.isReady).length;
  }

  forget(connection: Connection): void {
    this.connections.delete(connection);
  }

  async close(): Promise<void> {
    this.unsubscribe();
    clearInterval(this.heartbeat);
    for (const connection of this.connections) connection.close(CloseCode.goingAway, 'host shutting down');
    const wss = this.wss;
    this.wss = null;
    if (wss) await new Promise<void>((resolve) => wss.close(() => resolve()));
  }
}
