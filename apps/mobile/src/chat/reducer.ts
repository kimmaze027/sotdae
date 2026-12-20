// The conversation of one agent session, built from the host's agent events.
// Pure: events and local actions go in, a new state comes out, so the logic
// runs under `node --test` without React Native.
//
// Events carry the session's sequence numbers. They are applied in order, and
// one already applied (a replay overlapping what was shown) is skipped, so
// reconnecting and re-attaching from `lastSeq + 1` never duplicates anything.
import type { AgentEvent, ApprovalChoice, DiffEvent, ToolEvent } from '@sotdae/protocol';

export interface MessageItem {
  kind: 'message';
  key: string;
  role: 'user' | 'assistant';
  text: string;
  done: boolean;
}

export interface ToolItem {
  kind: 'tool';
  key: string;
  name: string;
  title: string;
  status: ToolEvent['status'];
  result?: string;
  truncated?: boolean;
  /** The files this call changed, as diff ids. */
  diffIds: string[];
}

/** A file change the host could not tie to a tool call it reported. */
export interface DiffItem {
  kind: 'diff';
  key: string;
  diffId: string;
}

export interface ApprovalItem {
  kind: 'approval';
  key: string;
  id: string;
  title: string;
  detail: string;
  /** The host cut `detail`, or something needed to review it; only deny choices are kept. */
  truncated: boolean;
  choices: ApprovalChoice[];
  /** Events were missed since it arrived, so it may have been answered meanwhile. */
  stale: boolean;
  /** Set once the host reports who answered. */
  resolution: { choiceId: string | null; by: 'phone' | 'terminal' | 'agent' } | null;
  /** The choice this phone sent, while the host has not confirmed it. */
  sending: string | null;
  /** Why this phone's answer did not go through. */
  failure: string | null;
}

export interface NoticeItem {
  kind: 'notice';
  key: string;
  tone: 'info' | 'error';
  text: string;
}

export type ChatItem = MessageItem | ToolItem | DiffItem | ApprovalItem | NoticeItem;

export interface ChatState {
  /** Oldest first. */
  items: readonly ChatItem[];
  /** Item key to its position in `items`. */
  index: ReadonlyMap<string, number>;
  /** Latest version of each file change, by diff id. */
  diffs: ReadonlyMap<string, DiffEvent>;
  /** Diff ids in the order the files were first changed, for file navigation. */
  diffOrder: readonly string[];
  /** Highest sequence number applied. */
  lastSeq: number;
  /** Whether the agent is working on a turn. */
  running: boolean;
  /** Approvals nobody has answered yet, oldest first. */
  pending: readonly string[];
  /** The session's process ended. */
  exited: boolean;
}

export type ChatAction =
  /** Agent events in sequence order, as they arrived. */
  | { type: 'events'; events: readonly { seq: number; event: AgentEvent }[] }
  /** The session's process ended. */
  | { type: 'exit'; seq: number }
  /** The host no longer had every event asked for. */
  | { type: 'gap' }
  /** This phone sent `choiceId` for an approval. */
  | { type: 'answering'; id: string; choiceId: string }
  /** The host refused or never got this phone's answer. */
  | { type: 'answer_failed'; id: string; message: string };

export const emptyChat: ChatState = {
  items: [],
  index: new Map(),
  diffs: new Map(),
  diffOrder: [],
  lastSeq: 0,
  running: false,
  pending: [],
  exited: false,
};

const approvalKey = (id: string) => `a:${id}`;

/** Copy-on-write view of a state while one action is applied. */
class Draft {
  items: ChatItem[] | null = null;
  index: Map<string, number> | null = null;
  diffs: Map<string, DiffEvent> | null = null;
  diffOrder: string[] | null = null;
  pending: string[] | null = null;
  lastSeq: number;
  running: boolean;
  exited: boolean;
  private readonly base: ChatState;

  constructor(base: ChatState) {
    this.base = base;
    this.lastSeq = base.lastSeq;
    this.running = base.running;
    this.exited = base.exited;
  }

  get(key: string): ChatItem | undefined {
    const at = (this.index ?? this.base.index).get(key);
    return at === undefined ? undefined : (this.items ?? this.base.items)[at];
  }

  put(item: ChatItem): void {
    this.items ??= [...this.base.items];
    this.index ??= new Map(this.base.index);
    const at = this.index.get(item.key);
    if (at === undefined) {
      this.index.set(item.key, this.items.length);
      this.items.push(item);
    } else {
      this.items[at] = item;
    }
  }

  putDiff(diff: DiffEvent): boolean {
    this.diffs ??= new Map(this.base.diffs);
    const known = this.diffs.has(diff.id);
    this.diffs.set(diff.id, diff);
    if (!known) {
      this.diffOrder ??= [...this.base.diffOrder];
      this.diffOrder.push(diff.id);
    }
    return !known;
  }

  setPending(update: (pending: readonly string[]) => string[]): void {
    this.pending = update(this.pending ?? this.base.pending);
  }

  done(): ChatState {
    const changed =
      this.items !== null ||
      this.diffs !== null ||
      this.pending !== null ||
      this.lastSeq !== this.base.lastSeq ||
      this.running !== this.base.running ||
      this.exited !== this.base.exited;
    if (!changed) return this.base;
    return {
      items: this.items ?? this.base.items,
      index: this.index ?? this.base.index,
      diffs: this.diffs ?? this.base.diffs,
      diffOrder: this.diffOrder ?? this.base.diffOrder,
      lastSeq: this.lastSeq,
      running: this.running,
      pending: this.pending ?? this.base.pending,
      exited: this.exited,
    };
  }
}

function applyEvent(draft: Draft, seq: number, event: AgentEvent): void {
  switch (event.type) {
    case 'turn_started':
      draft.running = true;
      return;
    case 'turn_finished':
      draft.running = false;
      if (event.status === 'interrupted') {
        draft.put({ kind: 'notice', key: `n:${seq}`, tone: 'info', text: 'Stopped.' });
      } else if (event.status === 'failed') {
        draft.put({ kind: 'notice', key: `n:${seq}`, tone: 'error', text: event.error ? `Turn failed: ${event.error}` : 'Turn failed.' });
      }
      return;
    case 'message': {
      const key = `m:${event.id}`;
      const known = draft.get(key);
      const text = known?.kind === 'message' ? known.text + event.text : event.text;
      draft.put({ kind: 'message', key, role: event.role, text, done: event.done });
      return;
    }
    case 'tool': {
      const key = `t:${event.id}`;
      const known = draft.get(key);
      draft.put({
        kind: 'tool',
        key,
        name: event.name,
        title: event.title,
        status: event.status,
        ...(event.result === undefined ? {} : { result: event.result }),
        ...(event.truncated === undefined ? {} : { truncated: event.truncated }),
        diffIds: known?.kind === 'tool' ? known.diffIds : [],
      });
      return;
    }
    case 'diff': {
      const isNew = draft.putDiff(event);
      if (!isNew) return;
      const tool = event.toolId === undefined ? undefined : draft.get(`t:${event.toolId}`);
      if (tool?.kind === 'tool') draft.put({ ...tool, diffIds: [...tool.diffIds, event.id] });
      else draft.put({ kind: 'diff', key: `d:${event.id}`, diffId: event.id });
      return;
    }
    case 'approval': {
      const key = approvalKey(event.id);
      const known = draft.get(key);
      const resolution = known?.kind === 'approval' ? known.resolution : null;
      draft.put({
        kind: 'approval',
        key,
        id: event.id,
        title: event.title,
        detail: event.detail,
        truncated: event.truncated,
        // Nobody approves what they could not read in full, whatever the host offers.
        choices: event.truncated ? event.choices.filter((c) => c.kind === 'deny') : event.choices,
        stale: false,
        resolution,
        sending: known?.kind === 'approval' ? known.sending : null,
        failure: known?.kind === 'approval' ? known.failure : null,
      });
      if (!resolution) draft.setPending((p) => (p.includes(event.id) ? [...p] : [...p, event.id]));
      return;
    }
    case 'approval_resolved': {
      const known = draft.get(approvalKey(event.id));
      if (known?.kind === 'approval') {
        draft.put({ ...known, resolution: { choiceId: event.choiceId, by: event.by }, sending: null, failure: null });
      }
      draft.setPending((p) => p.filter((id) => id !== event.id));
      return;
    }
    case 'error':
      draft.put({ kind: 'notice', key: `n:${seq}`, tone: 'error', text: event.message });
      return;
  }
}

export function chatReducer(state: ChatState, action: ChatAction): ChatState {
  const draft = new Draft(state);
  switch (action.type) {
    case 'events':
      for (const { seq, event } of action.events) {
        if (seq <= draft.lastSeq) continue; // Already applied: replay overlap.
        draft.lastSeq = seq;
        applyEvent(draft, seq, event);
      }
      break;
    case 'exit':
      if (action.seq <= draft.lastSeq && draft.exited) break;
      draft.lastSeq = Math.max(draft.lastSeq, action.seq);
      draft.running = false;
      draft.exited = true;
      // The host settles open approvals before `exit`; anything still open
      // cannot be answered any more.
      for (const id of draft.pending ?? state.pending) {
        const known = draft.get(approvalKey(id));
        if (known?.kind === 'approval') draft.put({ ...known, resolution: { choiceId: null, by: 'agent' }, sending: null });
      }
      draft.setPending(() => []);
      break;
    case 'gap':
      for (const id of draft.pending ?? state.pending) {
        const known = draft.get(approvalKey(id));
        if (known?.kind === 'approval' && !known.resolution) draft.put({ ...known, stale: true });
      }
      draft.put({
        kind: 'notice',
        key: `n:gap:${state.lastSeq}:${state.items.length}`,
        tone: 'info',
        text:
          state.lastSeq === 0
            ? 'Earlier parts of this conversation are no longer on the computer.'
            : 'Some events were missed while disconnected.',
      });
      break;
    case 'answering': {
      const known = draft.get(approvalKey(action.id));
      if (known?.kind !== 'approval' || known.resolution) break;
      draft.put({ ...known, sending: action.choiceId, failure: null });
      break;
    }
    case 'answer_failed': {
      const known = draft.get(approvalKey(action.id));
      // An answer refused because the terminal was faster is not a failure:
      // the resolution says what happened.
      if (known?.kind !== 'approval' || known.resolution) break;
      draft.put({ ...known, sending: null, failure: action.message });
      break;
    }
  }
  return draft.done();
}

/** The approval with this id, if the conversation has it. */
export function approvalOf(state: ChatState, id: string): ApprovalItem | undefined {
  const at = state.index.get(approvalKey(id));
  const item = at === undefined ? undefined : state.items[at];
  return item?.kind === 'approval' ? item : undefined;
}
