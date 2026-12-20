// Codex adapter. Codex runs unmodified in the session's terminal as its own
// interface in remote mode (`codex --remote unix://<socket>`, documented in
// the Codex CLI reference), connected through this daemon to a `codex
// app-server` the daemon starts in the session's directory. The app server
// protocol (JSON-RPC, documented in the Codex app server guide) carries the
// whole conversation: turns, messages, commands, file changes, and approval
// requests. The daemon passes every message through unchanged and reads them
// on the way, so the terminal interface works exactly as it would alone.
//
// Approvals: the app server asks the terminal interface; the daemon shows the
// same request on the phone. Whichever answers first wins: a phone's answer
// goes to the app server, which then tells the terminal the request is
// resolved, and a later answer from the other side is dropped.
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, rmSync, unlinkSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AgentEvent, ApprovalChoice, ToolEvent } from '@sotdae/protocol';
import { WebSocketServer, type WebSocket } from 'ws';
import { AgentError, type AgentAdapter, type AgentDriver, type AgentHost, type AgentLaunch, type LaunchOptions, type ProbeResult } from './adapter.ts';
import { Approvals } from './approvals.ts';
import { asText, diffEvent, displayPath, label, messageEvents, summarize, wholeFileHunk } from './text.ts';
import { capture, parseVersion } from './version.ts';

/** How long a request the daemon makes of the app server may take. */
const REQUEST_TIMEOUT_MS = 30_000;
/** Unix socket paths are limited to about 104 bytes on macOS. */
const MAX_SOCKET_PATH = 100;

type Json = Record<string, unknown>;
type Id = string | number;

function record(value: unknown): Json {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Json) : {};
}

function str(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function isId(value: unknown): value is Id {
  return typeof value === 'string' || typeof value === 'number';
}

/** The two ends of the bridge. */
export interface CodexLinks {
  toServer(line: string): void;
  toTui(line: string): void;
}

interface OpenRequest {
  approvalId: string;
  /** The JSON-RPC result each choice sends. */
  results: Map<string, unknown>;
}

type TurnStatus = Extract<AgentEvent, { type: 'turn_finished' }>['status'];

const TURN_STATUS: Record<string, TurnStatus> = {
  completed: 'completed',
  interrupted: 'interrupted',
  failed: 'failed',
};

const TOOL_STATUS: Record<string, ToolEvent['status']> = {
  inProgress: 'running',
  completed: 'completed',
  failed: 'failed',
  declined: 'declined',
};

const DECISION_LABELS: Record<string, { label: string; kind: ApprovalChoice['kind'] }> = {
  accept: { label: 'Yes', kind: 'approve' },
  acceptForSession: { label: 'Yes, for this session', kind: 'other' },
  acceptWithExecpolicyAmendment: { label: "Yes, and don't ask again", kind: 'other' },
  applyNetworkPolicyAmendment: { label: 'Yes, and allow this host', kind: 'other' },
  decline: { label: 'No', kind: 'deny' },
  cancel: { label: 'No, and stop', kind: 'deny' },
};

const FILE_CHANGE_DECISIONS = ['accept', 'acceptForSession', 'decline', 'cancel'];

/**
 * One Codex session: reads the messages between the terminal interface and
 * the app server, turns those of the conversation shown in the terminal into
 * agent events, and carries out phone requests on the same connection.
 */
export class CodexSession implements AgentDriver {
  private readonly approvals: Approvals;
  /** Server requests waiting for an answer, by JSON-encoded id. */
  private readonly open = new Map<string, OpenRequest>();
  /** Ids of the terminal interface's requests that open a thread. */
  private readonly threadRequests = new Set<string>();
  /** Server requests a phone answered; the terminal interface's late answer is dropped. */
  private readonly answeredByPhone = new Set<string>();
  /** Requests the daemon itself sent, by id. */
  private readonly own = new Map<string, { resolve: (result: unknown) => void; reject: (error: Error) => void; timer: NodeJS.Timeout }>();
  /** Agent message items that streamed deltas. */
  private readonly streamed = new Set<string>();
  /** Files of file-change items, for approval details. */
  private readonly changes = new Map<string, string[]>();
  private thread: string | null = null;
  private turn: string | null = null;
  private nextOwn = 1;
  private nextApproval = 1;
  private readonly host: AgentHost;
  private readonly cwd: string;
  private readonly links: CodexLinks;

  constructor(host: AgentHost, cwd: string, links: CodexLinks) {
    this.host = host;
    this.cwd = cwd;
    this.links = links;
    this.approvals = new Approvals(host);
  }

  /** A line from the app server. */
  fromServer(line: string): void {
    let message: Json;
    try {
      message = record(JSON.parse(line));
    } catch {
      return this.links.toTui(line);
    }
    const method = str(message.method);
    const id = message.id;
    if (method === undefined && isId(id)) {
      const own = this.own.get(JSON.stringify(id));
      if (own) {
        this.own.delete(JSON.stringify(id));
        clearTimeout(own.timer);
        if (message.error) own.reject(new AgentError('unsupported', label(str(record(message.error).message) ?? 'Codex refused the request.', 256, 'Codex refused the request.')));
        else own.resolve(message.result);
        return;
      }
      // The answer to the terminal interface's own request names the conversation it shows.
      if (this.threadRequests.delete(JSON.stringify(id))) this.threadOpened(record(record(message.result).thread));
    } else if (method !== undefined && isId(id)) {
      this.serverRequest(id, method, record(message.params));
    } else if (method !== undefined) {
      this.notification(method, record(message.params));
    }
    this.links.toTui(line);
  }

  /** A line from the terminal interface. */
  fromTui(line: string): void {
    let message: Json;
    try {
      message = record(JSON.parse(line));
    } catch {
      return this.links.toServer(line);
    }
    const method = str(message.method);
    const id = message.id;
    if (method === undefined && isId(id)) {
      const key = JSON.stringify(id);
      const open = this.open.get(key);
      if (open) {
        this.open.delete(key);
        this.approvals.settle(open.approvalId, 'terminal', choiceFor(open, message.result));
      } else if (this.answeredByPhone.delete(key)) {
        // The phone answered first; the app server already has its answer.
        return;
      }
    } else if (isId(id) && (method === 'thread/start' || method === 'thread/resume' || method === 'thread/fork')) {
      this.threadRequests.add(JSON.stringify(id));
    }
    this.links.toServer(line);
  }

  async prompt(text: string): Promise<void> {
    if (!this.thread) throw new AgentError('unsupported', 'Codex has no conversation open yet.');
    const input = [{ type: 'text', text, text_elements: [] }];
    if (this.turn) await this.request('turn/steer', { threadId: this.thread, input, expectedTurnId: this.turn });
    else await this.request('turn/start', { threadId: this.thread, input });
  }

  async interrupt(): Promise<void> {
    if (!this.thread || !this.turn) return;
    await this.request('turn/interrupt', { threadId: this.thread, turnId: this.turn });
  }

  async approve(approvalId: string, choiceId: string): Promise<void> {
    this.approvals.answer(approvalId, choiceId);
  }

  close(): void {
    this.approvals.settleAll('agent');
    this.open.clear();
    for (const own of this.own.values()) {
      clearTimeout(own.timer);
      own.reject(new AgentError('unsupported', 'The session ended.'));
    }
    this.own.clear();
  }

  private request(method: string, params: Json): Promise<unknown> {
    const id = `sotdae-${this.nextOwn++}`;
    const promise = new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.own.delete(JSON.stringify(id));
        reject(new AgentError('unsupported', 'Codex did not answer in time.'));
      }, REQUEST_TIMEOUT_MS);
      this.own.set(JSON.stringify(id), { resolve, reject, timer });
    });
    this.links.toServer(JSON.stringify({ id, method, params }));
    return promise;
  }

  private threadOpened(thread: Json): void {
    // Ephemeral threads are the interface's own side tasks, such as naming the conversation.
    const id = str(thread.id);
    if (!id || thread.ephemeral === true) return;
    if (id !== this.thread) {
      this.approvals.settleAll('agent');
      this.open.clear();
      this.turn = null;
    }
    this.thread = id;
    this.host.setState('ready');
  }

  private ours(params: Json): boolean {
    return this.thread !== null && params.threadId === this.thread;
  }

  private notification(method: string, params: Json): void {
    if (!this.ours(params)) return;
    switch (method) {
      case 'turn/started': {
        const turnId = str(record(params.turn).id);
        if (!turnId) return;
        this.turn = turnId;
        return this.host.emit({ type: 'turn_started', turnId });
      }
      case 'turn/completed': {
        const turn = record(params.turn);
        const turnId = str(turn.id) ?? null;
        if (turnId === this.turn) this.turn = null;
        this.settleOpen();
        const error = str(record(turn.error).message);
        return this.host.emit({
          type: 'turn_finished',
          turnId,
          status: TURN_STATUS[str(turn.status) ?? ''] ?? 'completed',
          ...(error ? { error: summarize(error).text } : {}),
        });
      }
      case 'item/started':
      case 'item/completed':
        return this.item(record(params.item), method === 'item/completed');
      case 'item/agentMessage/delta': {
        const itemId = str(params.itemId);
        if (!itemId) return;
        this.streamed.add(itemId);
        for (const e of messageEvents(itemId, 'assistant', str(params.delta) ?? '', false)) this.host.emit(e);
        return;
      }
      case 'serverRequest/resolved': {
        const key = JSON.stringify(params.requestId);
        const open = this.open.get(key);
        if (open) {
          this.open.delete(key);
          this.approvals.settle(open.approvalId, 'agent');
        }
        return;
      }
      case 'error':
        if (params.willRetry === true) return;
        return this.host.emit({ type: 'error', message: summarize(str(record(params.error).message) ?? 'Codex reported an error.').text });
    }
  }

  private item(item: Json, completed: boolean): void {
    const id = str(item.id);
    if (!id) return;
    switch (item.type) {
      case 'userMessage': {
        if (completed) return;
        const text = (Array.isArray(item.content) ? item.content : [])
          .map((part) => str(record(part).text))
          .filter((t): t is string => t !== undefined)
          .join('\n');
        for (const e of messageEvents(id, 'user', text, true)) this.host.emit(e);
        return;
      }
      case 'agentMessage': {
        if (!completed) return;
        const text = this.streamed.delete(id) ? '' : (str(item.text) ?? '');
        for (const e of messageEvents(id, 'assistant', text, true)) this.host.emit(e);
        return;
      }
      case 'commandExecution':
        return this.tool(id, 'shell', commandTitle(item), item, commandResult(item));
      case 'fileChange': {
        const changes = (Array.isArray(item.changes) ? item.changes : []).map(record);
        const paths = changes.map((c) => displayPath(this.cwd, str(record(c.kind).move_path) ?? str(c.path) ?? '?'));
        this.changes.set(id, paths);
        if (completed) this.changes.delete(id);
        this.tool(id, 'apply_patch', paths.join(', '), item, '');
        for (const change of changes) {
          const kind = record(change.kind);
          const from = str(change.path) ?? '?';
          const to = str(kind.move_path);
          const path = displayPath(this.cwd, to ?? from);
          const diff = str(change.diff) ?? '';
          const type = str(kind.type);
          this.host.emit(
            diffEvent({
              id: `${id}:${displayPath(this.cwd, from)}`,
              toolId: id,
              path,
              change: type === 'add' ? 'add' : type === 'delete' ? 'delete' : to ? 'rename' : 'modify',
              unified: type === 'add' ? wholeFileHunk(diff, '+') : type === 'delete' ? wholeFileHunk(diff, '-') : diff,
            }),
          );
        }
        return;
      }
      case 'mcpToolCall':
        return this.tool(id, `${str(item.server) ?? 'mcp'}/${str(item.tool) ?? 'tool'}`, asText(item.arguments), item, asText(item.result ?? item.error));
      case 'dynamicToolCall':
        return this.tool(id, str(item.tool) ?? 'tool', asText(item.arguments), item, asText(item.contentItems));
      case 'webSearch':
        return this.tool(id, 'web_search', str(item.query) ?? '', item, '');
    }
  }

  private tool(id: string, name: string, title: string, item: Json, result: string): void {
    const status = TOOL_STATUS[str(item.status) ?? ''] ?? 'running';
    const t = summarize(title);
    const r = summarize(result, 'end');
    this.host.emit({
      type: 'tool',
      id,
      name: label(name, 128, 'tool'),
      title: t.text,
      status,
      ...(status !== 'running' && r.text ? { result: r.text } : {}),
      ...(t.truncated || r.truncated ? { truncated: true } : {}),
    });
  }

  private serverRequest(id: Id, method: string, params: Json): void {
    if (!this.ours(params)) return;
    const approvalId = `r${this.nextApproval++}`;
    const results = new Map<string, unknown>();
    const choices: ApprovalChoice[] = [];
    let title: string;
    let detail: string;
    const itemId = str(params.itemId);
    switch (method) {
      case 'item/commandExecution/requestApproval': {
        title = params.kind === 'writeStdin' ? 'Send input to a running command?' : 'Run this command?';
        detail = [commandTitle(params), str(params.reason)].filter(Boolean).join('\n\n');
        const decisions = Array.isArray(params.availableDecisions) ? params.availableDecisions : FILE_CHANGE_DECISIONS;
        for (const decision of decisions.slice(0, 8)) {
          const key = typeof decision === 'string' ? decision : Object.keys(record(decision))[0];
          const known = key === undefined ? undefined : DECISION_LABELS[key];
          if (!known) continue;
          const choiceId = `d${choices.length}`;
          choices.push({ id: choiceId, label: known.label, kind: known.kind });
          results.set(choiceId, { decision });
        }
        break;
      }
      case 'item/fileChange/requestApproval':
        title = 'Apply these changes?';
        detail = [(itemId && this.changes.get(itemId)?.join('\n')) || '', str(params.reason)].filter(Boolean).join('\n\n');
        for (const decision of FILE_CHANGE_DECISIONS) {
          const choiceId = `d${choices.length}`;
          choices.push({ id: choiceId, ...DECISION_LABELS[decision]! });
          results.set(choiceId, { decision });
        }
        break;
      case 'item/tool/requestUserInput': {
        const questions = (Array.isArray(params.questions) ? params.questions : []).map(record);
        const only = questions[0];
        title = label(str(only?.header) ?? str(only?.question) ?? '', 256, 'Codex has a question');
        detail = questions.map((q) => str(q.question) ?? '').join('\n\n');
        const options = (Array.isArray(only?.options) ? only.options : []).map(record);
        const qid = str(only?.id);
        // A single question with plain options can be answered on the phone.
        if (questions.length === 1 && qid && only?.isSecret !== true) {
          for (const option of options.slice(0, 8)) {
            const text = str(option.label);
            if (!text) continue;
            const choiceId = `o${choices.length}`;
            choices.push({ id: choiceId, label: label(text, 64, `Option ${choices.length + 1}`), kind: 'other' });
            results.set(choiceId, { answers: { [qid]: { answers: [text] } } });
          }
        }
        break;
      }
      case 'item/permissions/requestApproval':
        title = 'Grant Codex more access?';
        detail = str(params.reason) ?? '';
        break;
      default:
        return;
    }
    const key = JSON.stringify(id);
    this.open.set(key, { approvalId, results });
    this.approvals.add(
      { type: 'approval', id: approvalId, ...(itemId ? { toolId: itemId } : {}), title, detail: summarize(detail).text, choices },
      (choiceId) => {
        this.open.delete(key);
        this.answeredByPhone.add(key);
        this.links.toServer(JSON.stringify({ id, result: results.get(choiceId) }));
      },
    );
  }

  /** The turn ended: nothing it asked is still waiting. */
  private settleOpen(): void {
    for (const open of this.open.values()) this.approvals.settle(open.approvalId, 'agent');
    this.open.clear();
  }
}

function commandTitle(source: Json): string {
  const actions = (Array.isArray(source.commandActions) ? source.commandActions : [])
    .map((a) => str(record(a).command))
    .filter((c): c is string => c !== undefined);
  return actions.length > 0 ? actions.join(' && ') : (str(source.command) ?? '');
}

function commandResult(item: Json): string {
  const output = str(item.aggregatedOutput) ?? '';
  const code = item.exitCode;
  return typeof code === 'number' && code !== 0 ? `${output}${output ? '\n' : ''}exit ${code}` : output;
}

function choiceFor(open: OpenRequest, result: unknown): string | null {
  const wanted = JSON.stringify(result);
  for (const [choiceId, sent] of open.results) if (JSON.stringify(sent) === wanted) return choiceId;
  return null;
}

/** Carries the bridge's lines: the app server over stdio, the terminal interface over a WebSocket on a Unix socket. */
class CodexTransport {
  private readonly server: ChildProcess;
  private readonly http: Server;
  private readonly wss: WebSocketServer;
  private tui: WebSocket | null = null;
  /** Lines from the app server before the interface connected. */
  private early: string[] = [];
  private closed = false;
  readonly session: CodexSession;
  private readonly socketPath: string;
  /** A directory created for the socket, removed with it. */
  private readonly tempDir: string | null;

  constructor(options: LaunchOptions, socketPath: string, tempDir: string | null) {
    this.socketPath = socketPath;
    this.tempDir = tempDir;
    const { host } = options;
    this.session = new CodexSession(host, options.cwd, {
      toServer: (line) => {
        if (this.server.stdin?.writable) this.server.stdin.write(`${line}\n`);
      },
      toTui: (line) => {
        if (this.tui) this.tui.send(line);
        else this.early.push(line);
      },
    });

    this.server = spawn(options.executable, ['app-server'], { cwd: options.cwd, env: options.env, stdio: ['pipe', 'pipe', 'ignore'] });
    let buffer = '';
    this.server.stdout!.setEncoding('utf8');
    this.server.stdout!.on('data', (chunk: string) => {
      buffer += chunk;
      let end: number;
      while ((end = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 1);
        if (line.trim()) this.session.fromServer(line);
      }
    });
    this.server.on('error', (error) => host.log.warn(`codex app-server for session ${options.sessionId}: ${error.message}`));
    this.server.on('exit', () => {
      if (this.closed) return;
      host.setState('unavailable', 'The Codex app server stopped.');
      host.emit({ type: 'error', message: 'The Codex app server stopped; the conversation view is no longer updated.' });
      this.tui?.close();
    });

    this.http = createServer();
    this.wss = new WebSocketServer({ server: this.http, maxPayload: 64 * 1024 * 1024 });
    this.wss.on('connection', (socket) => {
      if (this.tui) return socket.close(1008, 'already connected');
      this.tui = socket;
      for (const line of this.early) socket.send(line);
      this.early = [];
      socket.on('message', (data) => this.session.fromTui(String(data)));
      socket.on('close', () => {
        if (this.tui === socket) this.tui = null;
      });
    });
    // Binding a Unix socket happens synchronously inside listen(), so the
    // socket exists before the terminal interface starts.
    this.http.listen(socketPath);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.session.close();
    this.server.kill('SIGTERM');
    for (const client of this.wss.clients) client.terminate();
    this.wss.close();
    this.http.close();
    try {
      if (this.tempDir) rmSync(this.tempDir, { recursive: true, force: true });
      else unlinkSync(this.socketPath);
    } catch {
      // Already gone.
    }
  }
}

export class CodexAdapter implements AgentAdapter {
  readonly kind = 'codex' as const;
  readonly label = 'Codex';
  readonly executable = 'codex';

  private readonly socketDir: string;

  /** `socketDir` holds the bridge sockets; it must be private to the user (0700). */
  constructor(socketDir: string) {
    this.socketDir = socketDir;
  }

  async probe(executable: string, env: Record<string, string>): Promise<ProbeResult> {
    const output = await capture(executable, ['--version'], env);
    const version = output === null ? null : parseVersion(output);
    if (!version) return { version: null, problem: 'Could not read the Codex version (`codex --version`).' };
    const help = await capture(executable, ['--help'], env);
    if (!help?.includes('--remote')) return { version, problem: `Codex ${version} has no remote mode (\`codex --remote\`); update Codex.` };
    if ((await capture(executable, ['app-server', '--help'], env)) === null) {
      return { version, problem: `Codex ${version} has no app server (\`codex app-server\`); update Codex.` };
    }
    return { version };
  }

  launch(options: LaunchOptions): AgentLaunch {
    let socketPath = join(this.socketDir, `codex-${options.sessionId}.sock`);
    let tempDir: string | null = null;
    if (Buffer.byteLength(socketPath) > MAX_SOCKET_PATH) {
      // mkdtemp creates the directory with mode 0700.
      tempDir = mkdtempSync(join(tmpdir(), 'sotdae-'));
      socketPath = join(tempDir, 'codex.sock');
    }
    const transport = new CodexTransport(options, socketPath, tempDir);
    const { session } = transport;
    return {
      command: [options.executable, '--remote', `unix://${socketPath}`],
      env: {},
      driver: {
        prompt: (text) => session.prompt(text),
        interrupt: () => session.interrupt(),
        approve: (id, choice) => session.approve(id, choice),
        close: () => transport.close(),
      },
    };
  }
}
