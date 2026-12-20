// Wires the host together: state, keys, sessions, WebSocket server, and the
// control socket used by `sotdae-host pair` and `devices revoke`.
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import type { Server } from 'node:net';
import { encodePairingUri, escapeUnprintable, fingerprint, type Preset } from '@sotdae/protocol';
import type { AgentAdapter } from './agents/adapter.ts';
import { ClaudeAdapter } from './agents/claude.ts';
import { CodexAdapter } from './agents/codex.ts';
import { assertNoDaemon, listenControl, type ControlHandler } from './control.ts';
import { DeviceStore } from './devices.ts';
import { loadOrCreateHostKey } from './keys.ts';
import type { Logger } from './log.ts';
import { displayHostName, lanAddresses } from './network.ts';
import { DEFAULT_PAIRING_TTL_MS, PairingTokens } from './pairing.ts';
import { defaultShell, detectPresets, loginShellPath, mergePaths } from './presets.ts';
import { ExpoPushSender, Notifier, PushStore, type PushSender } from './push.ts';
import { HostServer } from './server.ts';
import { SessionManager, sessionEnv, type AgentSetup, type SpawnPty } from './sessions.ts';
import { ensureStateDir, paths } from './state.ts';

const packageJson: { version: string } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
export const HOST_VERSION = packageJson.version;

export const DEFAULT_PORT = 7310;
const MAX_PAIRING_TTL_MS = 60 * 60_000;

export interface DaemonOptions {
  stateDir: string;
  port: number;
  /** Address to listen on; all interfaces by default. */
  listen: string;
  log: Logger;
  /** Name shown on the phone; printable, 1-64 characters. Default: the computer's name. */
  hostName?: string;
  /** Preset ids to offer (`shell`, `bash`, `claude`, `codex`); all that are installed by default. */
  presetIds?: string[];
  /** Let a phone answer Claude Code's permission requests; see docs/adapters.md. */
  claudePhoneApprovals?: boolean;
  /** Test seams. */
  spawn?: SpawnPty;
  addresses?: () => string[];
  presetsPath?: string;
  agents?: AgentAdapter[];
  pushSender?: PushSender;
  pushDelayMs?: number;
}

export interface Daemon {
  port: number;
  hostId: string;
  close(): Promise<void>;
}

export async function startDaemon(options: DaemonOptions): Promise<Daemon> {
  const { log } = options;
  ensureStateDir(options.stateDir);
  const files = paths(options.stateDir);
  await assertNoDaemon(files.controlSocket);
  const hostKey = loadOrCreateHostKey(files.hostKey, log.warn);
  const hostId = fingerprint(hostKey.publicKey);
  const hostName = options.hostName ?? displayHostName();
  const devices = new DeviceStore(files.devices);
  const pairing = new PairingTokens();

  const shell = defaultShell();
  const path = options.presetsPath ?? mergePaths(process.env.PATH, await loginShellPath(shell));
  const env = sessionEnv(process.env, path);
  // The state directory is private to the user, so only they can reach the sockets in it.
  const adapters = options.agents ?? [
    new ClaudeAdapter({ phoneApprovals: options.claudePhoneApprovals === true }),
    new CodexAdapter(options.stateDir),
  ];
  const wanted = options.presetIds;
  const presets = detectPresets(shell, path, adapters).filter((p) => !wanted || wanted.includes(p.id));
  const agents = await setUpAgents(adapters, presets, env, log);
  const sessions = new SessionManager({
    defaultCwd: homedir(),
    env,
    log,
    agents,
    ...(options.spawn ? { spawn: options.spawn } : {}),
  });
  const push = new PushStore(files.push, log);
  const server = new HostServer({
    hostKey,
    hostName,
    hostVersion: HOST_VERSION,
    devices,
    pairing,
    sessions,
    presets,
    log,
    push,
  });
  const notifier = new Notifier({
    hostId,
    store: push,
    sender: options.pushSender ?? new ExpoPushSender(),
    pairedDevices: () => new Set(devices.list().map((d) => d.id)),
    isConnected: (deviceId) => server.isDeviceConnected(deviceId),
    log,
    ...(options.pushDelayMs === undefined ? {} : { delayMs: options.pushDelayMs }),
  });
  const stopNotifier = sessions.onAgentEvent((sessionId, event) => notifier.onAgentEvent(sessionId, event));
  const address = await server.listen(options.port, options.listen);
  const addresses = options.addresses ?? lanAddresses;

  const handler: ControlHandler = (request, reply, onDisconnect) => {
    switch (request.op) {
      case 'status':
        return reply({
          ok: true,
          status: {
            pid: process.pid,
            hostName,
            hostId,
            version: HOST_VERSION,
            port: address.port,
            addresses: addresses(),
            sessions: sessions.list().length,
            connections: server.connectionCount,
          },
        });
      case 'revoke': {
        let removed;
        try {
          removed = devices.revoke(request.device);
        } catch (error) {
          return reply({ ok: false, error: (error as Error).message });
        }
        if (!removed) return reply({ ok: false, error: `No paired device matches "${request.device}".` });
        const disconnected = server.disconnectDevice(removed.id);
        push.remove(removed.id);
        log.info(`revoked ${escapeUnprintable(removed.name)} (${removed.id}); closed ${disconnected} connection(s)`);
        return reply({ ok: true, revoked: { id: removed.id, name: removed.name }, disconnected });
      }
      case 'pair': {
        const ttl = Math.min(Math.max(request.ttlMs ?? DEFAULT_PAIRING_TTL_MS, 10_000), MAX_PAIRING_TTL_MS);
        const offerAddresses = request.addresses?.length ? request.addresses : addresses();
        if (offerAddresses.length === 0) {
          return reply({ ok: false, error: 'No LAN address found. Connect to a network or pass --address.' });
        }
        const issued = pairing.issue(ttl, (device) => {
          clearTimeout(expiry);
          reply({ event: 'paired', device: { id: device.id, name: device.name } });
        });
        const expiry = setTimeout(() => reply({ event: 'expired' }), ttl);
        // Closing the `pair` command withdraws its code.
        onDisconnect(() => {
          clearTimeout(expiry);
          pairing.cancel(issued.token);
        });
        log.info(`issued a pairing code valid for ${Math.round(ttl / 1000)} s`);
        return reply({
          ok: true,
          pairing: {
            uri: encodePairingUri({
              hostName,
              addresses: offerAddresses,
              port: address.port,
              hostPublicKey: hostKey.publicKey,
              token: issued.token,
              expiresAt: issued.expiresAt,
            }),
            hostName,
            hostId,
            addresses: offerAddresses,
            port: address.port,
            expiresAt: issued.expiresAt,
          },
        });
      }
      default:
        return reply({ ok: false, error: 'unknown request' });
    }
  };
  let control: Server;
  try {
    control = await listenControl(files.controlSocket, handler);
  } catch (error) {
    stopNotifier();
    await notifier.close();
    await server.close();
    await closeAgents(agents);
    throw error;
  }

  log.info(`sotdae-host ${HOST_VERSION} listening on ${options.listen}:${address.port}`);
  log.info(`host ${hostName} (${hostId}); presets: ${presets.map((p) => p.id).join(', ')}`);

  return {
    port: address.port,
    hostId,
    close: async () => {
      control.close();
      stopNotifier();
      await notifier.close();
      await server.close();
      await sessions.shutdown();
      await closeAgents(agents);
    },
  };
}

/**
 * Checks each agent CLI that is offered as a preset and starts the adapters
 * that can run. A CLI that fails its check still runs as a plain terminal.
 */
async function setUpAgents(adapters: readonly AgentAdapter[], presets: readonly Preset[], env: Record<string, string>, log: Logger): Promise<AgentSetup[]> {
  const offered = adapters.flatMap((adapter) => {
    const executable = presets.find((p) => p.agent === adapter.kind)?.command[0];
    return executable ? [{ adapter, executable }] : [];
  });
  return Promise.all(
    offered.map(async ({ adapter, executable }): Promise<AgentSetup> => {
      const probe = await adapter.probe(executable, env);
      if (probe.problem) {
        log.warn(`${adapter.label}: ${probe.problem} Its sessions run as plain terminals.`);
        return { adapter, probe };
      }
      try {
        await adapter.start?.();
      } catch (error) {
        const problem = `Could not start the ${adapter.label} integration: ${(error as Error).message}`;
        log.warn(problem);
        return { adapter, probe: { version: probe.version, problem } };
      }
      log.info(`${adapter.label} ${probe.version}: structured events on`);
      return { adapter, probe };
    }),
  );
}

async function closeAgents(agents: readonly AgentSetup[]): Promise<void> {
  await Promise.all(agents.map(({ adapter, probe }) => (probe.problem ? undefined : adapter.close?.())));
}
