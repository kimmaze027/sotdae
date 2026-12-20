/// <reference types="node" />
// The chat's event reducer and approval flow, fed the event sequences a host
// produces: streamed messages, tool calls with diffs, approvals answered on the
// phone or in the terminal, replays after a reconnect, and the session ending.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { AgentEvent } from '@sotdae/protocol';
import { approvalOf, chatReducer, emptyChat, type ChatState } from '../src/chat/reducer.ts';
import { ChatStore, answerApproval } from '../src/chat/store.ts';

function apply(events: AgentEvent[], from = emptyChat, firstSeq = from.lastSeq + 1): ChatState {
  return chatReducer(from, { type: 'events', events: events.map((event, i) => ({ seq: firstSeq + i, event })) });
}

const approval: AgentEvent = {
  type: 'approval',
  id: 'a1',
  toolId: 't1',
  title: 'Run this command?',
  detail: 'npm test',
  truncated: false,
  choices: [
    { id: 'allow', label: 'Allow', kind: 'approve' },
    { id: 'deny', label: 'Deny', kind: 'deny' },
  ],
};

const turn: AgentEvent[] = [
  { type: 'turn_started', turnId: 'u1' },
  { type: 'message', id: 'm1', role: 'user', text: 'Fix the test', done: true },
  { type: 'message', id: 'm2', role: 'assistant', text: 'Looking at ', done: false },
  { type: 'message', id: 'm2', role: 'assistant', text: 'the test.', done: true },
  { type: 'tool', id: 't1', name: 'Bash', title: 'npm test', status: 'running' },
  approval,
];

function summary(state: ChatState): string[] {
  return state.items.map((item) => {
    switch (item.kind) {
      case 'message':
        return `${item.role}: ${item.text}${item.done ? '' : ' …'}`;
      case 'tool':
        return `tool ${item.name} ${item.status}${item.diffIds.length ? ` [${item.diffIds.join(', ')}]` : ''}`;
      case 'diff':
        return `diff ${item.diffId}`;
      case 'approval':
        return `approval ${item.id}${item.resolution ? ` by ${item.resolution.by}: ${item.resolution.choiceId}` : ''}`;
      case 'notice':
        return `${item.tone}: ${item.text}`;
    }
  });
}

test('streamed chunks join into one message and tool updates replace the call in place', () => {
  let state = apply(turn);
  assert.deepEqual(summary(state), ['user: Fix the test', 'assistant: Looking at the test.', 'tool Bash running', 'approval a1']);
  assert.equal(state.running, true);
  assert.deepEqual(state.pending, ['a1']);

  state = apply(
    [
      { type: 'approval_resolved', id: 'a1', choiceId: 'allow', by: 'terminal' },
      { type: 'tool', id: 't1', name: 'Bash', title: 'npm test', status: 'completed', result: 'ok' },
      { type: 'turn_finished', turnId: 'u1', status: 'completed' },
    ],
    state,
  );
  assert.deepEqual(summary(state), ['user: Fix the test', 'assistant: Looking at the test.', 'tool Bash completed', 'approval a1 by terminal: allow']);
  assert.equal(state.running, false);
  assert.deepEqual(state.pending, []);
});

test('a replay that overlaps what was shown changes nothing', () => {
  const state = apply(turn);
  // Re-attaching from an older sequence number replays the same events.
  const again = chatReducer(state, { type: 'events', events: turn.map((event, i) => ({ seq: 1 + i, event })) });
  assert.equal(again, state);
  // Sequence numbers of an agent-only attachment have gaps (terminal output in between).
  const later = apply([{ type: 'message', id: 'm3', role: 'assistant', text: 'Done.', done: true }], state, 40);
  assert.equal(later.lastSeq, 40);
  assert.equal(later.items.length, state.items.length + 1);
});

test('diffs attach to their tool call, file navigation keeps first-change order, and updates replace', () => {
  const diff = (id: string, path: string, toolId?: string, additions = 1): AgentEvent => ({
    type: 'diff',
    id,
    ...(toolId ? { toolId } : {}),
    path,
    change: 'modify',
    unified: '@@ -1 +1 @@\n-a\n+b\n',
    additions,
    deletions: 1,
    truncated: false,
  });
  let state = apply([
    { type: 'tool', id: 'e1', name: 'Edit', title: 'src/a.ts', status: 'running' },
    diff('d1', 'src/a.ts', 'e1'),
    diff('d2', 'src/b.ts', 'gone'),
    diff('d1', 'src/a.ts', 'e1', 5),
  ]);
  assert.deepEqual(summary(state), ['tool Edit running [d1]', 'diff d2']);
  assert.deepEqual(state.diffOrder, ['d1', 'd2']);
  assert.equal(state.diffs.get('d1')?.additions, 5);
  // A tool update keeps the diffs found so far.
  state = apply([{ type: 'tool', id: 'e1', name: 'Edit', title: 'src/a.ts', status: 'completed' }], state);
  assert.deepEqual(summary(state), ['tool Edit completed [d1]', 'diff d2']);
});

test('failed and stopped turns and agent errors show as notices; completed turns do not', () => {
  const state = apply([
    { type: 'turn_started', turnId: 'u1' },
    { type: 'turn_finished', turnId: 'u1', status: 'completed' },
    { type: 'turn_started', turnId: 'u2' },
    { type: 'turn_finished', turnId: 'u2', status: 'interrupted' },
    { type: 'turn_started', turnId: 'u3' },
    { type: 'turn_finished', turnId: 'u3', status: 'failed', error: 'rate limited' },
    { type: 'error', message: 'Hook endpoint closed' },
  ]);
  assert.deepEqual(summary(state), ['info: Stopped.', 'error: Turn failed: rate limited', 'error: Hook endpoint closed']);
});

test('the end of the session closes approvals nobody answered and stops the turn', () => {
  let state = apply(turn);
  state = chatReducer(state, { type: 'exit', seq: state.lastSeq + 3 });
  assert.equal(state.exited, true);
  assert.equal(state.running, false);
  assert.deepEqual(state.pending, []);
  assert.deepEqual(approvalOf(state, 'a1')?.resolution, { choiceId: null, by: 'agent' });
  // Replaying the exit after a reconnect does nothing more.
  assert.equal(chatReducer(state, { type: 'exit', seq: state.lastSeq }), state);
});

test('a missing stretch of history is announced in place', () => {
  const first = chatReducer(emptyChat, { type: 'gap' });
  assert.deepEqual(summary(first), ['info: Earlier parts of this conversation are no longer on the computer.']);
  const later = chatReducer(apply(turn), { type: 'gap' });
  assert.equal(summary(later).at(-1), 'info: Some events were missed while disconnected.');
  // The open approval may have been answered among the missed events.
  assert.equal(approvalOf(later, 'a1')?.stale, true);
  assert.equal(approvalOf(apply(turn), 'a1')?.stale, false);
});

function storeWith(events: AgentEvent[]): ChatStore {
  const store = new ChatStore();
  events.forEach((event, i) => store.event(i + 1, event));
  store.flush();
  return store;
}

test('events queued within one batch render once, in order with the exit', () => {
  const store = new ChatStore();
  let renders = 0;
  store.subscribe(() => renders++);
  turn.forEach((event, i) => store.event(i + 1, event));
  store.exit(turn.length + 1);
  store.event(turn.length + 2, { type: 'message', id: 'late', role: 'assistant', text: 'x', done: true });
  assert.equal(renders, 0);
  store.flush();
  assert.equal(renders, 1);
  assert.equal(store.getState().exited, true);
  // The event numbered after the exit is still applied after it.
  assert.equal(store.getState().lastSeq, turn.length + 2);
});

test('an answer from the phone shows as sending until the host reports it', async () => {
  const store = storeWith(turn);
  const sent: string[] = [];
  let release!: () => void;
  const answering = answerApproval(store, 'a1', 'allow', (id, choice) => {
    sent.push(`${id}:${choice}`);
    return new Promise((resolve) => (release = resolve));
  });
  assert.equal(approvalOf(store.getState(), 'a1')?.sending, 'allow');
  // A second tap while sending sends nothing.
  assert.equal(await answerApproval(store, 'a1', 'deny', async () => assert.fail('sent twice')), false);
  release();
  assert.equal(await answering, true);
  assert.deepEqual(sent, ['a1:allow']);
  // Acknowledged, but not resolved until the host says who answered.
  assert.equal(approvalOf(store.getState(), 'a1')?.resolution, null);
  store.event(10, { type: 'approval_resolved', id: 'a1', choiceId: 'allow', by: 'phone' });
  store.flush();
  const settled = approvalOf(store.getState(), 'a1');
  assert.deepEqual(settled?.resolution, { choiceId: 'allow', by: 'phone' });
  assert.equal(settled?.sending, null);
  assert.deepEqual(store.getState().pending, []);
});

test('a refused answer says why and can be tried again', async () => {
  const store = storeWith(turn);
  await answerApproval(store, 'a1', 'allow', async () => {
    throw new Error('Connection closed');
  });
  const failed = approvalOf(store.getState(), 'a1');
  assert.equal(failed?.sending, null);
  assert.equal(failed?.failure, 'Connection closed');
  assert.equal(await answerApproval(store, 'a1', 'deny', async () => {}), true);
  assert.equal(approvalOf(store.getState(), 'a1')?.failure, null);
});

test('when the terminal answers first, the late refusal of the phone answer is not an error', async () => {
  const store = storeWith(turn);
  await answerApproval(store, 'a1', 'deny', async () => {
    // The terminal's answer reaches the phone before the host's refusal.
    store.event(20, { type: 'approval_resolved', id: 'a1', choiceId: 'allow', by: 'terminal' });
    throw new Error('Nothing is waiting for this answer.');
  });
  const settled = approvalOf(store.getState(), 'a1');
  assert.deepEqual(settled?.resolution, { choiceId: 'allow', by: 'terminal' });
  assert.equal(settled?.failure, null);
  // Nothing is left to answer.
  assert.equal(await answerApproval(store, 'a1', 'allow', async () => assert.fail('sent after resolution')), false);
});

test('only the choices the agent offered can be sent', async () => {
  const store = storeWith(turn);
  assert.equal(await answerApproval(store, 'a1', 'always', async () => assert.fail('sent')), false);
  assert.equal(await answerApproval(store, 'nope', 'allow', async () => assert.fail('sent')), false);
});

test('a request whose detail was cut keeps only its deny choices, so it cannot be approved', async () => {
  const cut: AgentEvent = {
    ...approval,
    detail: 'echo ok',
    truncated: true,
    choices: [
      { id: 'allow', label: 'Allow', kind: 'approve' },
      { id: 'always', label: "Allow, and don't ask again", kind: 'other', scope: 'Saves a rule.' },
      { id: 'deny', label: 'Deny', kind: 'deny' },
    ],
  };
  const store = storeWith([cut]);
  assert.deepEqual(approvalOf(store.getState(), 'a1')?.choices.map((c) => c.id), ['deny']);
  assert.equal(await answerApproval(store, 'a1', 'allow', async () => assert.fail('sent')), false);
  assert.equal(await answerApproval(store, 'a1', 'always', async () => assert.fail('sent')), false);
});
