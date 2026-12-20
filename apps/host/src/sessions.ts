// Terminal sessions: one pseudo-terminal per session, kept alive whether or
// not a phone is attached. Each session merges output that arrives within a
// few milliseconds, numbers its stream messages (output and exit) from 1, and
// keeps the most recent ones in a bounded buffer so a client can attach later
// and replay from a sequence number.
import { randomBytes } from 'node:crypto';
import { accessSync, chmodSync, constants, existsSync, realpathSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import {
  MAX_DATA_BYTES,
  agentEventSchema,
  utf8Encode,
  type AgentEvent,
  type AgentInfo,
  type AgentKind,
  type SessionInfo,
} from '@sotdae/protocol';
import { spawn as spawnNodePty } from 'node-pty';
import type { AgentAdapter, AgentDriver, AgentHost, AgentLaunch, ProbeResult } from './agents/adapter.ts';
import { silentLogger, type Logger } from './log.ts';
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
  | { t: 'exit'; sessionId: string; seq: number; exitCode: number | null; signal: number | null }
  | { t: 'agent'; sessionId: string; seq: number; event: AgentEvent };

/** An adapter and the result of checking its CLI, done once at daemon start. */
export interface AgentSetup {
  adapter: AgentAdapter;
  probe: ProbeResult;
}

type SessionErrorCode = 'not_found' | 'spawn_failed' | 'limit' | 'unsupported';

export class SessionError extends Error {
  override name = 'SessionError';
  readonly code: SessionErrorCode;

  constructor(code: SessionErrorCode, message: string) {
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
  /** Terminal output bytes kept per session for replay, counting EVENT_OVERHEAD_BYTES per message. */
  bufferBytes?: number;
  /** Terminal output messages kept per session for replay. */
  bufferEvents?: number;
  /** Agent event bytes kept per session for replay, apart from terminal output. */
  agentBufferBytes?: number;
  /** Agent events kept per session for replay. */
  agentBufferEvents?: number;
  /** Time output is held to merge it with output that follows. */
  coalesceMs?: number;
  maxSessions?: number;
  /** Time between SIGHUP and SIGKILL on kill. */
  killGraceMs?: number;
  /** Receives errors thrown by change and stream listeners. */
  log?: Logger;
  /** Adapters for sessions created with `agent`. */
  agents?: readonly AgentSetup[];
}

export const DEFAULT_BUFFER_BYTES = 256 * 1024;
export const DEFAULT_BUFFER_EVENTS = 4096;
export const DEFAULT_AGENT_BUFFER_BYTES = 1024 * 1024;
export const DEFAULT_AGENT_BUFFER_EVENTS = 8192;
/**
 * What one buffered message costs beyond its payload: the event object in
 * memory, and the frame and JSON around it when it is replayed.
 */
export const EVENT_OVERHEAD_BYTES = 64;
const DEFAULT_COALESCE_MS = 4;

// Limits for the session description sent to phones, in UTF-16 code units.
// With unprintable characters replaced, a code unit encodes to at most 3 bytes
// of JSON, so 32 sessions stay well inside one message.
const MAX_TITLE = 80;
const MAX_ARGS = 8;
const MAX_ARG = 80;
const MAX_COMMAND = 256;
const MAX_CWD = 120;
const ELLIPSIS = '\u2026';
const UNPRINTABLE = /[\p{Cc}\p{Cf}\u2028\u2029]/gu;

/** Text for display: unprintable characters replaced, cut to `max` with an ellipsis. */
function displayText(text: string, max: number, keep: 'start' | 'end' = 'start'): string {
  const clean = text.replace(UNPRINTABLE, '\uFFFD');
  if (clean.length <= max) return clean;
  // Do not split a surrogate pair.
  if (keep === 'end') {
    let start = clean.length - (max - 1);
    if (/[\uDC00-\uDFFF]/.test(clean[start]!)) start++;
    return ELLIPSIS + clean.slice(start);
  }
  let end = max - 1;
  if (/[\uD800-\uDBFF]/.test(clean[end - 1]!)) end--;
  return clean.slice(0, end) + ELLIPSIS;
}

/** The argv as shown on the phone: at most MAX_ARGS arguments and MAX_COMMAND code units. */
function displayCommand(command: readonly string[]): string[] {
  const shown: string[] = [];
  let budget = MAX_COMMAND;
  for (const arg of command) {
    const text = displayText(arg, Math.min(MAX_ARG, budget));
    if (shown.length === MAX_ARGS || budget < 2) {
      shown.push(ELLIPSIS);
      break;
    }
    shown.push(text);
    budget -= text.length;
  }
  return shown;
}

type Listener = (event: StreamEvent) => void;

/** Which streams an attachment replays and receives. */
export interface Streams {
  terminal: boolean;
  agent: boolean;
}

interface Limits {
  bytes: number;
  events: number;
}

interface BufferLimits {
  terminal: Limits;
  agent: Limits;
  coalesceMs: number;
}

/**
 * The newest messages of one stream, bounded by count and by bytes. Each
 * stream has its own, so a busy terminal never pushes the conversation out
 * of the replay.
 */
class Replay {
  readonly events: StreamEvent[] = [];
  /** What each event counts against the byte limit, in the same order. */
  private readonly costs: number[] = [];
  private bytes = 0;
  /** Every message of this stream from this sequence number on is kept. */
  coveredFrom = 1;
  private readonly limits: Limits;

  constructor(limits: Limits) {
    this.limits = limits;
  }

  push(event: StreamEvent): void {
    const cost = eventCost(event);
    this.events.push(event);
    this.costs.push(cost);
    this.bytes += cost;
    // Keep at least the newest event, even if it alone exceeds the limit.
    while ((this.bytes > this.limits.bytes || this.events.length > this.limits.events) && this.events.length > 1) {
      this.coveredFrom = this.events.shift()!.seq + 1;
      this.bytes -= this.costs.shift()!;
    }
  }

  from(seq: number): StreamEvent[] {
    let start = this.events.length;
    while (start > 0 && this.events[start - 1]!.seq >= seq) start--;
    return this.events.slice(start);
  }
}

class Session {
  readonly id: string;
  readonly title: string;
  /** The argv and directory for display; see displayCommand. */
  private readonly command: string[];
  private readonly cwd: string;
  readonly createdAt = Date.now();
  cols: number;
  rows: number;
  state: 'running' | 'exited' = 'running';
  exitCode: number | null = null;
  lastSeq = 0;
  readonly pty: PtyProcess;
  readonly listeners = new Set<Listener>();
  /** Terminal output and `exit`, for replay. */
  readonly terminalReplay: Replay;
  /** Agent events and `exit`, for replay. */
  readonly agentReplay: Replay;
  agent: AgentInfo | undefined;
  /** Carries out phone requests while the agent integration runs. */
  driver: AgentDriver | undefined;
  private readonly limits: BufferLimits;
  private readonly log: Logger;
  /** Output read from the pty but not yet numbered and emitted. */
  private pending: Buffer[] = [];
  private pendingBytes = 0;
  private flushTimer: ReturnType<typeof setTimeout> | undefined;
  killTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(init: {
    id: string;
    title: string;
    command: readonly string[];
    cwd: string;
    cols: number;
    rows: number;
    pty: PtyProcess;
    limits: BufferLimits;
    log: Logger;
    agent?: AgentInfo;
    driver?: AgentDriver;
  }) {
    this.id = init.id;
    this.agent = init.agent;
    this.driver = init.driver;
    this.title = displayText(init.title, MAX_TITLE);
    this.command = displayCommand(init.command);
    this.cwd = displayText(init.cwd, MAX_CWD, 'end');
    this.cols = init.cols;
    this.rows = init.rows;
    this.pty = init.pty;
    this.limits = init.limits;
    this.terminalReplay = new Replay(init.limits.terminal);
    this.agentReplay = new Replay(init.limits.agent);
    this.log = init.log;
  }

  info(): SessionInfo {
    return {
      id: this.id,
      title: this.title,
      command: [...this.command],
      cwd: this.cwd,
      createdAt: this.createdAt,
      cols: this.cols,
      rows: this.rows,
      state: this.state,
      exitCode: this.exitCode,
      lastSeq: this.lastSeq,
      ...(this.agent ? { agent: { ...this.agent } } : {}),
    };
  }

  /** Takes pty output; it is emitted after `coalesceMs`, or at once when a full message is waiting. */
  output(data: Uint8Array): void {
    // Copy: the pty may reuse or hold a larger buffer behind `data`.
    this.pending.push(Buffer.from(data));
    this.pendingBytes += data.length;
    if (this.pendingBytes >= MAX_DATA_BYTES || this.limits.coalesceMs <= 0) {
      this.flush();
    } else {
      this.flushTimer ??= setTimeout(() => this.flush(), this.limits.coalesceMs);
    }
  }

  /** Emits pending output as messages of at most MAX_DATA_BYTES. */
  flush(): void {
    clearTimeout(this.flushTimer);
    this.flushTimer = undefined;
    if (this.pendingBytes === 0) return;
    const data = this.pending.length === 1 ? this.pending[0]! : Buffer.concat(this.pending, this.pendingBytes);
    this.pending = [];
    this.pendingBytes = 0;
    for (let offset = 0; offset < data.length; offset += MAX_DATA_BYTES) {
      this.emit({ t: 'output', sessionId: this.id, seq: ++this.lastSeq, data: data.subarray(offset, offset + MAX_DATA_BYTES) });
    }
  }

  /** Numbers an agent event after any output read before it. */
  emitAgent(event: AgentEvent): void {
    if (this.state !== 'running') return;
    this.flush();
    this.emit({ t: 'agent', sessionId: this.id, seq: ++this.lastSeq, event });
  }

  emit(event: StreamEvent): void {
    if (event.t !== 'agent') this.terminalReplay.push(event);
    if (event.t !== 'output') this.agentReplay.push(event);
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch (error) {
        this.log.error(`session ${this.id}: stream listener failed: ${String(error)}`);
      }
    }
  }
}

function eventCost(event: StreamEvent): number {
  switch (event.t) {
    case 'output':
      return EVENT_OVERHEAD_BYTES + event.data.length;
    case 'agent':
      // Text dominates an agent event; count its code units, the JSON is close.
      return EVENT_OVERHEAD_BYTES + JSON.stringify(event.event).length;
    case 'exit':
      return EVENT_OVERHEAD_BYTES;
  }
}

/** Merges two lists ordered by `seq`; `exit` is in both and kept once. */
function mergeBySeq(a: StreamEvent[], b: StreamEvent[]): StreamEvent[] {
  if (a.length === 0) return b;
  if (b.length === 0) return a;
  const out: StreamEvent[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length || j < b.length) {
    const x = a[i];
    const y = b[j];
    if (y === undefined || (x !== undefined && x.seq < y.seq)) {
      out.push(x!);
      i++;
    } else if (x === undefined || y.seq < x.seq) {
      out.push(y);
      j++;
    } else {
      out.push(x);
      i++;
      j++;
    }
  }
  return out;
}

export interface Attachment {
  info: SessionInfo;
  /** Every buffered message of the attached streams from here on is in `replay`. */
  replayFrom: number;
  truncated: boolean;
  replay: StreamEvent[];
  detach: () => void;
}

export class SessionManager {
  private readonly sessions = new Map<string, Session>();
  private readonly changeListeners = new Set<() => void>();
  private readonly agentListeners = new Set<(sessionId: string, event: AgentEvent) => void>();
  private readonly spawn: SpawnPty;
  private readonly env: Record<string, string>;
  private readonly defaultCwd: string;
  private readonly limits: BufferLimits;
  private readonly maxSessions: number;
  private readonly killGraceMs: number;
  private readonly log: Logger;
  private readonly agents: ReadonlyMap<AgentKind, AgentSetup>;

  constructor(options: SessionManagerOptions) {
    this.spawn = options.spawn ?? spawnPty;
    this.env = options.env ?? sessionEnv(process.env);
    this.defaultCwd = options.defaultCwd;
    this.limits = {
      terminal: {
        bytes: options.bufferBytes ?? DEFAULT_BUFFER_BYTES,
        events: options.bufferEvents ?? DEFAULT_BUFFER_EVENTS,
      },
      agent: {
        bytes: options.agentBufferBytes ?? DEFAULT_AGENT_BUFFER_BYTES,
        events: options.agentBufferEvents ?? DEFAULT_AGENT_BUFFER_EVENTS,
      },
      coalesceMs: options.coalesceMs ?? DEFAULT_COALESCE_MS,
    };
    this.maxSessions = options.maxSessions ?? 32;
    this.killGraceMs = options.killGraceMs ?? 3000;
    this.log = options.log ?? silentLogger;
    this.agents = new Map((options.agents ?? []).map((setup) => [setup.adapter.kind, setup]));
  }

  list(): SessionInfo[] {
    return [...this.sessions.values()].map((session) => session.info());
  }

  /** Called after any session is created, exits, or is removed. */
  onChange(listener: () => void): () => void {
    this.changeListeners.add(listener);
    return () => this.changeListeners.delete(listener);
  }

  /** Called with every agent event any session emits, after it was numbered and sent. */
  onAgentEvent(listener: (sessionId: string, event: AgentEvent) => void): () => void {
    this.agentListeners.add(listener);
    return () => this.agentListeners.delete(listener);
  }

  /**
   * Starts a session. With `agent`, the command is that agent's CLI and runs
   * with its adapter when the CLI passed the adapter's check; otherwise it
   * runs as a plain terminal and the session says why.
   */
  create(options: { command: string[]; title: string; cwd?: string; cols: number; rows: number; agent?: AgentKind }): SessionInfo {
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
    const id = randomBytes(9).toString('base64url');
    // Adapter callbacks come from I/O, so they never run before `session` is set.
    let session: Session | undefined;
    let agent: AgentInfo | undefined;
    let launch: AgentLaunch | undefined;
    const setup = options.agent === undefined ? undefined : this.agents.get(options.agent);
    if (options.agent !== undefined) {
      const version = setup?.probe.version ?? null;
      const problem = setup ? setup.probe.problem : 'This host has no adapter for this agent.';
      agent = problem === undefined ? { kind: options.agent, version, state: 'starting' } : { kind: options.agent, version, state: 'unavailable', problem };
    }
    if (setup && agent?.state === 'starting') {
      const host: AgentHost = {
        emit: (event) => {
          const checked = agentEventSchema.safeParse(event);
          if (!checked.success) {
            this.log.error(`session ${id}: dropped an invalid ${event.type} event from the ${setup.adapter.kind} adapter`);
          } else if (session?.state === 'running') {
            session.emitAgent(checked.data);
            this.agentEvent(id, checked.data);
          }
        },
        setState: (state, problem) => {
          if (!session?.agent || session.state !== 'running') return;
          session.agent = { kind: session.agent.kind, version: session.agent.version, state, ...(problem ? { problem: problem.slice(0, 256) } : {}) };
          this.changed();
        },
        writeTerminal: (data) => {
          if (session?.state === 'running') session.pty.write(utf8Encode(data));
        },
        log: this.log,
      };
      try {
        // Agents report paths through symlinks resolved (macOS /tmp is /private/tmp).
        launch = setup.adapter.launch({ sessionId: id, executable, cwd: realpathSync(cwd), env: this.env, host });
      } catch (error) {
        throw new SessionError('spawn_failed', `Could not start the ${setup.adapter.label} integration: ${(error as Error).message}`);
      }
    }
    let pty: PtyProcess;
    try {
      pty = this.spawn(launch?.command ?? options.command, {
        cwd,
        env: launch ? { ...this.env, ...launch.env } : this.env,
        cols: options.cols,
        rows: options.rows,
      });
    } catch (error) {
      launch?.driver.close();
      throw new SessionError('spawn_failed', `Could not start ${options.command[0]}: ${(error as Error).message}`);
    }
    const created = new Session({
      id,
      title: options.title,
      command: options.command,
      cwd,
      cols: options.cols,
      rows: options.rows,
      pty,
      limits: this.limits,
      log: this.log,
      ...(agent ? { agent } : {}),
      ...(launch ? { driver: launch.driver } : {}),
    });
    session = created;
    this.watch(created);
    this.sessions.set(id, created);
    this.changed();
    return created.info();
  }

  /** The agent integration of a running session, for a phone's request. */
  driver(id: string): AgentDriver {
    const session = this.require(id);
    if (!session.driver) {
      throw new SessionError('unsupported', session.agent?.problem ?? 'This session has no agent integration.');
    }
    return session.driver;
  }

  private watch(session: Session): void {
    const { pty } = session;
    pty.onData((data) => session.output(data));
    pty.onExit(({ exitCode, signal }) => {
      clearTimeout(session.killTimer);
      session.flush();
      // Settles what the agent asked, so those events come before `exit`.
      session.driver?.close();
      session.driver = undefined;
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
  }

  /**
   * Replays buffered events of `streams` from `fromSeq` and then delivers
   * every live event to `listener`. The caller sends the replay right away,
   * before yielding to the event loop, so no live event can slip between
   * replay and live. `truncated` says that messages of those streams from
   * `fromSeq` on are gone.
   */
  attach(id: string, fromSeq: number | undefined, listener: Listener, streams: Streams = { terminal: true, agent: true }): Attachment {
    const session = this.require(id);
    const wanted = Math.min(fromSeq ?? 1, session.lastSeq + 1);
    let covered = 1;
    if (streams.terminal) covered = Math.max(covered, session.terminalReplay.coveredFrom);
    if (streams.agent) covered = Math.max(covered, session.agentReplay.coveredFrom);
    const replayFrom = Math.max(wanted, covered);
    const truncated = wanted < covered;
    const terminal = streams.terminal ? session.terminalReplay.from(replayFrom) : [];
    const agent = streams.agent ? session.agentReplay.from(replayFrom) : [];
    const replay = mergeBySeq(terminal, agent);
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
    if (session.state !== 'running') return;
    if (session.driver?.terminalInput?.()) return;
    session.pty.write(data);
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

  private agentEvent(sessionId: string, event: AgentEvent): void {
    for (const listener of this.agentListeners) {
      try {
        listener(sessionId, event);
      } catch (error) {
        this.log.error(`agent event listener failed: ${String(error)}`);
      }
    }
  }

  private changed(): void {
    // Listeners run inside pty callbacks; an exception there would end the daemon.
    for (const listener of this.changeListeners) {
      try {
        listener();
      } catch (error) {
        this.log.error(`session change listener failed: ${String(error)}`);
      }
    }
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
