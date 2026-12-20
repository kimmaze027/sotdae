import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SotdaeClient, generateKeyPair, type ClientEvent, type KeyPair, type SocketLike } from '@sotdae/protocol';
import { DeviceStore } from '../src/devices.ts';
import { silentLogger } from '../src/log.ts';
import { PairingTokens } from '../src/pairing.ts';
import { HostServer, type HostServerOptions } from '../src/server.ts';
import { SessionManager } from '../src/sessions.ts';
import { ensureStateDir, paths } from '../src/state.ts';

export function tempDir(): { dir: string; remove: () => void } {
  const dir = mkdtempSync(join(tmpdir(), 'sotdae-test-'));
  return { dir, remove: () => rmSync(dir, { recursive: true, force: true }) };
}

// Node's global WebSocket implements the WHATWG API the client expects.
export const createSocket = (url: string): SocketLike => new WebSocket(url) as unknown as SocketLike;

export interface TestHost {
  url: string;
  hostKey: KeyPair;
  devices: DeviceStore;
  pairing: PairingTokens;
  sessions: SessionManager;
  server: HostServer;
  close: () => Promise<void>;
}

type ServerLimits = Pick<HostServerOptions, 'maxPendingConnections' | 'maxPendingPerAddress' | 'closeTimeoutMs' | 'handshakeTimeoutMs'>;

export async function startTestHost(options: { now?: () => number; server?: ServerLimits } = {}): Promise<TestHost> {
  const { dir, remove } = tempDir();
  ensureStateDir(dir);
  const hostKey = generateKeyPair();
  const devices = new DeviceStore(paths(dir).devices);
  const pairing = new PairingTokens(options.now);
  const sessions = new SessionManager({ defaultCwd: dir, killGraceMs: 500 });
  const server = new HostServer({
    hostKey,
    hostName: 'test-host',
    hostVersion: '0.0.0-test',
    devices,
    pairing,
    sessions,
    presets: [
      { id: 'cat', label: 'cat', command: ['/bin/cat'] },
      { id: 'sh', label: 'sh', command: ['/bin/sh'] },
    ],
    log: silentLogger,
    handshakeTimeoutMs: 2000,
    ...options.server,
  });
  const address = await server.listen(0, '127.0.0.1');
  return {
    url: `ws://127.0.0.1:${address.port}/`,
    hostKey,
    devices,
    pairing,
    sessions,
    server,
    close: async () => {
      await server.close();
      await sessions.shutdown();
      remove();
    },
  };
}

export function connect(
  host: TestHost,
  options: { deviceKey?: KeyPair; token?: Uint8Array; hostPublicKey?: Uint8Array; deviceName?: string; versions?: number[] } = {},
): Promise<SotdaeClient> {
  return SotdaeClient.connect({
    url: host.url,
    createSocket,
    hostPublicKey: options.hostPublicKey ?? host.hostKey.publicKey,
    deviceKey: options.deviceKey ?? generateKeyPair(),
    deviceName: options.deviceName ?? 'test phone',
    client: { name: 'test', version: '0' },
    ...(options.token ? { pairingToken: options.token } : {}),
    ...(options.versions ? { versions: options.versions } : {}),
    timeoutMs: 3000,
  });
}

/** Collects output of one session as text until `predicate` matches. */
export function waitForOutput(client: SotdaeClient, sessionId: string, predicate: (text: string) => boolean, timeoutMs = 5000): Promise<{ text: string; events: ClientEvent[] }> {
  return new Promise((resolve, reject) => {
    let text = '';
    const events: ClientEvent[] = [];
    const timer = setTimeout(() => {
      off();
      reject(new Error(`timed out waiting for output; got ${JSON.stringify(text)}`));
    }, timeoutMs);
    const off = client.onEvent((event) => {
      if (event.t === 'sessions' || event.sessionId !== sessionId) return;
      events.push(event);
      if (event.t === 'output') text += Buffer.from(event.data, 'base64').toString('utf8');
      if (predicate(text) || event.t === 'exit') {
        clearTimeout(timer);
        off();
        resolve({ text, events });
      }
    });
  });
}
