import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SotdaeClient, generateKeyPair, type ClientEvent, type KeyPair, type SocketLike } from '@sotdae/protocol';
import type { AgentAdapter, AgentHost, AgentLaunch, LaunchOptions, ProbeResult } from '../src/agents/adapter.ts';
import { Approvals } from '../src/agents/approvals.ts';
import { DeviceStore } from '../src/devices.ts';
import { silentLogger } from '../src/log.ts';
import { PairingTokens } from '../src/pairing.ts';
import type { PushStore } from '../src/push.ts';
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

/**
 * An agent adapter for tests: the "agent" is `/bin/cat`, the test emits its
 * events through `hosts`, and phone requests are recorded in `requests`.
 */
export class FakeAdapter implements AgentAdapter {
  readonly kind = 'claude' as const;
  readonly label = 'Fake agent';
  readonly executable = 'cat';
  readonly hosts: AgentHost[] = [];
  readonly approvals: Approvals[] = [];
  readonly requests: string[] = [];

  async probe(): Promise<ProbeResult> {
    return { version: '1.0.0' };
  }

  launch(options: LaunchOptions): AgentLaunch {
    const { host } = options;
    const approvals = new Approvals(host);
    this.hosts.push(host);
    this.approvals.push(approvals);
    // The session exists once launch has returned.
    setImmediate(() => host.setState('ready'));
    return {
      command: [options.executable],
      env: {},
      driver: {
        prompt: async (text) => {
          this.requests.push(`prompt ${text}`);
          host.writeTerminal(`${text}\r`);
        },
        interrupt: async () => {
          this.requests.push('interrupt');
        },
        approve: async (id, choice) => {
          approvals.answer(id, choice);
          this.requests.push(`approve ${id} ${choice}`);
        },
        close: () => approvals.settleAll('agent'),
      },
    };
  }
}

export async function startTestHost(
  options: { now?: () => number; server?: ServerLimits; agent?: AgentAdapter; push?: (stateDir: string) => PushStore } = {},
): Promise<TestHost> {
  const { dir, remove } = tempDir();
  ensureStateDir(dir);
  const hostKey = generateKeyPair();
  const devices = new DeviceStore(paths(dir).devices);
  const pairing = new PairingTokens(options.now);
  const sessions = new SessionManager({
    defaultCwd: dir,
    killGraceMs: 500,
    ...(options.agent ? { agents: [{ adapter: options.agent, probe: { version: '1.0.0' } }] } : {}),
  });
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
      ...(options.agent ? [{ id: 'agent', label: options.agent.label, command: ['/bin/cat'], agent: options.agent.kind }] : []),
    ],
    log: silentLogger,
    handshakeTimeoutMs: 2000,
    ...(options.push ? { push: options.push(dir) } : {}),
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
