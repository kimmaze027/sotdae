// Connections to paired hosts. Each host has one HostConnection that keeps a
// SotdaeClient open while the app is in the foreground, reconnects with
// backoff, and checks liveness with pings, so the state the UI shows is the
// state of the link right now.
import { AppState, Platform } from 'react-native';
import Constants from 'expo-constants';
import {
  ConnectError,
  SotdaeClient,
  fromBase64,
  toBase64,
  type ConnectFailure,
  type KeyPair,
  type PairingOffer,
  type SessionInfo,
  type SocketLike,
} from '@sotdae/protocol';
import { getDeviceKey, isStorableHostId, loadHosts, removeHost, saveHost, type StoredHost } from './storage';

const APP_VERSION: string = Constants.expoConfig?.version ?? '0.0.0';
const CLIENT = { name: `sotdae-${Platform.OS}`, version: APP_VERSION };
/** Delay between starting attempts on successive addresses. */
const STAGGER_MS = 250;
const ATTEMPT_TIMEOUT_MS = 8_000;
const PING_INTERVAL_MS = 15_000;
const PING_TIMEOUT_MS = 8_000;
const MAX_BACKOFF_MS = 30_000;

export function deviceName(): string {
  return (Constants.deviceName ?? (Platform.OS === 'ios' ? 'iPhone' : 'Android phone')).slice(0, 64);
}

function socketUrl(address: string, port: number): string {
  // IPv6 literals need brackets, and a zone id's % must be escaped.
  const host = address.includes(':') ? `[${address.replace('%', '%25')}]` : address;
  return `ws://${host}:${port}`;
}

// Failures that say something about the host, ranked above "unreachable".
const FAILURE_RANK: Record<ConnectFailure, number> = {
  network: 0,
  timeout: 1,
  protocol: 2,
  unsupported_version: 3,
  handshake_failed: 4,
  host_auth_failed: 5,
  rejected: 6,
};

/** Failures that retrying cannot fix: the user has to act. */
export function isFatal(failure: ConnectFailure): boolean {
  return FAILURE_RANK[failure] >= FAILURE_RANK.unsupported_version;
}

/**
 * Tries every address, each started a little after the previous one, and
 * returns the first connection that completes the handshake. Late winners are
 * closed. When all fail, the most specific error wins.
 */
export function connectAny(options: {
  addresses: string[];
  port: number;
  hostPublicKey: Uint8Array;
  deviceKey: KeyPair;
  pairingToken?: Uint8Array;
}): Promise<{ client: SotdaeClient; address: string }> {
  return new Promise((resolve, reject) => {
    let done = false;
    let failed = 0;
    let best: ConnectError | null = null;
    const timers: ReturnType<typeof setTimeout>[] = [];

    options.addresses.forEach((address, index) => {
      const start = () => {
        if (done) return;
        SotdaeClient.connect({
          url: socketUrl(address, options.port),
          // React Native's WebSocket implements the subset SocketLike needs
          // (binary frames as ArrayBuffer, send of a Uint8Array).
          createSocket: (url) => new WebSocket(url) as unknown as SocketLike,
          hostPublicKey: options.hostPublicKey,
          deviceKey: options.deviceKey,
          deviceName: deviceName(),
          client: CLIENT,
          pairingToken: options.pairingToken,
          timeoutMs: ATTEMPT_TIMEOUT_MS,
          requestTimeoutMs: 15_000,
        }).then(
          (client) => {
            if (done) return client.close();
            done = true;
            for (const timer of timers) clearTimeout(timer);
            resolve({ client, address });
          },
          (error: unknown) => {
            const connectError =
              error instanceof ConnectError ? error : new ConnectError('network', String(error));
            if (!best || FAILURE_RANK[connectError.failure] > FAILURE_RANK[best.failure]) best = connectError;
            failed += 1;
            if (!done && failed === options.addresses.length) {
              done = true;
              reject(best);
            }
          },
        );
      };
      if (index === 0) start();
      else timers.push(setTimeout(start, index * STAGGER_MS));
    });
  });
}

export type ConnectionState =
  | { status: 'connecting'; attempt: number; lastError: string | null }
  | { status: 'connected'; client: SotdaeClient; address: string; rttMs: number | null }
  | { status: 'waiting'; error: string; retryAt: number }
  | { status: 'failed'; error: string; failure: ConnectFailure }
  | { status: 'paused' };

type Listener = () => void;

export class HostConnection {
  host: StoredHost;
  private state: ConnectionState = { status: 'paused' };
  private readonly listeners = new Set<Listener>();
  private sessions: SessionInfo[] | null = null;
  private readonly sessionListeners = new Set<Listener>();
  private active = false;
  private attempt = 0;
  private generation = 0;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private pingTimer: ReturnType<typeof setInterval> | null = null;
  private readonly onHostChanged: (host: StoredHost) => void;

  constructor(host: StoredHost, onHostChanged: (host: StoredHost) => void) {
    this.host = host;
    this.onHostChanged = onHostChanged;
  }

  getState = (): ConnectionState => this.state;
  getSessions = (): SessionInfo[] | null => this.sessions;

  subscribe = (listener: Listener): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  subscribeSessions = (listener: Listener): (() => void) => {
    this.sessionListeners.add(listener);
    return () => this.sessionListeners.delete(listener);
  };

  /** Connect now and stay connected until pause(). */
  resume(): void {
    if (this.active) return;
    this.active = true;
    this.attempt = 0;
    void this.connect();
  }

  /** Close the link (app in background, or host forgotten). */
  pause(): void {
    this.active = false;
    this.generation += 1;
    this.clearTimers();
    if (this.state.status === 'connected') this.state.client.close();
    this.setState({ status: 'paused' });
  }

  /** Reconnect immediately, also after a failure that needed user action. */
  retry(): void {
    this.pause();
    this.resume();
  }

  /** Takes over a client that is already connected (right after pairing). */
  adopt(client: SotdaeClient, address: string): void {
    this.active = true;
    this.generation += 1;
    this.clearTimers();
    this.onConnected(client, address, this.generation);
  }

  private async connect(): Promise<void> {
    const generation = ++this.generation;
    this.clearTimers();
    this.attempt += 1;
    const lastError = this.state.status === 'waiting' ? this.state.error : null;
    this.setState({ status: 'connecting', attempt: this.attempt, lastError });
    try {
      const { client, address } = await connectAny({
        addresses: this.host.addresses,
        port: this.host.port,
        hostPublicKey: fromBase64(this.host.hostPublicKey),
        deviceKey: await getDeviceKey(),
      });
      if (generation !== this.generation) return client.close();
      this.onConnected(client, address, generation);
    } catch (error) {
      if (generation !== this.generation) return;
      const connectError = error instanceof ConnectError ? error : new ConnectError('network', String(error));
      if (isFatal(connectError.failure)) {
        this.setState({ status: 'failed', error: connectError.message, failure: connectError.failure });
        return;
      }
      this.scheduleRetry(connectError.message, generation);
    }
  }

  private onConnected(client: SotdaeClient, address: string, generation: number): void {
    this.attempt = 0;
    if (this.host.addresses[0] !== address) {
      this.host = { ...this.host, addresses: [address, ...this.host.addresses.filter((a) => a !== address)] };
      this.onHostChanged(this.host);
    }
    if (client.host.name !== this.host.name) {
      this.host = { ...this.host, name: client.host.name };
      this.onHostChanged(this.host);
    }
    this.setState({ status: 'connected', client, address, rttMs: null });

    client.onEvent((event) => {
      if (event.t === 'sessions') this.setSessions(event.sessions);
    });
    client.onClose((info) => {
      if (generation !== this.generation) return;
      this.clearTimers();
      if (!this.active) return;
      const reason = info.error ? `Connection lost: ${info.error.message}` : `Connection lost (code ${info.code}).`;
      this.scheduleRetry(reason, generation, 0);
    });
    client.listSessions().then(
      (sessions) => {
        if (generation === this.generation) this.setSessions(sessions);
      },
      () => {},
    );
    this.pingTimer = setInterval(() => {
      const timeout = setTimeout(() => client.close(), PING_TIMEOUT_MS);
      client.ping().then(
        (rttMs) => {
          clearTimeout(timeout);
          if (generation === this.generation && this.state.status === 'connected') {
            this.setState({ ...this.state, rttMs });
          }
        },
        () => clearTimeout(timeout),
      );
    }, PING_INTERVAL_MS);
  }

  private scheduleRetry(error: string, generation: number, delayOverride?: number): void {
    const delay = delayOverride ?? Math.min(MAX_BACKOFF_MS, 1000 * 2 ** Math.min(this.attempt - 1, 5));
    this.setState({ status: 'waiting', error, retryAt: Date.now() + delay });
    this.retryTimer = setTimeout(() => {
      if (generation === this.generation && this.active) void this.connect();
    }, delay);
  }

  private clearTimers(): void {
    clearTimeout(this.retryTimer ?? undefined);
    clearInterval(this.pingTimer ?? undefined);
    this.retryTimer = null;
    this.pingTimer = null;
  }

  private setState(state: ConnectionState): void {
    this.state = state;
    for (const listener of this.listeners) listener();
  }

  private setSessions(sessions: SessionInfo[]): void {
    this.sessions = [...sessions].sort((a, b) => b.createdAt - a.createdAt);
    for (const listener of this.sessionListeners) listener();
  }
}

/** All paired hosts and their connections. */
class HostRegistry {
  private hosts: StoredHost[] = [];
  private loaded = false;
  private readonly connections = new Map<string, HostConnection>();
  private readonly listeners = new Set<Listener>();
  private foreground = AppState.currentState === 'active';
  private snapshot: { loaded: boolean; hosts: StoredHost[] } = { loaded: false, hosts: [] };

  constructor() {
    AppState.addEventListener('change', (state) => {
      const foreground = state === 'active';
      if (foreground === this.foreground) return;
      this.foreground = foreground;
      for (const connection of this.connections.values()) {
        if (foreground) connection.resume();
        else connection.pause();
      }
    });
  }

  subscribe = (listener: Listener): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  getSnapshot = () => this.snapshot;

  async load(): Promise<void> {
    if (this.loaded) return;
    this.hosts = await loadHosts();
    this.loaded = true;
    for (const host of this.hosts) this.ensureConnection(host);
    this.publish();
  }

  connection(hostId: string): HostConnection | undefined {
    return this.connections.get(hostId);
  }

  /** Pairs with the host in a scanned offer and starts using the connection. */
  async pair(offer: PairingOffer): Promise<StoredHost> {
    if (offer.expiresAt <= Date.now()) {
      throw new ConnectError('rejected', 'The pairing code expired. Run `sotdae-host pair` for a new one.');
    }
    const { client, address } = await connectAny({
      addresses: offer.addresses,
      port: offer.port,
      hostPublicKey: offer.hostPublicKey,
      deviceKey: await getDeviceKey(),
      pairingToken: offer.token,
    });
    if (!isStorableHostId(client.host.id)) {
      client.close();
      throw new ConnectError('protocol', 'The host sent an invalid id.');
    }
    const host: StoredHost = {
      id: client.host.id,
      name: client.host.name || offer.hostName,
      addresses: [address, ...offer.addresses.filter((a) => a !== address)],
      port: offer.port,
      hostPublicKey: toBase64(offer.hostPublicKey),
      pairedAt: Date.now(),
    };
    try {
      await saveHost(host);
    } catch (error) {
      client.close();
      throw error;
    }
    this.connections.get(host.id)?.pause();
    this.connections.delete(host.id);
    this.hosts = [...this.hosts.filter((h) => h.id !== host.id), host];
    const connection = this.createConnection(host);
    connection.adopt(client, address);
    if (!this.foreground) connection.pause();
    this.publish();
    return host;
  }

  /** Forgets a host on this phone. The host keeps the device until revoked there. */
  async forget(hostId: string): Promise<void> {
    await removeHost(hostId);
    this.connections.get(hostId)?.pause();
    this.connections.delete(hostId);
    this.hosts = this.hosts.filter((h) => h.id !== hostId);
    this.publish();
  }

  private ensureConnection(host: StoredHost): void {
    if (this.connections.has(host.id)) return;
    const connection = this.createConnection(host);
    if (this.foreground) connection.resume();
  }

  private createConnection(host: StoredHost): HostConnection {
    const connection = new HostConnection(host, (updated) => {
      this.hosts = this.hosts.map((h) => (h.id === updated.id ? updated : h));
      this.publish();
      saveHost(updated).catch(() => {});
    });
    this.connections.set(host.id, connection);
    return connection;
  }

  private publish(): void {
    this.snapshot = { loaded: this.loaded, hosts: this.hosts };
    for (const listener of this.listeners) listener();
  }
}

export const hosts = new HostRegistry();
