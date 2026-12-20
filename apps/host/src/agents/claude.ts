// Claude Code adapter. Claude Code runs unmodified in the session's terminal,
// started with `--settings` that add HTTP hooks (documented in the Claude Code
// hooks reference) pointing at this daemon on 127.0.0.1. The hooks report the
// conversation: prompts, assistant text as it is displayed, tool calls with
// their input and results, permission requests, and turn ends.
//
// Approvals rely only on what the hooks reference documents: a PermissionRequest
// hook runs when Claude Code is about to ask for permission, a decision it
// returns answers the request, and a hook that returns no decision (or times
// out) leaves the request to Claude Code's own prompt. The reference does not
// say whether the terminal prompt is shown while the hook runs, so the adapter
// works either way:
//
// - By default the hook returns no decision at once. The phone shows the
//   request without choices, and it is answered in the terminal.
// - With phone approvals turned on (`sotdae-host start --claude-phone-approvals`)
//   the daemon holds the hook until a phone answers. Any key typed into the
//   session's terminal first takes the request back: the daemon releases the
//   hook without a decision and withdraws the phone's card, and drops that key
//   so it cannot answer Claude Code's prompt by accident. The keyboard always
//   wins, and a phone cannot answer a request after the terminal did. The
//   hook's status message tells the person at the terminal that a key press
//   takes over.
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { MAX_CHOICE_SCOPE, type ApprovalChoice, type ToolEvent } from '@sotdae/protocol';
import { AgentError, type AgentAdapter, type AgentDriver, type AgentHost, type AgentLaunch, type LaunchOptions, type ProbeResult } from './adapter.ts';
import { Approvals } from './approvals.ts';
import {
  approvalEvent,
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

/** How long Claude Code keeps a held PermissionRequest hook open, in seconds. */
const PERMISSION_TIMEOUT_S = 3600;
/** Shown by Claude Code while a held PermissionRequest hook runs. */
const PERMISSION_STATUS = 'Waiting for an answer from the Sotdae app. Press any key to answer here instead.';
/** How long a session may go without any hook event before it is reported as not reporting. */
const FIRST_EVENT_TIMEOUT_MS = 60_000;
/** Hook bodies carry tool results, such as a whole file that was read. */
const MAX_HOOK_BODY = 32 * 1024 * 1024;
const FILE_TOOLS: Record<string, true> = { Edit: true, MultiEdit: true, Write: true, NotebookEdit: true };
/** File tools whose change shows as a planned diff before it is made. */
const DIFF_TOOLS: Record<string, true> = { Edit: true, MultiEdit: true, Write: true };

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

export interface ClaudeOptions {
  /**
   * Hold PermissionRequest hooks so a phone can answer them. Off by default:
   * the documented interfaces do not say whether Claude Code shows its prompt
   * in the terminal while a hook runs.
   */
  phoneApprovals?: boolean;
}

interface Question {
  question: string;
  options: { label: string }[];
  multiSelect: boolean;
}

/** One Claude Code session: turns its hook events into agent events, and carries out phone requests. */
export class ClaudeSession implements AgentDriver {
  private readonly approvals: Approvals;
  /** Held PermissionRequest hooks, by approval id. */
  private readonly held = new Map<string, HookReply>();
  /** Tool calls PreToolUse announced that have not finished; `asked` once a request named them. */
  private readonly tools = new Map<string, { name: string; input: string; diffCut: boolean; asked: boolean }>();
  private turnId: string | null = null;
  private nextApproval = 1;
  private ready = false;
  private readonly host: AgentHost;
  private readonly cwd: string;
  private readonly phoneApprovals: boolean;
  private readonly quiet: NodeJS.Timeout;

  constructor(host: AgentHost, cwd: string, options: ClaudeOptions = {}) {
    this.host = host;
    this.cwd = cwd;
    this.phoneApprovals = options.phoneApprovals === true;
    this.approvals = new Approvals(host);
    // Hooks can be turned off by settings Sotdae does not control; say so
    // instead of showing an empty chat forever.
    this.quiet = setTimeout(() => {
      if (!this.ready) {
        host.setState(
          'unavailable',
          'Claude Code has not reported anything yet. A prompt in the terminal may be waiting, or settings such as disableAllHooks, allowManagedHooksOnly, or allowedHttpHookUrls turn off the hooks Sotdae needs.',
        );
      }
    }, FIRST_EVENT_TIMEOUT_MS);
    this.quiet.unref();
  }

  handle(event: HookEvent, reply: HookReply): void {
    if (!this.ready) {
      this.ready = true;
      clearTimeout(this.quiet);
      this.host.setState('ready');
    }
    const name = event.hook_event_name;
    if (name !== 'PermissionRequest') reply.send({});
    if (!(HOOK_EVENTS as readonly string[]).includes(name)) return;
    // Claude Code went on, so an earlier request is no longer waiting; a tool
    // call that finishes may be a parallel one, and settles only its own. A
    // denial typed at the prompt ends the turn with an Interrupt from the
    // terminal.
    if (name !== 'PostToolUse' && name !== 'PostToolUseFailure') {
      this.settle(name === 'Interrupt' && event.reason === 'permission_denied' && event.via === 'terminal' ? 'terminal' : 'agent');
    }
    switch (name) {
      case 'UserPromptSubmit': {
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
        return this.finishTurn('completed');
      case 'StopFailure':
        return this.finishTurn('failed', str(event.error_details) ?? str(event.error) ?? 'The turn failed.');
      case 'Interrupt':
        return this.finishTurn('interrupted');
    }
  }

  async prompt(text: string): Promise<void> {
    // Typed text would land in Claude Code's open prompt and could pick one
    // of its options.
    if (this.approvals.size > 0) throw new AgentError('unsupported', 'Answer the open request first.');
    // Paste it as one block (bracketed paste), so line breaks do not submit
    // early, then press Enter. Escape characters would end the paste.
    const clean = text.replace(/\r\n?/g, '\n').replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '');
    this.host.writeTerminal(`\x1b[200~${clean}\x1b[201~`);
    await sleep(50);
    this.host.writeTerminal('\r');
  }

  async interrupt(): Promise<void> {
    // Esc stops the current turn in Claude Code's interface; at an open
    // prompt it declines the request, so the prompt must be Claude Code's.
    this.settle('agent');
    this.host.writeTerminal('\x1b');
  }

  async approve(approvalId: string, choiceId: string): Promise<void> {
    this.approvals.answer(approvalId, choiceId);
  }

  terminalInput(): boolean {
    // The person at the keyboard takes over every request a phone could
    // still answer. A request the phone only shows stays until Claude Code
    // reports how it ended. The key that takes over is not passed on, so it
    // cannot pick an option in the prompt Claude Code shows next.
    if (this.held.size === 0) return false;
    this.settle('terminal', (approvalId) => this.held.has(approvalId));
    return true;
  }

  close(): void {
    clearTimeout(this.quiet);
    this.settle('agent');
  }

  private toolStarted(event: HookEvent): void {
    const id = str(event.tool_use_id);
    const name = label(str(event.tool_name) ?? '', 128, 'tool');
    if (!id) return;
    const input = record(event.tool_input);
    const title = summarize(toolTitle(name, input, this.cwd));
    this.host.emit({ type: 'tool', id, name, title: title.text, status: 'running', ...(title.truncated ? { truncated: true } : {}) });
    // Show the change before it is made, so a phone can review it while asked.
    const diffs = Object.hasOwn(FILE_TOOLS, name) ? plannedDiffs(id, name, input, this.cwd) : [];
    for (const diff of diffs) this.host.emit(diff);
    this.tools.set(id, { name, input: JSON.stringify(input), diffCut: diffs.some((d) => d.truncated), asked: false });
  }

  private toolFinished(event: HookEvent, status: ToolEvent['status']): void {
    const id = str(event.tool_use_id);
    if (!id) return;
    this.settle('agent', (_, toolId) => toolId === id);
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
    // PermissionRequest has no tool_use_id: match the oldest call PreToolUse
    // announced with the same tool and input that has no request yet.
    let toolUseId: string | undefined;
    let tool: { diffCut: boolean; asked: boolean } | undefined;
    for (const [id, candidate] of this.tools) {
      if (candidate.name === toolName && candidate.input === inputJson && !candidate.asked) {
        toolUseId = id;
        tool = candidate;
        tool.asked = true;
        break;
      }
    }

    const id = `a${this.nextApproval++}`;
    const offered = this.phoneApprovals ? approvalChoices(toolName, input, event.permission_suggestions) : { choices: [], decide: () => null };
    // An edit is reviewed in its planned diff; without a whole one it cannot be.
    const approval = approvalEvent({
      id,
      toolId: toolUseId,
      title: approvalTitle(toolName, input),
      detail: approvalDetail(toolName, input),
      incomplete: Object.hasOwn(DIFF_TOOLS, toolName) && (tool === undefined || tool.diffCut),
      choices: offered.choices,
    });
    // A request no phone may answer goes straight to Claude Code's prompt.
    if (approval.choices.length === 0) reply.send({});
    else {
      this.held.set(id, reply);
      reply.onAbort(() => {
        this.held.delete(id);
        this.approvals.settle(id, 'agent');
      });
    }
    this.approvals.add(approval, (choiceId) => {
      this.held.delete(id);
      const decision = offered.decide(choiceId);
      reply.send(decision ? { hookSpecificOutput: { hookEventName: 'PermissionRequest', decision } } : {});
    });
  }

  /**
   * Settles the open approvals `match` selects (all by default), releasing
   * their held hooks without a decision, so Claude Code's own prompt decides.
   */
  private settle(by: 'terminal' | 'agent', match: (approvalId: string, toolId: string | undefined) => boolean = () => true): void {
    for (const event of this.approvals.events()) {
      if (!match(event.id, event.toolId)) continue;
      this.held.get(event.id)?.send({});
      this.held.delete(event.id);
      this.approvals.settle(event.id, by);
    }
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

/**
 * What the request is about, exactly as Claude Code reported it: the command,
 * the file and how it changes (the change itself is in the planned diff), the
 * plan, the question, or else the whole tool input.
 */
function approvalDetail(toolName: string, input: Record<string, unknown>): string {
  switch (toolName) {
    case 'Bash':
      if (typeof input.command === 'string') return input.command;
      break;
    case 'Edit':
    case 'MultiEdit':
    case 'Write': {
      const path = str(input.file_path);
      if (path !== undefined) return input.replace_all === true ? `${path}\n\nReplaces every occurrence.` : path;
      break;
    }
    case 'ExitPlanMode':
      if (typeof input.plan === 'string') return input.plan;
      break;
    case 'AskUserQuestion':
      return questionsOf(input)
        .map((q) => [q.question, ...q.options.map((o) => `• ${o.label}`)].join('\n'))
        .join('\n\n');
  }
  return JSON.stringify(input, null, 2);
}

type Decision = Record<string, unknown>;

const DENY: Decision = { behavior: 'deny', message: 'The user declined this from the Sotdae app.' };

/** The choices a phone gets, and the hook decision each one sends; null sends no decision. */
function approvalChoices(
  toolName: string,
  input: Record<string, unknown>,
  suggestions: unknown,
): { choices: ApprovalChoice[]; decide: (choiceId: string) => Decision | null } {
  if (toolName === 'AskUserQuestion') {
    const questions = questionsOf(input);
    const only = questions[0];
    // One single-choice question can be answered on the phone; anything more
    // involved stays in the terminal.
    if (questions.length !== 1 || !only || only.multiSelect || only.options.length === 0) {
      return { choices: [], decide: () => null };
    }
    const options = only.options.slice(0, 7);
    return {
      choices: [
        ...options.map((o, i): ApprovalChoice => ({ id: `o${i}`, label: label(o.label, 64, `Option ${i + 1}`), kind: 'other' })),
        // Leaves the question to Claude Code's prompt, without answering it.
        { id: 'terminal', label: 'Answer in the terminal', kind: 'other' },
      ],
      decide: (choiceId) => {
        const option = /^o\d$/.test(choiceId) ? options[Number(choiceId.slice(1))] : undefined;
        if (!option) return null;
        return { behavior: 'allow', updatedInput: { ...input, answers: { [only.question]: option.label } } };
      },
    };
  }

  const choices: ApprovalChoice[] = [{ id: 'allow', label: 'Allow', kind: 'approve' }];
  const updates = new Map<string, unknown>();
  if (toolName !== 'ExitPlanMode' && Array.isArray(suggestions)) {
    for (const suggestion of suggestions.slice(0, 4)) {
      const shown = suggestionChoice(record(suggestion));
      if (!shown) continue;
      const id = `s${updates.size}`;
      updates.set(id, suggestion);
      choices.push({ id, ...shown, kind: 'other' });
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

/** Where a permission update is saved, as the hooks reference names the destinations. */
const DESTINATIONS: Record<string, string> = {
  session: 'for the rest of this session',
  localSettings: "in this project's .claude/settings.local.json",
  projectSettings: "in this project's .claude/settings.json, shared with everyone who uses the repository",
  userSettings: 'in ~/.claude/settings.json, for every project',
};

/** Modes a phone may switch to: none that stops Claude Code from asking about commands. */
const PHONE_MODES: Record<string, string> = { acceptEdits: 'Accept file edits without asking' };

/**
 * A suggested permission update as a phone choice: a label and the scope that
 * says what it changes and where it is saved. Null for an update the phone
 * does not offer: a deny or ask rule, an unknown type or destination, a mode
 * that skips prompts, or one whose description does not fit.
 */
function suggestionChoice(suggestion: Record<string, unknown>): { label: string; scope: string } | null {
  const destination = DESTINATIONS[str(suggestion.destination) ?? ''];
  if (!destination) return null;
  let shown: { label: string; scope: string } | null = null;
  switch (suggestion.type) {
    case 'addRules': {
      if (suggestion.behavior !== 'allow' || !Array.isArray(suggestion.rules) || suggestion.rules.length === 0) return null;
      const rules = suggestion.rules.map((r) => {
        const rule = record(r);
        const tool = str(rule.toolName) ?? '?';
        const content = str(rule.ruleContent);
        return content === undefined ? `${tool} (any use)` : `${tool}(${content})`;
      });
      shown = { label: "Allow, and don't ask again", scope: `Saves the allow rule ${rules.join(', ')} ${destination}.` };
      break;
    }
    case 'addDirectories': {
      if (!Array.isArray(suggestion.directories) || suggestion.directories.length === 0) return null;
      const dirs = suggestion.directories.map((d) => str(d) ?? '?');
      shown = { label: 'Allow, and allow this directory', scope: `Gives access to ${dirs.join(', ')} ${destination}.` };
      break;
    }
    case 'setMode': {
      const mode = PHONE_MODES[str(suggestion.mode) ?? ''];
      if (!mode) return null;
      shown = { label: 'Allow, and accept edits', scope: `${mode} ${destination}.` };
      break;
    }
  }
  return shown && shown.scope.length <= MAX_CHOICE_SCOPE ? shown : null;
}

export class ClaudeAdapter implements AgentAdapter {
  readonly kind = 'claude' as const;
  readonly label = 'Claude Code';
  readonly executable = 'claude';
  private readonly hooks = new HookServer();
  private readonly phoneApprovals: boolean;

  constructor(options: ClaudeOptions = {}) {
    this.phoneApprovals = options.phoneApprovals === true;
  }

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
    const session = new ClaudeSession(options.host, options.cwd, { phoneApprovals: this.phoneApprovals });
    const unregister = this.hooks.register(options.sessionId, token, (event, reply) => session.handle(event, reply));
    const hook = { type: 'http', url: this.hooks.url(options.sessionId), headers: { Authorization: `Bearer ${token}` } };
    const permissionHook = this.phoneApprovals ? { ...hook, timeout: PERMISSION_TIMEOUT_S, statusMessage: PERMISSION_STATUS } : hook;
    const settings = {
      hooks: Object.fromEntries(HOOK_EVENTS.map((name) => [name, [{ hooks: [name === 'PermissionRequest' ? permissionHook : hook] }]])),
    };
    // The token is in a settings file only the user can read, not in the argv
    // that other local users can see, and not in the environment that every
    // command Claude Code runs would inherit.
    const dir = mkdtempSync(join(tmpdir(), 'sotdae-claude-'));
    const file = join(dir, 'settings.json');
    writeFileSync(file, JSON.stringify(settings), { mode: 0o600 });
    return {
      command: [options.executable, '--settings', file],
      env: {},
      driver: {
        prompt: (text) => session.prompt(text),
        interrupt: () => session.interrupt(),
        approve: (id, choice) => session.approve(id, choice),
        terminalInput: () => session.terminalInput(),
        close: () => {
          unregister();
          session.close();
          rmSync(dir, { recursive: true, force: true });
        },
      },
    };
  }
}
