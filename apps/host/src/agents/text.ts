// Shapes agent data into agent events that fit the protocol limits: clipped
// summaries, chunked messages, and per-file unified diffs.
import { isAbsolute, relative } from 'node:path';
import {
  MAX_AGENT_TEXT,
  MAX_APPROVAL_DETAIL,
  MAX_DIFF_TEXT,
  MAX_SUMMARY_TEXT,
  chunkText,
  cleanName,
  clip,
  type ApprovalChoice,
  type ApprovalEvent,
  type DiffEvent,
  type MessageEvent,
} from '@sotdae/protocol';

/** A display name: printable, one line, at most `max` code units. */
export function label(text: string, max: number, fallback: string): string {
  return cleanName(text, max, fallback);
}

/** Text cut to MAX_SUMMARY_TEXT, keeping its start or its end. */
export function summarize(text: string, keep: 'start' | 'end' = 'start'): { text: string; truncated: boolean } {
  if (text.length <= MAX_SUMMARY_TEXT) return { text, truncated: false };
  if (keep === 'start') return clip(text, MAX_SUMMARY_TEXT);
  let start = text.length - MAX_SUMMARY_TEXT;
  if (/[\uDC00-\uDFFF]/.test(text[start]!)) start++;
  return { text: text.slice(start), truncated: true };
}

/**
 * An approval whose `detail` is the agent's text exactly. When that text had
 * to be cut, or `incomplete` says something the phone needs to review it (such
 * as the diff of the change) was cut, only deny choices stay: nobody approves
 * what they could not read.
 */
export function approvalEvent(init: {
  id: string;
  toolId?: string | undefined;
  title: string;
  detail: string;
  incomplete?: boolean;
  choices: ApprovalChoice[];
}): ApprovalEvent {
  const { text, truncated } = clip(init.detail, MAX_APPROVAL_DETAIL);
  const cut = truncated || init.incomplete === true;
  return {
    type: 'approval',
    id: init.id,
    ...(init.toolId === undefined ? {} : { toolId: init.toolId }),
    title: init.title,
    detail: text,
    truncated: cut,
    choices: cut ? init.choices.filter((choice) => choice.kind === 'deny') : init.choices,
  };
}

/** Any value as short text: strings as they are, everything else as JSON. */
export function asText(value: unknown): string {
  if (typeof value === 'string') return value;
  if (value === undefined || value === null) return '';
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

/** A path relative to `cwd` when it is inside it, else as given. */
export function displayPath(cwd: string, path: string): string {
  if (!isAbsolute(path)) return path;
  const rel = relative(cwd, path);
  return rel && !rel.startsWith('..') && !isAbsolute(rel) ? rel : path;
}

/** The events for one message: its text in chunks, `done` on the last one when finished. */
export function messageEvents(id: string, role: MessageEvent['role'], text: string, done: boolean): MessageEvent[] {
  const chunks = chunkText(text, MAX_AGENT_TEXT);
  return chunks.map((chunk, i) => ({ type: 'message', id, role, text: chunk, done: done && i === chunks.length - 1 }));
}

export interface Hunk {
  oldStart: number;
  oldLines: number;
  newStart: number;
  newLines: number;
  lines: string[];
}

export function hunksToUnified(hunks: readonly Hunk[]): string {
  let out = '';
  for (const hunk of hunks) {
    out += `@@ -${hunk.oldStart},${hunk.oldLines} +${hunk.newStart},${hunk.newLines} @@\n`;
    for (const line of hunk.lines) out += `${line}\n`;
  }
  return out;
}

function splitLines(text: string): string[] {
  if (text === '') return [];
  const lines = text.split('\n');
  if (lines.at(-1) === '') lines.pop();
  return lines;
}

/** A whole file as one hunk of added (`+`) or removed (`-`) lines. */
export function wholeFileHunk(content: string, sign: '+' | '-'): string {
  const lines = splitLines(content);
  const range = `${lines.length > 0 ? 1 : 0},${lines.length}`;
  const header = sign === '+' ? `@@ -0,0 +${range} @@` : `@@ -${range} +0,0 @@`;
  return [header, ...lines.map((line) => sign + line)].join('\n') + '\n';
}

/**
 * One hunk replacing `oldText` with `newText`. With the original file, the
 * line numbers are real; without it, the hunk starts at line 1.
 */
export function replacementHunk(oldText: string, newText: string, original?: string): string {
  const oldLines = splitLines(oldText);
  const newLines = splitLines(newText);
  let start = 1;
  const at = original?.indexOf(oldText) ?? -1;
  if (original !== undefined && at >= 0) start = original.slice(0, at).split('\n').length;
  const header = `@@ -${start},${oldLines.length} +${start},${newLines.length} @@`;
  return [header, ...oldLines.map((l) => '-' + l), ...newLines.map((l) => '+' + l)].join('\n') + '\n';
}

/** A diff event for one file, with counts taken before the diff is cut to size. */
export function diffEvent(init: {
  id: string;
  toolId?: string | undefined;
  path: string;
  change: DiffEvent['change'];
  unified: string;
}): DiffEvent {
  let additions = 0;
  let deletions = 0;
  for (const line of init.unified.split('\n')) {
    if (line.startsWith('+')) additions++;
    else if (line.startsWith('-')) deletions++;
  }
  let { text, truncated } = clip(init.unified, MAX_DIFF_TEXT);
  if (truncated) {
    // End on a whole line, so no half line is shown as part of the diff.
    const end = text.lastIndexOf('\n');
    if (end > 0) text = text.slice(0, end + 1);
  }
  return {
    type: 'diff',
    id: init.id,
    ...(init.toolId === undefined ? {} : { toolId: init.toolId }),
    path: clip(init.path, 1024).text || '?',
    change: init.change,
    unified: text,
    additions,
    deletions,
    truncated,
  };
}
