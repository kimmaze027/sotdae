// The WebSocket server: Noise IK handshake as responder, device authorization,
// version negotiation, and dispatch of client messages to the session manager.
import type { AddressInfo } from 'node:net';
import {
  CloseCode,
  IKResponder,
  NOISE_PROLOGUE,
  NoiseError,
  ProtocolError,
  decodeClientMessage,
  decodePayload,
  encodePayload,
  encodeServerMessage,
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
import { WebSocketServer, type RawData, type WebSocket } from 'ws';
import type { DeviceStore, PairedDevice } from './devices.ts';
import { fingerprint } from './keys.ts';
import type { Logger } from './log.ts';
import type { PairingTokens } from './pairing.ts';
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
  /** Time from TCP accept to a valid `hello`. Default 10 s. */
  handshakeTimeoutMs?: number;
  /** Connections allowed between accept and `hello`. Default 16. */
  maxPendingConnections?: number;
  /** Interval of WebSocket pings that detect dead connections. Default 30 s. */
  heartbeatMs?: number;
}

/** A client that cannot keep up gets disconnected rather than buffering without bound. */
const MAX_BUFFERED_BYTES = 16 * 1024 * 1024;

function toBytes(data: RawData): Uint8Array {
  if (Array.isArray(data)) return Buffer.concat(data);
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  return data;
}

class Connection {
  private state: 'handshake' | 'hello' | 'ready' | 'closed' = 'handshake';
  private readonly responder: IKResponder;
  private transport: TransportSession | null = null;
  device: PairedDevice | null = null;
  private readonly attachments = new Map<string, Attachment>();
  private readonly timer: ReturnType<typeof setTimeout>;
  alive = true;
  private readonly server: HostServer;
  private readonly socket: WebSocket;
  readonly remote: string;

  constructor(server: HostServer, socket: WebSocket, remote: string, timeoutMs: number) {
    this.server = server;
    this.socket = socket;
    this.remote = remote;
    this.responder = new IKResponder({ prologue: NOISE_PROLOGUE, staticKey: server.options.hostKey });
    this.timer = setTimeout(() => this.close(CloseCode.handshakeTimeout, 'handshake timeout'), timeoutMs);
    socket.on('message', (data, isBinary) => this.onMessage(toBytes(data), isBinary));
    socket.on('close', () => this.cleanup());
    socket.on('error', () => this.cleanup());
    socket.on('pong', () => {
      this.alive = true;
    });
  }

  get isReady(): boolean {
    return this.state === 'ready';
  }

  get isPending(): boolean {
    return this.state === 'handshake' || this.state === 'hello';
  }

  close(code: number, reason: string): void {
    if (this.state === 'closed') return;
    this.socket.close(code, reason);
    this.cleanup();
  }

  ping(): void {
    this.socket.ping();
  }

  terminate(): void {
    this.socket.terminate();
    this.cleanup();
  }

  send(message: ServerMessage): void {
    if (!this.transport || this.state === 'closed') return;
    if (this.socket.bufferedAmount > MAX_BUFFERED_BYTES) {
      this.server.options.log.warn(`disconnecting ${this.label()}: client is not reading fast enough`);
      this.close(CloseCode.protocolError, 'client too slow');
      return;
    }
    this.socket.send(this.transport.encrypt(encodeServerMessage(message)));
  }

  label(): string {
    return this.device ? `${this.device.name} (${this.device.id})` : this.remote;
  }

  private cleanup(): void {
    if (this.state === 'closed') return;
    const wasReady = this.state === 'ready';
    this.state = 'closed';
    clearTimeout(this.timer);
    for (const attachment of this.attachments.values()) attachment.detach();
    this.attachments.clear();
    this.server.forget(this);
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
      options.log.warn(`handshake from ${this.remote} failed: message 1 could not be read`);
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
        options.log.info(`paired ${device.name} (${device.id}) from ${this.remote}`);
        options.pairing.notifyPaired(payload.token, device);
      } else {
        reject = check === 'expired' ? 'pairing_expired' : 'pairing_invalid';
      }
    } else if (!device) {
      reject = 'unknown_device';
    }

    if (reject) {
      options.log.warn(`refused ${this.remote} (device ${fingerprint(remoteStaticKey)}): ${reject}`);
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
    if (!this.device || !options.devices.list().some((d) => d.id === this.device!.id)) {
      return this.close(CloseCode.revoked, 'revoked');
    }
    clearTimeout(this.timer);
    this.state = 'ready';
    options.devices.touch(this.device.id);
    options.log.info(`connected ${this.label()} from ${this.remote}, ${message.client.name} ${message.client.version}`);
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
        if (message.preset !== undefined && message.command === undefined) {
          const preset = presets.find((p) => p.id === message.preset);
          if (!preset) {
            return this.send({ t: 'error', id: message.id, code: 'not_found', message: 'No such preset.' });
          }
          command = preset.command;
          title = preset.label;
        } else if (message.command !== undefined && message.preset === undefined) {
          command = message.command;
          title = command.join(' ').slice(0, 256);
        } else {
          return this.send({ t: 'error', id: message.id, code: 'bad_request', message: 'Give either preset or command.' });
        }
        const info = sessions.create({
          command,
          title,
          cols: message.cols,
          rows: message.rows,
          ...(message.cwd === undefined ? {} : { cwd: message.cwd }),
        });
        this.server.options.log.info(`${this.label()} started session ${info.id}: ${title}`);
        return this.send({ t: 'created', id: message.id, session: info });
      }
      case 'attach': {
        this.attachments.get(message.sessionId)?.detach();
        const attachment = sessions.attach(message.sessionId, message.fromSeq, (event) => this.sendStream(event));
        this.attachments.set(message.sessionId, attachment);
        this.send({
          t: 'attached',
          id: message.id,
          session: attachment.info,
          replayFrom: attachment.replayFrom,
          truncated: attachment.truncated,
        });
        for (const event of attachment.replay) this.sendStream(event);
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
    }
  }

  private sendStream(event: StreamEvent): void {
    if (event.t === 'output') this.send({ ...event, data: toBase64(event.data) });
    else this.send(event);
  }
}

export class HostServer {
  readonly options: HostServerOptions;
  private wss: WebSocketServer | null = null;
  private readonly connections = new Set<Connection>();
  private heartbeat: ReturnType<typeof setInterval> | undefined;
  private readonly unsubscribe: () => void;

  constructor(options: HostServerOptions) {
    this.options = options;
    this.unsubscribe = options.sessions.onChange(() => {
      const sessions = options.sessions.list();
      for (const connection of this.connections) if (connection.isReady) connection.send({ t: 'sessions', sessions });
    });
  }

  listen(port: number, host: string): Promise<AddressInfo> {
    return new Promise((resolve, reject) => {
      const wss = new WebSocketServer({
        host,
        port,
        maxPayload: MAX_NOISE_MESSAGE + 1,
        perMessageDeflate: false,
        clientTracking: false,
      });
      this.wss = wss;
      wss.once('error', reject);
      wss.once('listening', () => {
        wss.off('error', reject);
        wss.on('error', (error) => this.options.log.error(`server error: ${error.message}`));
        resolve(wss.address() as AddressInfo);
      });
      wss.on('connection', (socket, request) => {
        const remote = `${request.socket.remoteAddress ?? '?'}:${request.socket.remotePort ?? '?'}`;
        const pending = [...this.connections].filter((c) => c.isPending).length;
        if (pending >= (this.options.maxPendingConnections ?? 16)) {
          socket.close(CloseCode.busy, 'busy');
          return;
        }
        this.connections.add(new Connection(this, socket, remote, this.options.handshakeTimeoutMs ?? 10_000));
      });
      this.heartbeat = setInterval(() => {
        for (const connection of this.connections) {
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
      if (connection.device?.id === deviceId) {
        connection.close(CloseCode.revoked, 'revoked');
        count++;
      }
    }
    return count;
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
