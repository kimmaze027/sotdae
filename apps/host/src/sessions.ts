// Terminal sessions: one pseudo-terminal per session, kept alive whether or
// not a phone is attached. Each session numbers its stream messages (output
// and exit) from 1 and keeps the most recent ones in a bounded buffer so a
// client can attach later and replay from a sequence number.
import { randomBytes } from 'node:crypto';
import { accessSync, chmodSync, constants, existsSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { MAX_DATA_BYTES, type SessionInfo } from '@sotdae/protocol';
import { spawn as spawnNodePty } from 'node-pty';
import { findExecutable } from './presets.ts';

export interface PtyProcess {
  readonly pid: number;
  onData(listener: (data: Uint8Array) => void): void;
  onExit(listener: (exit: { exitCode: number; signal?: number }) => void): void;
  write(data: Uint8Array): void;
  resize(cols: number, rows: number): void;
  kill(signal: NodeJS.Signals): void;
}

export interface SpawnOptions {
  cwd: string;
  env: Record<string, string>;
  cols: number;
  rows: number;
}

export type SpawnPty = (command: readonly string[], options: SpawnOptions) => PtyProcess;

/** A stream message before encoding: raw bytes instead of base64. */
export type StreamEvent =
  | { t: 'output'; sessionId: string; seq: number; data: Uint8Array }
  | { t: 'exit'; sessionId: string; seq: number; exitCode: number | null; signal: number | null };

export class SessionError extends Error {
  override name = 'SessionError';
  readonly code: 'not_found' | 'spawn_failed' | 'limit';

  constructor(code: 'not_found' | 'spawn_failed' | 'limit', message: string) {
    super(message);
    this.code = code;
  }
}

/**
 * node-pty's macOS prebuilt `spawn-helper` can lose its executable bit when a
 * package manager unpacks it, which makes every spawn fail with
 * "posix_spawnp failed". Restore the bit once before the first spawn.
 */
function ensureSpawnHelperExecutable(): void {
  if (process.platform === 'win32') return;
  const root = dirname(createRequire(import.meta.url).resolve('node-pty/package.json'));
  for (const helper of [
    join(root, 'build', 'Release', 'spawn-helper'),
    join(root, 'prebuilds', `${process.platform}-${process.arch}`, 'spawn-helper'),
  ]) {
    if (!existsSync(helper)) continue;
    try {
      accessSync(helper, constants.X_OK);
    } catch {
      chmodSync(helper, 0o755);
    }
  }
}

let helperChecked = false;

export const spawnPty: SpawnPty = (command, options) => {
  if (!helperChecked) {
    ensureSpawnHelperExecutable();
    helperChecked = true;
  }
  const [file, ...args] = command;
  const pty = spawnNodePty(file!, args, {
    name: 'xterm-256color',
    cols: options.cols,
    rows: options.rows,
    cwd: options.cwd,
    env: options.env,
    // Raw bytes: a UTF-8 sequence split across reads must reach the phone intact.
    encoding: null,
  });
  return {
    pid: pty.pid,
    onData: (listener) => {
      // With `encoding: null` node-pty emits Buffers, despite its typings.
      pty.onData((data: string | Buffer) => listener(typeof data === 'string' ? Buffer.from(data) : data));
    },
    onExit: (listener) => {
      pty.onExit(listener);
    },
    write: (data) => pty.write(Buffer.from(data.buffer, data.byteOffset, data.byteLength)),
    resize: (cols, rows) => pty.resize(cols, rows),
    kill: (signal) => {
      // Signal the whole process group so the shell's children go too.
      try {
        process.kill(-pty.pid, signal);
      } catch {
        pty.kill(signal);
      }
    },
  };
};

export interface SessionManagerOptions {
  spawn?: SpawnPty;
  env?: Record<string, string>;
  defaultCwd: string;
  /** Output bytes kept per session for replay. */
  bufferBytes?: number;
  maxSessions?: number;
  /** Time between SIGHUP and SIGKILL on kill. */
  killGraceMs?: number;
}

export const DEFAULT_BUFFER_BYTES = 256 * 1024;

type Listener = (event: StreamEvent) => void;

class Session {
  readonly id: string;
  readonly title: string;
  readonly command: string[];
  readonly cwd: string;
  readonly createdAt = Date.now();
  cols: number;
  rows: number;
  state: 'running' | 'exited' = 'running';
  exitCode: number | null = null;
  lastSeq = 0;
  readonly pty: PtyProcess;
  readonly listeners = new Set<Listener>();
  readonly buffer: StreamEvent[] = [];
  private bufferedBytes = 0;
  private readonly bufferLimit: number;
  killTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(init: { id: string; title: string; command: string[]; cwd: string; cols: number; rows: number; pty: PtyProcess; bufferLimit: number }) {
    this.id = init.id;
    this.title = init.title;
    this.command = init.command;
    this.cwd = init.cwd;
    this.cols = init.cols;
    this.rows = init.rows;
    this.pty = init.pty;
    this.bufferLimit = init.bufferLimit;
  }

  info(): SessionInfo {
    return {
      id: this.id,
      title: this.title,
      command: this.command,
      cwd: this.cwd,
      createdAt: this.createdAt,
      cols: this.cols,
      rows: this.rows,
      state: this.state,
      exitCode: this.exitCode,
      lastSeq: this.lastSeq,
    };
  }

  emit(event: StreamEvent): void {
    this.buffer.push(event);
    if (event.t === 'output') this.bufferedBytes += event.data.length;
    // Keep at least the newest event, even if it alone exceeds the limit.
    while (this.bufferedBytes > this.bufferLimit && this.buffer.length > 1) {
      const dropped = this.buffer.shift()!;
      if (dropped.t === 'output') this.bufferedBytes -= dropped.data.length;
    }
    for (const listener of this.listeners) listener(event);
  }
}

export interface Attachment {
  info: SessionInfo;
  /** First sequence number in `replay` (or the next live one when it is empty). */
  replayFrom: number;
  truncated: boolean;
  replay: StreamEvent[];
  detach: () => void;
}

export class SessionManager {
  private readonly sessions = new Map<string, Session>();
  private readonly changeListeners = new Set<() => void>();
  private readonly spawn: SpawnPty;
  private readonly env: Record<string, string>;
  private readonly defaultCwd: string;
  private readonly bufferBytes: number;
  private readonly maxSessions: number;
  private readonly killGraceMs: number;

  constructor(options: SessionManagerOptions) {
    this.spawn = options.spawn ?? spawnPty;
    this.env = options.env ?? sessionEnv(process.env);
    this.defaultCwd = options.defaultCwd;
    this.bufferBytes = options.bufferBytes ?? DEFAULT_BUFFER_BYTES;
    this.maxSessions = options.maxSessions ?? 32;
    this.killGraceMs = options.killGraceMs ?? 3000;
  }

  list(): SessionInfo[] {
    return [...this.sessions.values()].map((session) => session.info());
  }

  /** Called after any session is created, exits, or is removed. */
  onChange(listener: () => void): () => void {
    this.changeListeners.add(listener);
    return () => this.changeListeners.delete(listener);
  }

  create(options: { command: string[]; title: string; cwd?: string; cols: number; rows: number }): SessionInfo {
    if (this.sessions.size >= this.maxSessions) {
      // Make room by dropping the oldest finished session, if there is one.
      const oldestExited = [...this.sessions.values()].find((s) => s.state === 'exited');
      if (!oldestExited) throw new SessionError('limit', `At most ${this.maxSessions} sessions can run at once.`);
      this.sessions.delete(oldestExited.id);
    }
    const cwd = resolve(this.defaultCwd, (options.cwd ?? '.').replace(/^~(?=$|\/)/, homedir()));
    // Check up front: the pty layer reports a missing directory or program
    // only as an immediate exit, which is a confusing error on the phone.
    if (!isDirectory(cwd)) throw new SessionError('spawn_failed', `No such directory: ${cwd}`);
    const program = options.command[0]!;
    const executable = program.includes('/') ? resolve(cwd, program) : findExecutable(program, this.env.PATH);
    if (!executable || !isExecutableFile(executable)) {
      throw new SessionError('spawn_failed', `Command not found: ${program}`);
    }
    let pty: PtyProcess;
    try {
      pty = this.spawn(options.command, { cwd, env: this.env, cols: options.cols, rows: options.rows });
    } catch (error) {
      throw new SessionError('spawn_failed', `Could not start ${options.command[0]}: ${(error as Error).message}`);
    }
    const session = new Session({
      id: randomBytes(9).toString('base64url'),
      title: options.title,
      command: options.command,
      cwd,
      cols: options.cols,
      rows: options.rows,
      pty,
      bufferLimit: this.bufferBytes,
    });
    pty.onData((data) => {
      for (let offset = 0; offset < data.length; offset += MAX_DATA_BYTES) {
        session.emit({
          t: 'output',
          sessionId: session.id,
          seq: ++session.lastSeq,
          data: data.subarray(offset, offset + MAX_DATA_BYTES),
        });
      }
    });
    pty.onExit(({ exitCode, signal }) => {
      clearTimeout(session.killTimer);
      session.state = 'exited';
      session.exitCode = signal ? null : exitCode;
      session.emit({
        t: 'exit',
        sessionId: session.id,
        seq: ++session.lastSeq,
        exitCode: session.exitCode,
        signal: signal || null,
      });
      session.listeners.clear();
      this.changed();
    });
    this.sessions.set(session.id, session);
    this.changed();
    return session.info();
  }

  /**
   * Replays buffered stream events from `fromSeq` and then delivers live ones
   * to `listener`. The caller sends the replay right away, before yielding to
   * the event loop, so no live event can slip between replay and live.
   */
  attach(id: string, fromSeq: number | undefined, listener: Listener): Attachment {
    const session = this.require(id);
    const oldest = session.buffer[0]?.seq ?? session.lastSeq + 1;
    const wanted = Math.min(fromSeq ?? 1, session.lastSeq + 1);
    const replayFrom = Math.max(wanted, oldest);
    const truncated = wanted < oldest && oldest > 1;
    const replay = session.buffer.filter((event) => event.seq >= replayFrom);
    if (session.state === 'running') session.listeners.add(listener);
    return {
      info: session.info(),
      replayFrom,
      truncated,
      replay,
      detach: () => session.listeners.delete(listener),
    };
  }

  write(id: string, data: Uint8Array): void {
    const session = this.require(id);
    if (session.state === 'running') session.pty.write(data);
  }

  resize(id: string, cols: number, rows: number): void {
    const session = this.require(id);
    if (session.state !== 'running' || (session.cols === cols && session.rows === rows)) return;
    session.cols = cols;
    session.rows = rows;
    session.pty.resize(cols, rows);
  }

  /** Ends a running session (SIGHUP, then SIGKILL) or removes a finished one. */
  kill(id: string): void {
    const session = this.require(id);
    if (session.state === 'exited') {
      this.sessions.delete(id);
      this.changed();
      return;
    }
    session.pty.kill('SIGHUP');
    session.killTimer ??= setTimeout(() => session.pty.kill('SIGKILL'), this.killGraceMs);
    session.killTimer.unref?.();
  }

  /** Kills every session; resolves when all have exited or after the grace period. */
  async shutdown(): Promise<void> {
    const running = [...this.sessions.values()].filter((s) => s.state === 'running');
    const exited = running.map(
      (session) =>
        new Promise<void>((resolve) => {
          const listener: Listener = (event) => {
            if (event.t === 'exit') resolve();
          };
          session.listeners.add(listener);
        }),
    );
    for (const session of running) this.kill(session.id);
    await Promise.race([
      Promise.all(exited),
      new Promise((resolve) => setTimeout(resolve, this.killGraceMs + 500).unref()),
    ]);
  }

  private require(id: string): Session {
    const session = this.sessions.get(id);
    if (!session) throw new SessionError('not_found', 'No such session.');
    return session;
  }

  private changed(): void {
    for (const listener of this.changeListeners) listener();
  }
}

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

function isExecutableFile(path: string): boolean {
  try {
    accessSync(path, constants.X_OK);
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

/** Environment for session processes: the daemon's, with terminal settings. */
export function sessionEnv(base: NodeJS.ProcessEnv, path?: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(base)) if (value !== undefined) env[name] = value;
  env.TERM = 'xterm-256color';
  env.COLORTERM = 'truecolor';
  if (!env.LANG && !env.LC_ALL && !env.LC_CTYPE) env.LANG = 'en_US.UTF-8';
  if (path) env.PATH = path;
  return env;
}
