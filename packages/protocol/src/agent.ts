// Structured agent events (protocol version 2). A host adapter turns what an
// agent CLI reports through its documented interfaces into these events; they
// travel as `agent` stream messages, numbered in the same per-session sequence
// as terminal output, so a client can order and replay both together.
//
// Every text field has a size limit that keeps one event, JSON-encoded, inside
// one Noise message even when every character needs a `\uXXXX` escape. A host
// splits longer text over several `message` events and cuts tool results and
// diffs, setting `truncated`.
import { z } from 'zod';
import { printableText } from './text.ts';

/** Largest `text` of one `message` event, in UTF-16 code units. */
export const MAX_AGENT_TEXT = 8 * 1024;
/** Largest `unified` diff of one `diff` event, in UTF-16 code units. */
export const MAX_DIFF_TEXT = 8 * 1024;
/** Largest tool input summary or result summary, in UTF-16 code units. */
export const MAX_SUMMARY_TEXT = 2 * 1024;
/** Largest `detail` of one approval: the command or text a person approves. */
export const MAX_APPROVAL_DETAIL = 6 * 1024;
/** Largest `scope` of one approval choice. */
export const MAX_CHOICE_SCOPE = 256;
/** Largest number of choices on one approval request. */
export const MAX_APPROVAL_CHOICES = 8;

/** Ids the agent or the adapter chose: opaque to clients, compared for equality. */
const eventId = z.string().min(1).max(128);
const name = printableText(1, 128);
const summary = z.string().max(MAX_SUMMARY_TEXT);

export const agentKindSchema = z.enum(['claude', 'codex']);

export const turnStartedEventSchema = z.object({
  type: z.literal('turn_started'),
  turnId: eventId,
});

export const turnFinishedEventSchema = z.object({
  type: z.literal('turn_finished'),
  turnId: eventId.nullable(),
  status: z.enum(['completed', 'interrupted', 'failed']),
  /** Why a failed turn failed, for display. */
  error: summary.optional(),
});

/**
 * A chunk of a conversation message. Events with the same `id` belong to one
 * message: a client appends their `text` in sequence order. `done` marks the
 * last chunk; streaming text arrives as several chunks before it.
 */
export const messageEventSchema = z.object({
  type: z.literal('message'),
  id: eventId,
  role: z.enum(['user', 'assistant']),
  text: z.string().max(MAX_AGENT_TEXT),
  done: z.boolean(),
});

/**
 * A tool call and its progress. Later events with the same `id` replace the
 * earlier state of that call.
 */
export const toolEventSchema = z.object({
  type: z.literal('tool'),
  id: eventId,
  /** The tool, for example `Bash`, `Edit`, or an MCP tool name. */
  name,
  /** What the call does, from its input: a command line, a file path, a query. */
  title: summary,
  status: z.enum(['running', 'completed', 'failed', 'declined']),
  /** The start or end of the tool's output, for display. */
  result: summary.optional(),
  /** True when `title` or `result` was cut. */
  truncated: z.boolean().optional(),
});

/**
 * The change to one file. Later events with the same `id` replace earlier ones.
 * `unified` is a unified diff of that file without the `---`/`+++` header.
 */
export const diffEventSchema = z.object({
  type: z.literal('diff'),
  id: eventId,
  /** The tool call that made the change, when known. */
  toolId: eventId.optional(),
  /** Path relative to the session's working directory when inside it, else absolute. */
  path: z.string().min(1).max(1024),
  change: z.enum(['add', 'modify', 'delete', 'rename']),
  unified: z.string().max(MAX_DIFF_TEXT),
  additions: z.number().int().min(0),
  deletions: z.number().int().min(0),
  truncated: z.boolean(),
});

export const approvalChoiceSchema = z.object({
  /** Sent back in `approve`. */
  id: z.string().min(1).max(64),
  label: printableText(1, 64),
  /** How a client styles the button. `other` covers an agent's own options. */
  kind: z.enum(['approve', 'deny', 'other']),
  /**
   * What the choice changes beyond this one request, such as a permission
   * rule saved to the agent's settings or a mode for the rest of the session.
   * Absent for a choice that answers only this request. A client shows it
   * before the choice is sent, and renders unprintable characters visibly.
   */
  scope: z.string().min(1).max(MAX_CHOICE_SCOPE).optional(),
});

/**
 * The agent asks for permission or a decision. The host decides which side
 * may answer: `choices` lists what a phone may send, and the host settles the
 * request exactly once, reporting how with `approval_resolved`.
 */
export const approvalEventSchema = z.object({
  type: z.literal('approval'),
  id: eventId,
  toolId: eventId.optional(),
  /** What is asked, in a few words. */
  title: printableText(1, 256),
  /**
   * The command, file, or question exactly as the agent reported it. It may
   * contain control and format characters (bidi overrides, zero-width
   * characters, ANSI escapes); a client renders them visibly.
   */
  detail: z.string().max(MAX_APPROVAL_DETAIL),
  /**
   * True when `detail`, or a diff of the same tool call that shows what is
   * approved, was cut. The host then offers no `approve` or `other` choices,
   * and a client must not offer them either: the full text can only be
   * reviewed in the terminal.
   */
  truncated: z.boolean(),
  /** Empty when the request can only be answered in the terminal. */
  choices: z.array(approvalChoiceSchema).max(MAX_APPROVAL_CHOICES),
});

export const approvalResolvedEventSchema = z.object({
  type: z.literal('approval_resolved'),
  id: eventId,
  /** The choice that was taken, when the host knows it. */
  choiceId: z.string().min(1).max(64).nullable(),
  /**
   * Who answered: a phone, the agent's own prompt in the terminal, or `agent`
   * when the agent dropped the request or it was settled where the host cannot
   * tell (so a client should not word it as "nobody answered").
   */
  by: z.enum(['phone', 'terminal', 'agent']),
});

/** Something went wrong in the agent or in the adapter. */
export const agentErrorEventSchema = z.object({
  type: z.literal('error'),
  message: summary,
});

export const agentEventSchema = z.discriminatedUnion('type', [
  turnStartedEventSchema,
  turnFinishedEventSchema,
  messageEventSchema,
  toolEventSchema,
  diffEventSchema,
  approvalEventSchema,
  approvalResolvedEventSchema,
  agentErrorEventSchema,
]);

/**
 * The agent integration of a session, in its session description. `problem`
 * says why structured events are not available (for example a CLI version
 * without the interface the adapter needs); the terminal works regardless.
 */
export const agentInfoSchema = z.object({
  kind: agentKindSchema,
  /** The CLI's own version string, when it could be read. */
  version: printableText(0, 64).nullable(),
  state: z.enum(['starting', 'ready', 'unavailable']),
  problem: printableText(0, 256).optional(),
});

export type AgentKind = z.infer<typeof agentKindSchema>;
export type AgentEvent = z.infer<typeof agentEventSchema>;
export type AgentInfo = z.infer<typeof agentInfoSchema>;
export type ApprovalChoice = z.infer<typeof approvalChoiceSchema>;
export type ApprovalEvent = z.infer<typeof approvalEventSchema>;
export type ToolEvent = z.infer<typeof toolEventSchema>;
export type DiffEvent = z.infer<typeof diffEventSchema>;
export type MessageEvent = z.infer<typeof messageEventSchema>;

/**
 * Cuts `text` to at most `max` UTF-16 code units without splitting a surrogate
 * pair. Returns the kept text and whether anything was cut.
 */
export function clip(text: string, max: number): { text: string; truncated: boolean } {
  if (text.length <= max) return { text, truncated: false };
  let end = max;
  if (end > 0 && /[\uD800-\uDBFF]/.test(text[end - 1]!)) end--;
  return { text: text.slice(0, end), truncated: true };
}

/** Splits `text` into pieces of at most `max` code units without splitting a surrogate pair. */
export function chunkText(text: string, max: number = MAX_AGENT_TEXT): string[] {
  const chunks: string[] = [];
  let rest = text;
  while (rest.length > max) {
    const { text: piece } = clip(rest, max);
    chunks.push(piece);
    rest = rest.slice(piece.length);
  }
  if (rest.length > 0 || chunks.length === 0) chunks.push(rest);
  return chunks;
}
