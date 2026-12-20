// Connections to paired hosts. Each host has one HostConnection that keeps a
// SotdaeClient open while the app is in the foreground, reconnects with
// backoff, and checks liveness with pings, so the state the UI shows is the
// state of the link right now.
import { AppState, Platform } from 'react-native';
import Constants from 'expo-constants';
import {
  ConnectError,
  SotdaeClient,
  cleanName,
  fromBase64,
  toBase64,
  type ConnectFailure,
  type KeyPair,
  type PairingOffer,
  type SessionInfo,
  type SocketLike,
} from '@sotdae/protocol';
import { conflictingHost, isFatal, moreSpecific, verifiedHostId } from './hostPolicy';
import { pushNotifications, setPairedHostCheck, stopPush } from './notifications';
import {
  getDeviceKey,
  loadForgottenHosts,
  loadHosts,
  removeHost,
  saveForgottenHosts,
  saveHost,
  type StoredHost,
} from './storage';

const APP_VERSION: string = Constants.expoConfig?.version ?? '0.0.0';
const CLIENT = { name: `sotdae-${Platform.OS}`, version: APP_VERSION };
/** Delay between starting attempts on successive addresses. */
const STAGGER_MS = 250;
const ATTEMPT_TIMEOUT_MS = 8_000;
const PING_INTERVAL_MS = 15_000;
const PING_TIMEOUT_MS = 8_000;
const MAX_BACKOFF_MS = 30_000;

export function deviceName(): string {
  // The protocol accepts printable names only; the system name could hold anything.
  return cleanName(Constants.deviceName ?? '', 64, Platform.OS === 'ios' ? 'iPhone' : 'Android phone');
}

function socketUrl(address: string, port: number): string {
  // IPv6 literals need brackets, and a zone id's % must be escaped.
  const host = address.includes(':') ? `[${address.replace('%', '%25')}]` : address;
  return `ws://${host}:${port}`;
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
            best = moreSpecific(best, connectError);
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
      if (isFatal(connectError)) {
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
    pushNotifications.connected(this.host.id, client);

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
    pushNotifications.sessionsChanged(
      this.host.id,
      sessions.map((s) => s.id),
    );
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
  /** Forgotten hosts that were out of reach, still to be told to stop pushing. */
  private forgotten: StoredHost[] = [];
  private stopping: Promise<void> | null = null;

  constructor() {
    setPairedHostCheck((hostId) => this.hosts.some((h) => h.id === hostId));
    AppState.addEventListener('change', (state) => {
      const foreground = state === 'active';
      if (foreground === this.foreground) return;
      this.foreground = foreground;
      for (const connection of this.connections.values()) {
        if (foreground) connection.resume();
        else connection.pause();
      }
      if (foreground) void this.stopForgottenPushes();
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
    this.forgotten = await loadForgottenHosts();
    this.loaded = true;
    for (const host of this.hosts) this.ensureConnection(host);
    this.publish();
    void this.stopForgottenPushes();
  }

  connection(hostId: string): HostConnection | undefined {
    return this.connections.get(hostId);
  }

  /** A paired host that pairing with `offer` would shadow; see hostPolicy. */
  conflictFor(offer: PairingOffer): StoredHost | undefined {
    return conflictingHost(this.hosts, offer);
  }

  /**
   * Pairs with the host in a scanned offer and starts using the connection.
   * Expiry is the host's call: the phone's clock may differ from the host's.
   */
  async pair(offer: PairingOffer): Promise<StoredHost> {
    const { client, address } = await connectAny({
      addresses: offer.addresses,
      port: offer.port,
      hostPublicKey: offer.hostPublicKey,
      deviceKey: await getDeviceKey(),
      pairingToken: offer.token,
    });
    let id: string;
    try {
      id = verifiedHostId(offer.hostPublicKey, client.host.id);
    } catch (error) {
      client.close();
      throw error;
    }
    const host: StoredHost = {
      id,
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
    if (this.forgotten.some((h) => h.id === host.id)) await this.setForgotten(this.forgotten.filter((h) => h.id !== host.id));
    const connection = this.createConnection(host);
    connection.adopt(client, address);
    if (!this.foreground) connection.pause();
    this.publish();
    return host;
  }

  /**
   * Forgets a host on this phone. The host keeps the device until revoked
   * there, but is told to stop pushing to it: now if it is connected, else
   * the next time the app reaches it.
   */
  async forget(hostId: string): Promise<void> {
    const host = this.hosts.find((h) => h.id === hostId);
    const told = await pushNotifications.forgetHost(hostId);
    if (!told && host) await this.setForgotten([...this.forgotten.filter((h) => h.id !== hostId), host]);
    await removeHost(hostId);
    this.connections.get(hostId)?.pause();
    this.connections.delete(hostId);
    this.hosts = this.hosts.filter((h) => h.id !== hostId);
    this.publish();
  }

  /** Tells each forgotten host that can be reached to stop pushing to this phone. */
  private stopForgottenPushes(): Promise<void> {
    this.stopping ??= (async () => {
      const deviceKey = await getDeviceKey();
      for (const host of this.forgotten) {
        let done: boolean;
        try {
          const { client } = await connectAny({
            addresses: host.addresses,
            port: host.port,
            hostPublicKey: fromBase64(host.hostPublicKey),
            deviceKey,
          });
          done = await stopPush(client);
          client.close();
        } catch (error) {
          // A host that no longer knows this phone (revoked) keeps no token for it.
          done = error instanceof ConnectError && isFatal(error);
        }
        if (done) await this.setForgotten(this.forgotten.filter((h) => h.id !== host.id));
      }
    })().finally(() => {
      this.stopping = null;
    });
    return this.stopping;
  }

  private async setForgotten(hosts: StoredHost[]): Promise<void> {
    this.forgotten = hosts;
    await saveForgottenHosts(hosts);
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
