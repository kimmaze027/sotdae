// Claude Code adapter. Claude Code runs unmodified in the session's terminal,
// started with `--settings` that add HTTP hooks (documented in the Claude Code
// hooks reference) pointing at this daemon on 127.0.0.1. The hooks report the
// conversation: prompts, assistant text as it is displayed, tool calls with
// their input and results, permission requests, and turn ends.
//
// Approvals: Claude Code runs PermissionRequest hooks alongside its own
// permission dialog. The daemon holds the hook's HTTP response open until a
// phone answers; an answer typed in the terminal first wins, and the late hook
// response is then ignored by Claude Code. Nothing ever waits on the phone.
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import type { ApprovalChoice, ApprovalEvent, ToolEvent } from '@sotdae/protocol';
import type { AgentAdapter, AgentDriver, AgentHost, AgentLaunch, LaunchOptions, ProbeResult } from './adapter.ts';
import { Approvals } from './approvals.ts';
import {
  asText,
  diffEvent,
  displayPath,
  hunksToUnified,
  label,
  messageEvents,
  replacementHunk,
  summarize,
  wholeFileHunk,
  type Hunk,
} from './text.ts';
import { capture, compareVersions, parseVersion } from './version.ts';

/** The first release with every hook event the adapter registers (`Interrupt` came last). */
export const CLAUDE_MIN_VERSION = '2.1.335';
export const HOOK_TOKEN_ENV = 'SOTDAE_HOOK_TOKEN';

const HOOK_EVENTS = [
  'SessionStart',
  'UserPromptSubmit',
  'PreToolUse',
  'PermissionRequest',
  'PostToolUse',
  'PostToolUseFailure',
  'MessageDisplay',
  'Stop',
  'StopFailure',
  'Interrupt',
  'SessionEnd',
] as const;

/** How long Claude Code keeps a PermissionRequest hook open, in seconds. */
const PERMISSION_TIMEOUT_S = 3600;
/** Hook bodies carry tool results, such as a whole file that was read. */
const MAX_HOOK_BODY = 32 * 1024 * 1024;
const FILE_TOOLS: Record<string, true> = { Edit: true, MultiEdit: true, Write: true, NotebookEdit: true };

type HookEvent = Record<string, unknown> & { hook_event_name: string };

export interface HookReply {
  /** Sends the hook's JSON output; `{}` means no decision. */
  send(output: object): void;
  /** Runs when Claude Code gave up on the hook (timeout or exit) before `send`. */
  onAbort(listener: () => void): void;
}

type HookHandler = (event: HookEvent, reply: HookReply) => void;

/** The HTTP endpoint for the hooks of every Claude Code session of the daemon. */
export class HookServer {
  private server: Server | null = null;
  private port = 0;
  private readonly routes = new Map<string, { token: Buffer; handle: HookHandler }>();

  async start(): Promise<void> {
    const server = createServer((req, res) => this.request(req, res));
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => resolve());
    });
    this.server = server;
    this.port = (server.address() as AddressInfo).port;
  }

  url(key: string): string {
    if (!this.server) throw new Error('hook server not started');
    return `http://127.0.0.1:${this.port}/hooks/${key}`;
  }

  /** Routes `/hooks/<key>` with `Authorization: Bearer <token>` to `handle`. */
  register(key: string, token: string, handle: HookHandler): () => void {
    this.routes.set(key, { token: Buffer.from(`Bearer ${token}`), handle });
    return () => this.routes.delete(key);
  }

  async close(): Promise<void> {
    const server = this.server;
    this.server = null;
    if (!server) return;
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    });
  }

  private request(req: IncomingMessage, res: ServerResponse): void {
    const key = /^\/hooks\/([A-Za-z0-9_-]{1,64})$/.exec(req.url ?? '')?.[1];
    const route = key === undefined ? undefined : this.routes.get(key);
    const auth = Buffer.from(req.headers.authorization ?? '');
    if (req.method !== 'POST' || !route || auth.length !== route.token.length || !timingSafeEqual(auth, route.token)) {
      res.writeHead(404).end();
      req.resume();
      return;
    }
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size <= MAX_HOOK_BODY) chunks.push(chunk);
    });
    req.on('end', () => {
      let event: unknown;
      try {
        event = size <= MAX_HOOK_BODY ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : null;
      } catch {
        event = null;
      }
      let sent = false;
      const reply: HookReply = {
        send: (output) => {
          if (sent) return;
          sent = true;
          if (!res.destroyed) res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(output));
        },
        onAbort: (listener) => {
          res.on('close', () => {
            if (!sent) {
              sent = true;
              listener();
            }
          });
        },
      };
      if (!isHookEvent(event)) return reply.send({});
      route.handle(event, reply);
    });
  }
}

function isHookEvent(value: unknown): value is HookEvent {
  return typeof value === 'object' && value !== null && typeof (value as HookEvent).hook_event_name === 'string';
}

function str(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function record(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

interface PendingApproval {
  toolUseId: string | undefined;
  reply: HookReply;
}

interface Question {
  question: string;
  options: { label: string }[];
  multiSelect: boolean;
}

/** One Claude Code session: turns its hook events into agent events, and carries out phone requests. */
export class ClaudeSession implements AgentDriver {
  private readonly approvals: Approvals;
  private readonly pending = new Map<string, PendingApproval>();
  /** Tool calls seen in PreToolUse that have not finished, by tool_use_id. */
  private readonly tools = new Map<string, { name: string; input: string }>();
  private turnId: string | null = null;
  private nextApproval = 1;
  private ready = false;
  private readonly host: AgentHost;
  private readonly cwd: string;

  constructor(host: AgentHost, cwd: string) {
    this.host = host;
    this.cwd = cwd;
    this.approvals = new Approvals(host);
  }

  handle(event: HookEvent, reply: HookReply): void {
    if (!this.ready) {
      this.ready = true;
      this.host.setState('ready');
    }
    const name = event.hook_event_name;
    if (name !== 'PermissionRequest') reply.send({});
    switch (name) {
      case 'UserPromptSubmit': {
        this.settleAll('agent');
        const turnId = str(event.prompt_id) ?? randomBytes(6).toString('hex');
        this.turnId = turnId;
        this.host.emit({ type: 'turn_started', turnId });
        for (const e of messageEvents(`${turnId}:prompt`, 'user', str(event.prompt) ?? '', true)) this.host.emit(e);
        return;
      }
      case 'MessageDisplay': {
        const id = str(event.message_id);
        if (!id) return;
        for (const e of messageEvents(id, 'assistant', str(event.delta) ?? '', event.final === true)) this.host.emit(e);
        return;
      }
      case 'PreToolUse':
        return this.toolStarted(event);
      case 'PermissionRequest':
        return this.permissionRequest(event, reply);
      case 'PostToolUse':
        return this.toolFinished(event, 'completed');
      case 'PostToolUseFailure':
        return this.toolFinished(event, event.is_interrupt === true ? 'declined' : 'failed');
      case 'Stop':
        this.settleAll('agent');
        return this.finishTurn('completed');
      case 'StopFailure':
        this.settleAll('agent');
        return this.finishTurn('failed', str(event.error_details) ?? str(event.error) ?? 'The turn failed.');
      case 'Interrupt':
        this.settleAll('agent');
        return this.finishTurn('interrupted');
      case 'SessionEnd':
        return this.settleAll('agent');
    }
  }

  async prompt(text: string): Promise<void> {
    // Paste it as one block (bracketed paste), so line breaks do not submit
    // early, then press Enter. Escape characters would end the paste.
    const clean = text.replace(/\r\n?/g, '\n').replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '');
    this.host.writeTerminal(`\x1b[200~${clean}\x1b[201~`);
    await sleep(50);
    this.host.writeTerminal('\r');
  }

  async interrupt(): Promise<void> {
    // Esc stops the current turn in Claude Code's interface.
    this.host.writeTerminal('\x1b');
  }

  async approve(approvalId: string, choiceId: string): Promise<void> {
    this.approvals.answer(approvalId, choiceId);
  }

  close(): void {
    this.settleAll('agent');
  }

  private toolStarted(event: HookEvent): void {
    const id = str(event.tool_use_id);
    const name = label(str(event.tool_name) ?? '', 128, 'tool');
    if (!id) return;
    const input = record(event.tool_input);
    this.tools.set(id, { name, input: JSON.stringify(input) });
    const title = summarize(toolTitle(name, input, this.cwd));
    this.host.emit({ type: 'tool', id, name, title: title.text, status: 'running', ...(title.truncated ? { truncated: true } : {}) });
    // Show the change before it is made, so a phone can review it while asked.
    if (Object.hasOwn(FILE_TOOLS, name)) for (const diff of plannedDiffs(id, name, input, this.cwd)) this.host.emit(diff);
  }

  private toolFinished(event: HookEvent, status: ToolEvent['status']): void {
    const id = str(event.tool_use_id);
    if (!id) return;
    this.settleWhere('terminal', (p) => p.toolUseId === id);
    const name = label(str(event.tool_name) ?? this.tools.get(id)?.name ?? '', 128, 'tool');
    this.tools.delete(id);
    const input = record(event.tool_input);
    const title = summarize(toolTitle(name, input, this.cwd));
    const response = event.tool_response;
    const result =
      status === 'completed' ? toolResult(name, response) : summarize(str(event.error) ?? 'The tool failed.', 'end');
    this.host.emit({
      type: 'tool',
      id,
      name,
      title: title.text,
      status,
      ...(result.text ? { result: result.text } : {}),
      ...(title.truncated || result.truncated ? { truncated: true } : {}),
    });
    if (status === 'completed' && Object.hasOwn(FILE_TOOLS, name)) {
      for (const diff of madeDiffs(id, name, input, record(response), this.cwd)) this.host.emit(diff);
    }
  }

  private permissionRequest(event: HookEvent, reply: HookReply): void {
    const toolName = str(event.tool_name) ?? '';
    const input = record(event.tool_input);
    const inputJson = JSON.stringify(input);
    // PermissionRequest has no tool_use_id: match the call PreToolUse announced.
    let toolUseId: string | undefined;
    for (const [id, tool] of this.tools) if (tool.name === toolName && tool.input === inputJson) toolUseId = id;
    if (toolUseId) this.settleWhere('terminal', (p) => p.toolUseId === toolUseId);

    const id = `a${this.nextApproval++}`;
    const { choices, decide } = approvalChoices(toolName, input, event.permission_suggestions);
    const detail = summarize(approvalDetail(toolName, input, this.cwd));
    const approval: ApprovalEvent = {
      type: 'approval',
      id,
      ...(toolUseId ? { toolId: toolUseId } : {}),
      title: approvalTitle(toolName, input),
      detail: detail.text,
      choices,
    };
    this.pending.set(id, { toolUseId, reply });
    reply.onAbort(() => {
      this.pending.delete(id);
      this.approvals.settle(id, 'agent');
    });
    this.approvals.add(approval, (choiceId) => {
      this.pending.delete(id);
      reply.send({ hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: decide(choiceId) } });
    });
  }

  private settleWhere(by: 'terminal' | 'agent', match: (pending: PendingApproval) => boolean): void {
    for (const [id, pending] of [...this.pending]) {
      if (!match(pending)) continue;
      this.pending.delete(id);
      // Close the held hook without a decision; the agent has moved on.
      pending.reply.send({});
      this.approvals.settle(id, by);
    }
  }

  private settleAll(by: 'terminal' | 'agent'): void {
    this.settleWhere(by, () => true);
  }

  private finishTurn(status: 'completed' | 'interrupted' | 'failed', error?: string): void {
    this.tools.clear();
    this.host.emit({
      type: 'turn_finished',
      turnId: this.turnId,
      status,
      ...(error === undefined ? {} : { error: summarize(error).text }),
    });
    this.turnId = null;
  }
}

function toolTitle(name: string, input: Record<string, unknown>, cwd: string): string {
  const path = str(input.file_path) ?? str(input.notebook_path) ?? str(input.path);
  switch (name) {
    case 'Bash':
      return str(input.command) ?? '';
    case 'Glob':
    case 'Grep':
      return [str(input.pattern), path && displayPath(cwd, path)].filter(Boolean).join(' in ');
    case 'WebFetch':
      return str(input.url) ?? '';
    case 'WebSearch':
      return str(input.query) ?? '';
    case 'Task':
    case 'Agent':
      return str(input.description) ?? '';
    case 'AskUserQuestion':
      return questionsOf(input).map((q) => q.question).join(' / ');
    case 'ExitPlanMode':
      return 'Plan';
  }
  if (path) return displayPath(cwd, path);
  return asText(input);
}

function toolResult(name: string, response: unknown): { text: string; truncated: boolean } {
  const r = record(response);
  if (name === 'Bash') {
    const out = [str(r.stdout), str(r.stderr)].filter((s) => s).join('\n');
    return summarize(out, 'end');
  }
  if (name === 'Read') {
    const file = record(r.file);
    return { text: typeof file.numLines === 'number' ? `${file.numLines} lines` : '', truncated: false };
  }
  if (Object.hasOwn(FILE_TOOLS, name)) return { text: '', truncated: false };
  if (name === 'AskUserQuestion') {
    return summarize(Object.entries(record(r.answers)).map(([q, a]) => `${q} → ${asText(a)}`).join('\n'));
  }
  return summarize(asText(response));
}

function plannedDiffs(toolId: string, name: string, input: Record<string, unknown>, cwd: string) {
  const path = str(input.file_path);
  if (!path) return [];
  const shown = displayPath(cwd, path);
  if (name === 'Write') {
    return [diffEvent({ id: `${toolId}:${shown}`, toolId, path: shown, change: 'modify', unified: wholeFileHunk(str(input.content) ?? '', '+') })];
  }
  if (name === 'Edit') {
    const unified = replacementHunk(str(input.old_string) ?? '', str(input.new_string) ?? '');
    return [diffEvent({ id: `${toolId}:${shown}`, toolId, path: shown, change: 'modify', unified })];
  }
  if (name === 'MultiEdit' && Array.isArray(input.edits)) {
    const unified = input.edits.map((e) => replacementHunk(str(record(e).old_string) ?? '', str(record(e).new_string) ?? '')).join('');
    return [diffEvent({ id: `${toolId}:${shown}`, toolId, path: shown, change: 'modify', unified })];
  }
  return [];
}

function madeDiffs(toolId: string, name: string, input: Record<string, unknown>, response: Record<string, unknown>, cwd: string) {
  const path = str(response.filePath) ?? str(input.file_path);
  if (!path) return [];
  const shown = displayPath(cwd, path);
  const created = response.type === 'create';
  const hunks = Array.isArray(response.structuredPatch) ? (response.structuredPatch as Hunk[]) : [];
  let unified: string;
  if (hunks.length > 0) unified = hunksToUnified(hunks);
  else if (created) unified = wholeFileHunk(str(response.content) ?? str(input.content) ?? '', '+');
  else return plannedDiffs(toolId, name, input, cwd);
  return [diffEvent({ id: `${toolId}:${shown}`, toolId, path: shown, change: created ? 'add' : 'modify', unified })];
}

function questionsOf(input: Record<string, unknown>): Question[] {
  if (!Array.isArray(input.questions)) return [];
  return input.questions.map((q) => {
    const question = record(q);
    const options = Array.isArray(question.options) ? question.options.map((o) => ({ label: str(record(o).label) ?? '' })) : [];
    return { question: str(question.question) ?? '', options, multiSelect: question.multiSelect === true };
  });
}

function approvalTitle(toolName: string, input: Record<string, unknown>): string {
  switch (toolName) {
    case 'Bash':
      return 'Run this command?';
    case 'Edit':
    case 'MultiEdit':
    case 'Write':
    case 'NotebookEdit':
      return 'Change this file?';
    case 'WebFetch':
      return 'Fetch this page?';
    case 'ExitPlanMode':
      return 'Approve this plan?';
    case 'AskUserQuestion':
      return label(questionsOf(input)[0]?.question ?? '', 256, 'Claude has a question');
  }
  return label(`Use ${toolName}?`, 256, 'Use this tool?');
}

function approvalDetail(toolName: string, input: Record<string, unknown>, cwd: string): string {
  if (toolName === 'ExitPlanMode') return str(input.plan) ?? '';
  if (toolName === 'AskUserQuestion') {
    return questionsOf(input)
      .map((q) => [q.question, ...q.options.map((o) => `• ${o.label}`)].join('\n'))
      .join('\n\n');
  }
  return toolTitle(toolName, input, cwd);
}

type Decision = Record<string, unknown>;

const DENY: Decision = { behavior: 'deny', message: 'The user declined this from the Sotdae app.' };

/** The choices a phone gets, and the hook decision each one sends. */
function approvalChoices(
  toolName: string,
  input: Record<string, unknown>,
  suggestions: unknown,
): { choices: ApprovalChoice[]; decide: (choiceId: string) => Decision } {
  if (toolName === 'AskUserQuestion') {
    const questions = questionsOf(input);
    const only = questions[0];
    // One single-choice question can be answered on the phone; anything more
    // involved stays in the terminal.
    if (questions.length !== 1 || !only || only.multiSelect || only.options.length === 0) {
      return { choices: [], decide: () => DENY };
    }
    const options = only.options.slice(0, 7);
    return {
      choices: [
        ...options.map((o, i): ApprovalChoice => ({ id: `o${i}`, label: label(o.label, 64, `Option ${i + 1}`), kind: 'other' })),
        { id: 'deny', label: 'Answer in the terminal', kind: 'deny' },
      ],
      decide: (choiceId) => {
        const option = options[Number(choiceId.slice(1))];
        if (choiceId === 'deny' || !option) return DENY;
        return { behavior: 'allow', updatedInput: { ...input, answers: { [only.question]: option.label } } };
      },
    };
  }

  const choices: ApprovalChoice[] = [{ id: 'allow', label: 'Allow', kind: 'approve' }];
  const updates = new Map<string, unknown>();
  if (toolName !== 'ExitPlanMode' && Array.isArray(suggestions)) {
    for (const suggestion of suggestions.slice(0, 4)) {
      const text = suggestionLabel(record(suggestion));
      if (!text) continue;
      const id = `s${updates.size}`;
      updates.set(id, suggestion);
      choices.push({ id, label: text, kind: 'other' });
    }
  }
  choices.push({ id: 'deny', label: 'Deny', kind: 'deny' });
  return {
    choices,
    decide: (choiceId) => {
      if (choiceId === 'deny') return DENY;
      const allow: Decision = { behavior: 'allow' };
      // ExitPlanMode needs its input echoed back with "allow".
      if (toolName === 'ExitPlanMode') allow.updatedInput = input;
      const update = updates.get(choiceId);
      if (update) allow.updatedPermissions = [update];
      return allow;
    },
  };
}

function suggestionLabel(suggestion: Record<string, unknown>): string | null {
  switch (suggestion.type) {
    case 'addRules':
      return suggestion.behavior === 'allow' ? "Allow, and don't ask again" : null;
    case 'addDirectories':
      return 'Allow, and allow this directory';
    case 'setMode':
      if (suggestion.mode === 'acceptEdits') return 'Allow, and accept edits';
      return typeof suggestion.mode === 'string' ? label(`Allow, and switch to ${suggestion.mode} mode`, 64, 'Allow') : null;
  }
  return null;
}

export class ClaudeAdapter implements AgentAdapter {
  readonly kind = 'claude' as const;
  readonly label = 'Claude Code';
  readonly executable = 'claude';
  private readonly hooks = new HookServer();

  start(): Promise<void> {
    return this.hooks.start();
  }

  close(): Promise<void> {
    return this.hooks.close();
  }

  async probe(executable: string, env: Record<string, string>): Promise<ProbeResult> {
    const output = await capture(executable, ['--version'], env);
    const version = output === null ? null : parseVersion(output);
    if (!version) return { version: null, problem: 'Could not read the Claude Code version (`claude --version`).' };
    if (compareVersions(version, CLAUDE_MIN_VERSION) < 0) {
      return { version, problem: `Claude Code ${version} lacks hooks Sotdae needs; update to ${CLAUDE_MIN_VERSION} or later.` };
    }
    return { version };
  }

  launch(options: LaunchOptions): AgentLaunch {
    const token = randomBytes(32).toString('base64url');
    const session = new ClaudeSession(options.host, options.cwd);
    const unregister = this.hooks.register(options.sessionId, token, (event, reply) => session.handle(event, reply));
    const hook = {
      type: 'http',
      url: this.hooks.url(options.sessionId),
      // The token comes from the environment, so it is not in the argv that
      // other local users can see.
      headers: { Authorization: `Bearer $${HOOK_TOKEN_ENV}` },
      allowedEnvVars: [HOOK_TOKEN_ENV],
    };
    const settings = {
      hooks: Object.fromEntries(
        HOOK_EVENTS.map((name) => [name, [{ hooks: [name === 'PermissionRequest' ? { ...hook, timeout: PERMISSION_TIMEOUT_S } : hook] }]]),
      ),
    };
    return {
      command: [options.executable, '--settings', JSON.stringify(settings)],
      env: { [HOOK_TOKEN_ENV]: token },
      driver: {
        prompt: (text) => session.prompt(text),
        interrupt: () => session.interrupt(),
        approve: (id, choice) => session.approve(id, choice),
        close: () => {
          unregister();
          session.close();
        },
      },
    };
  }
}
