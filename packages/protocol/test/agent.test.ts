// Version 2 agent events: limits that keep every event inside one Noise
// message, and compatibility with version 1 (M1) peers.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  MAX_AGENT_TEXT,
  MAX_APPROVAL_CHOICES,
  MAX_APPROVAL_DETAIL,
  MAX_CHOICE_SCOPE,
  MAX_DIFF_TEXT,
  MAX_SUMMARY_TEXT,
  chunkText,
  clip,
  type AgentEvent,
} from '../src/agent.ts';
import { utf8Encode } from '../src/bytes.ts';
import { revealUnprintable } from '../src/text.ts';
import {
  MAX_MESSAGE_BYTES,
  ProtocolError,
  decodeClientMessage,
  decodeServerMessage,
  encodeClientMessage,
  encodeServerMessage,
  negotiateVersion,
  type ClientMessage,
  type ServerMessage,
} from '../src/messages.ts';
import * as m1 from './m1/messages.ts';

const id = 'x'.repeat(128);
/** The text that costs the most bytes in JSON: every code unit becomes `\u0001`. */
const worst = (length: number) => '\u0001'.repeat(length);

const largestEvents: AgentEvent[] = [
  { type: 'turn_started', turnId: id },
  { type: 'turn_finished', turnId: id, status: 'failed', error: worst(MAX_SUMMARY_TEXT) },
  { type: 'message', id, role: 'assistant', text: worst(MAX_AGENT_TEXT), done: false },
  {
    type: 'tool',
    id,
    name: '\u{1F600}'.repeat(64),
    title: worst(MAX_SUMMARY_TEXT),
    status: 'completed',
    result: worst(MAX_SUMMARY_TEXT),
    truncated: true,
  },
  {
    type: 'diff',
    id,
    toolId: id,
    path: worst(1024),
    change: 'modify',
    unified: worst(MAX_DIFF_TEXT),
    additions: 1,
    deletions: 1,
    truncated: true,
  },
  {
    type: 'approval',
    id,
    toolId: id,
    title: '\u{1F600}'.repeat(128),
    detail: worst(MAX_APPROVAL_DETAIL),
    truncated: true,
    choices: Array.from({ length: MAX_APPROVAL_CHOICES }, (_, i) => ({
      id: `${i}`.padEnd(64, 'c'),
      label: '\u{1F600}'.repeat(32),
      kind: 'other' as const,
      scope: worst(MAX_CHOICE_SCOPE),
    })),
  },
  { type: 'approval_resolved', id, choiceId: 'c'.repeat(64), by: 'phone' },
  { type: 'error', message: worst(MAX_SUMMARY_TEXT) },
];

test('the largest agent event of each type fits in one message and round-trips', () => {
  for (const event of largestEvents) {
    const message: ServerMessage = { t: 'agent', sessionId: 'S'.repeat(64), seq: Number.MAX_SAFE_INTEGER, event };
    const bytes = encodeServerMessage(message);
    assert.ok(bytes.length <= MAX_MESSAGE_BYTES, `${event.type}: ${bytes.length} bytes`);
    assert.deepEqual(decodeServerMessage(bytes), message);
  }
});

test('agent events over their limits are refused', () => {
  const bad: unknown[] = [
    { type: 'message', id: 'm', role: 'assistant', text: 'x'.repeat(MAX_AGENT_TEXT + 1), done: true },
    { type: 'message', id: 'm', role: 'system', text: 'x', done: true },
    { type: 'tool', id: 't', name: 'Bash\x1b[2K', title: 'ls', status: 'running' },
    { type: 'diff', id: 'd', path: 'a', change: 'modify', unified: 'x'.repeat(MAX_DIFF_TEXT + 1), additions: 0, deletions: 0, truncated: false },
    { type: 'approval', id: 'a', title: 'Run', detail: '', truncated: false, choices: Array(MAX_APPROVAL_CHOICES + 1).fill({ id: 'y', label: 'Yes', kind: 'approve' }) },
    { type: 'approval', id: 'a', title: 'Run\u202e', detail: '', truncated: false, choices: [] },
    // A client must learn whether the detail it shows is complete.
    { type: 'approval', id: 'a', title: 'Run', detail: 'ls', choices: [] },
    { type: 'approval', id: 'a', title: 'Run', detail: 'x'.repeat(MAX_APPROVAL_DETAIL + 1), truncated: true, choices: [] },
    { type: 'nope' },
  ];
  for (const event of bad) {
    const bytes = utf8Encode(JSON.stringify({ t: 'agent', sessionId: 's1', seq: 1, event }));
    assert.throws(() => decodeServerMessage(bytes), ProtocolError, JSON.stringify(event).slice(0, 60));
  }
});

test('unprintable characters in text to approve are split out as visible codes', () => {
  assert.deepEqual(revealUnprintable('rm -rf ./\u202eexe.txt\u200b; echo\x1b[2K done\r\nnext\tline'), [
    { text: 'rm -rf ./' },
    { text: '\u202e', code: 'U+202E' },
    { text: 'exe.txt' },
    { text: '\u200b', code: 'U+200B' },
    { text: '; echo' },
    { text: '\x1b', code: 'U+001B' },
    { text: '[2K done' },
    { text: '\r', code: 'U+000D' },
    { text: '\nnext\tline' },
  ]);
  assert.deepEqual(revealUnprintable(''), [{ text: '' }]);
  assert.deepEqual(revealUnprintable('\u2028'), [{ text: '\u2028', code: 'U+2028' }]);
});

test('version 2 requests round-trip and are checked', () => {
  const good = [
    { t: 'approve', id: 1, sessionId: 's1', approvalId: 'a1', choiceId: 'allow' },
    { t: 'prompt', id: 2, sessionId: 's1', text: 'Fix the failing test.' },
    { t: 'interrupt', id: 3, sessionId: 's1' },
    { t: 'push', id: 4, token: { service: 'expo', token: 'ExponentPushToken[abc]' }, muted: false, mutedSessions: ['s1'] },
    { t: 'push', id: 5, token: null, muted: true, mutedSessions: [] },
    { t: 'attach', id: 6, sessionId: 's1', fromSeq: 3, streams: ['agent'] },
  ] satisfies ClientMessage[];
  for (const message of good) assert.deepEqual(decodeClientMessage(encodeClientMessage(message)), message);
  const bad = [
    { t: 'prompt', id: 1, sessionId: 's1', text: '' },
    { t: 'push', id: 1, token: { service: 'fcm', token: 'x' }, muted: false, mutedSessions: [] },
    { t: 'push', id: 1, token: { service: 'expo', token: 'has space' }, muted: false, mutedSessions: [] },
    { t: 'attach', id: 1, sessionId: 's1', streams: [] },
    { t: 'attach', id: 1, sessionId: 's1', streams: ['video'] },
  ];
  for (const message of bad) {
    assert.throws(() => decodeClientMessage(utf8Encode(JSON.stringify(message))), ProtocolError, JSON.stringify(message));
  }
});

test('a version 1 peer and a version 2 peer agree on version 1', () => {
  assert.equal(negotiateVersion([1], [1, 2]), 1);
  assert.equal(negotiateVersion([1, 2], [1]), 1);
  assert.equal(negotiateVersion([1, 2], [1, 2]), 2);
});

test('an M1 phone reads what a version 2 host sends on a version 1 connection', () => {
  // Session descriptions and presets gain optional fields; M1 ignores them.
  const session = {
    id: 's1',
    title: 'Codex',
    command: ['codex'],
    cwd: '/tmp/demo',
    createdAt: 1,
    cols: 80,
    rows: 24,
    state: 'running' as const,
    exitCode: null,
    lastSeq: 7,
    agent: { kind: 'codex' as const, version: '0.1.0', state: 'ready' as const },
  };
  const messages: ServerMessage[] = [
    { t: 'welcome', version: 1, host: { name: 'demo-mac', version: '0.2.0' }, presets: [{ id: 'codex', label: 'Codex', command: ['codex'], agent: 'codex' }] },
    { t: 'sessions', sessions: [session] },
    { t: 'attached', id: 1, session, replayFrom: 1, truncated: false },
    { t: 'output', sessionId: 's1', seq: 1, data: 'aGk=' },
    { t: 'exit', sessionId: 's1', seq: 9, exitCode: 0, signal: null },
  ];
  for (const message of messages) {
    const decoded = m1.decodeServerMessage(encodeServerMessage(message)) as { t: string };
    assert.equal(decoded.t, message.t);
  }
});

test('an M1 phone cannot read version 2 messages, so a host must not send them on version 1', () => {
  const v2Only: ServerMessage[] = [
    { t: 'agent', sessionId: 's1', seq: 2, event: { type: 'turn_started', turnId: 't1' } },
    { t: 'ack', id: 1 },
  ];
  for (const message of v2Only) assert.throws(() => m1.decodeServerMessage(encodeServerMessage(message)));
});

test('an M2 host reads every M1 request', () => {
  const requests: m1.ClientMessage[] = [
    { t: 'hello', versions: [1], client: { name: 'sotdae-android', version: '0.0.0' } },
    { t: 'list', id: 1 },
    { t: 'create', id: 2, preset: 'shell', cols: 80, rows: 24 },
    { t: 'attach', id: 3, sessionId: 's1', fromSeq: 4 },
    { t: 'detach', id: 4, sessionId: 's1' },
    { t: 'kill', id: 5, sessionId: 's1' },
    { t: 'input', sessionId: 's1', data: 'aGk=' },
    { t: 'resize', sessionId: 's1', cols: 100, rows: 30 },
    { t: 'ping', id: 6 },
  ];
  for (const request of requests) assert.deepEqual(decodeClientMessage(m1.encodeClientMessage(request)), request);
});

test('clip and chunkText never split a surrogate pair', () => {
  const text = 'a\u{1F600}b\u{1F600}';
  assert.deepEqual(clip(text, 2), { text: 'a', truncated: true });
  assert.deepEqual(clip(text, 3), { text: 'a\u{1F600}', truncated: true });
  assert.deepEqual(clip(text, 6), { text, truncated: false });
  for (let max = 2; max <= 6; max++) {
    const chunks = chunkText(text, max);
    assert.equal(chunks.join(''), text);
    for (const chunk of chunks) {
      assert.ok(chunk.length <= max);
      assert.ok(!/^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/.test(chunk), JSON.stringify(chunks));
    }
  }
  assert.deepEqual(chunkText(''), ['']);
});
