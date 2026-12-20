import assert from 'node:assert/strict';
import { test } from 'node:test';
import { utf8Encode } from '../src/bytes.ts';
import {
  MAX_DATA_BYTES,
  ProtocolError,
  decodeClientMessage,
  decodeServerMessage,
  encodeClientMessage,
  encodeServerMessage,
  negotiateVersion,
  type ClientMessage,
  type ServerMessage,
} from '../src/messages.ts';

const session = {
  id: 's1',
  title: 'bash',
  command: ['bash', '-l'],
  cwd: '/home/me',
  createdAt: 1_700_000_000_000,
  cols: 80,
  rows: 24,
  state: 'running' as const,
  exitCode: null,
  lastSeq: 42,
};

test('every client message round-trips', () => {
  const messages: ClientMessage[] = [
    { t: 'hello', versions: [1], client: { name: 'Sotdae', version: '0.0.0' } },
    { t: 'list', id: 1 },
    { t: 'create', id: 2, preset: 'shell', cols: 80, rows: 24 },
    { t: 'create', id: 3, command: ['bash'], cwd: '/tmp', cols: 80, rows: 24 },
    { t: 'attach', id: 4, sessionId: 's1' },
    { t: 'attach', id: 5, sessionId: 's1', fromSeq: 10 },
    { t: 'detach', id: 6, sessionId: 's1' },
    { t: 'kill', id: 7, sessionId: 's1' },
    { t: 'input', sessionId: 's1', data: 'aGk=' },
    { t: 'resize', sessionId: 's1', cols: 100, rows: 30 },
    { t: 'ping', id: 8 },
  ];
  for (const message of messages) assert.deepEqual(decodeClientMessage(encodeClientMessage(message)), message);
});

test('every server message round-trips', () => {
  const messages: ServerMessage[] = [
    { t: 'welcome', version: 1, host: { name: 'mac', version: '0.0.0' }, presets: [{ id: 'shell', label: 'Shell', command: ['zsh', '-l'] }] },
    { t: 'sessions', id: 1, sessions: [session] },
    { t: 'sessions', sessions: [] },
    { t: 'created', id: 2, session },
    { t: 'attached', id: 3, session, replayFrom: 1, truncated: false },
    { t: 'detached', id: 4, sessionId: 's1' },
    { t: 'killed', id: 5, sessionId: 's1' },
    { t: 'pong', id: 6 },
    { t: 'error', id: 7, code: 'not_found', message: 'no such session' },
    { t: 'error', code: 'bad_request', message: 'bad' },
    { t: 'output', sessionId: 's1', seq: 43, data: 'G1sybQ==' },
    { t: 'exit', sessionId: 's1', seq: 44, exitCode: 0, signal: null },
  ];
  for (const message of messages) assert.deepEqual(decodeServerMessage(encodeServerMessage(message)), message);
});

test('unknown fields are dropped so newer peers can add optional fields', () => {
  const decoded = decodeClientMessage(utf8Encode(JSON.stringify({ t: 'list', id: 1, future: true })));
  assert.deepEqual(decoded, { t: 'list', id: 1 });
});

test('invalid messages are rejected with ProtocolError', () => {
  const bad: unknown[] = [
    'not an object',
    { t: 'nope', id: 1 },
    { t: 'list' },
    { t: 'list', id: -1 },
    { t: 'list', id: 1.5 },
    { t: 'attach', id: 1, sessionId: '../etc' },
    { t: 'attach', id: 1, sessionId: 's1', fromSeq: -3 },
    { t: 'input', sessionId: 's1', data: 'not base64!' },
    { t: 'input', sessionId: 's1', data: 'A'.repeat(Math.ceil(MAX_DATA_BYTES / 3) * 4 + 4) },
    { t: 'resize', sessionId: 's1', cols: 0, rows: 24 },
    { t: 'resize', sessionId: 's1', cols: 80, rows: 5000 },
    { t: 'create', id: 1, command: [], cols: 80, rows: 24 },
    { t: 'hello', versions: [], client: { name: 'x', version: '1' } },
  ];
  for (const value of bad) {
    assert.throws(() => decodeClientMessage(utf8Encode(JSON.stringify(value))), ProtocolError, JSON.stringify(value).slice(0, 80));
  }
  assert.throws(() => decodeClientMessage(utf8Encode('{')), ProtocolError);
  assert.throws(() => decodeServerMessage(new Uint8Array(70 * 1024)), ProtocolError);
});

test('encoding refuses to send an invalid message', () => {
  assert.throws(() => encodeClientMessage({ t: 'resize', sessionId: 's1', cols: -1, rows: 1 }));
});

test('negotiateVersion picks the newest common version', () => {
  assert.equal(negotiateVersion([1, 2, 3], [1, 2]), 2);
  assert.equal(negotiateVersion([1]), 1);
  assert.equal(negotiateVersion([2, 3], [1]), null);
});
