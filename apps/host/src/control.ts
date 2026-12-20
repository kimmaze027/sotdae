// Local control channel between `sotdae-host` commands and the running daemon:
// newline-delimited JSON over a Unix socket inside the 0700 state directory
// (a named pipe on Windows). Only the host user can reach it.
import { existsSync, unlinkSync, chmodSync } from 'node:fs';
import { createConnection, createServer, type Server, type Socket } from 'node:net';
import { z } from 'zod';

const controlRequestSchema = z.discriminatedUnion('op', [
  z.object({
    op: z.literal('pair'),
    ttlMs: z.number().int().positive().optional(),
    addresses: z.array(z.string().regex(/^[A-Za-z0-9.:%-]{1,253}$/)).max(8).optional(),
  }),
  z.object({ op: z.literal('status') }),
  /** Removes a paired device and closes its connections, in the daemon. */
  z.object({ op: z.literal('revoke'), device: z.string().max(64) }),
]);

export type ControlRequest = z.infer<typeof controlRequestSchema>;

export interface PairingInfo {
  uri: string;
  hostName: string;
  hostId: string;
  addresses: string[];
  port: number;
  expiresAt: number;
}

export interface DaemonStatus {
  pid: number;
  hostName: string;
  hostId: string;
  version: string;
  port: number;
  addresses: string[];
  sessions: number;
  connections: number;
}

export type ControlMessage =
  | { ok: true; pairing: PairingInfo }
  | { ok: true; status: DaemonStatus }
  | { ok: true; revoked: { id: string; name: string }; disconnected: number }
  | { ok: false; error: string }
  | { event: 'paired'; device: { id: string; name: string } }
  | { event: 'expired' };

export type ControlHandler = (
  request: ControlRequest,
  reply: (message: ControlMessage) => void,
  onDisconnect: (cleanup: () => void) => void,
) => void;

function lines(socket: Socket, onLine: (line: string) => void): void {
  let buffered = '';
  socket.setEncoding('utf8');
  socket.on('data', (chunk: string) => {
    buffered += chunk;
    if (buffered.length > 64 * 1024) return socket.destroy();
    let newline: number;
    while ((newline = buffered.indexOf('\n')) >= 0) {
      const line = buffered.slice(0, newline);
      buffered = buffered.slice(newline + 1);
      if (line.trim()) onLine(line);
    }
  });
}

/** True when a daemon answers on the control socket. */
export function controlAlive(path: string): Promise<boolean> {
  return new Promise((resolve) => {
    const probe = createConnection(path);
    probe.once('connect', () => {
      probe.destroy();
      resolve(true);
    });
    probe.once('error', () => resolve(false));
  });
}

const ALREADY_RUNNING = 'Another sotdae-host daemon is already running with this state directory.';

/** Fails when another daemon already answers on the socket. */
export async function listenControl(path: string, handler: ControlHandler): Promise<Server> {
  if (process.platform !== 'win32' && existsSync(path)) {
    if (await controlAlive(path)) throw new Error(ALREADY_RUNNING);
    unlinkSync(path); // Stale socket from a daemon that did not shut down cleanly.
  }
  const server = createServer((socket) => {
    const cleanups: (() => void)[] = [];
    socket.on('close', () => cleanups.forEach((cleanup) => cleanup()));
    socket.on('error', () => {});
    lines(socket, (line) => {
      const reply = (message: ControlMessage) => {
        if (!socket.destroyed) socket.write(`${JSON.stringify(message)}\n`);
      };
      let parsed;
      try {
        parsed = controlRequestSchema.safeParse(JSON.parse(line));
      } catch {
        parsed = null;
      }
      if (!parsed?.success) return reply({ ok: false, error: 'invalid request' });
      handler(parsed.data, reply, (cleanup) => cleanups.push(cleanup));
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(path, () => {
      server.off('error', reject);
      resolve();
    });
  });
  if (process.platform !== 'win32') chmodSync(path, 0o600);
  return server;
}

/** Fails early, before the daemon opens its LAN port, when another daemon runs. */
export async function assertNoDaemon(path: string): Promise<void> {
  if (await controlAlive(path)) throw new Error(ALREADY_RUNNING);
}

export class DaemonNotRunningError extends Error {
  override name = 'DaemonNotRunningError';
}

/**
 * Sends one request and calls `onMessage` for every message the daemon sends
 * back until `onMessage` returns true or the daemon hangs up.
 */
export function controlRequest(
  path: string,
  request: ControlRequest,
  onMessage: (message: ControlMessage) => boolean,
): { done: Promise<void>; cancel: () => void } {
  const socket = createConnection(path);
  const done = new Promise<void>((resolve, reject) => {
    socket.once('connect', () => socket.write(`${JSON.stringify(request)}\n`));
    socket.once('error', (error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT' || error.code === 'ECONNREFUSED') {
        reject(new DaemonNotRunningError('The sotdae-host daemon is not running. Start it with `sotdae-host start`.'));
      } else {
        reject(error);
      }
    });
    socket.once('close', () => resolve());
    lines(socket, (line) => {
      // The daemon is this same program, running as the same user.
      const message: ControlMessage = JSON.parse(line);
      if (onMessage(message)) socket.end();
    });
  });
  return { done, cancel: () => socket.destroy() };
}
