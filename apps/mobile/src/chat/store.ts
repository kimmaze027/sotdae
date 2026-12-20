// Holds the conversation of each agent session the phone has opened, so that
// switching between the chat and the terminal, or reconnecting, resumes from
// the last event shown instead of starting over. No React Native imports: the
// approval flow is tested under `node --test`.
import type { AgentEvent } from '@sotdae/protocol';
import { approvalOf, chatReducer, emptyChat, type ChatAction, type ChatState } from './reducer.ts';

/** Events that arrive within this window are applied in one render. */
const BATCH_MS = 32;
/** Conversations kept in memory; the oldest opened is dropped first. */
const MAX_STORES = 16;

type Listener = () => void;

export class ChatStore {
  private state: ChatState = emptyChat;
  private readonly listeners = new Set<Listener>();
  private queue: ChatAction[] = [];
  /** The events of the last queued `events` action, still open for more. */
  private batch: { seq: number; event: AgentEvent }[] | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;

  getState = (): ChatState => this.state;

  subscribe = (listener: Listener): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  /** Queues an agent event; streamed text comes in many small ones. */
  event(seq: number, event: AgentEvent): void {
    if (this.batch) this.batch.push({ seq, event });
    else {
      this.batch = [{ seq, event }];
      this.queue.push({ type: 'events', events: this.batch });
    }
    this.timer ??= setTimeout(this.flush, BATCH_MS);
  }

  /** Queues the end of the session, after the events before it. */
  exit(seq: number): void {
    this.batch = null;
    this.queue.push({ type: 'exit', seq });
    this.timer ??= setTimeout(this.flush, BATCH_MS);
  }

  /** Applies a local action right away, after anything queued. */
  dispatch(action: ChatAction): void {
    this.batch = null;
    this.queue.push(action);
    this.flush();
  }

  /** Applies everything queued. */
  flush = (): void => {
    clearTimeout(this.timer ?? undefined);
    this.timer = null;
    this.batch = null;
    if (this.queue.length === 0) return;
    let next = this.state;
    for (const action of this.queue) next = chatReducer(next, action);
    this.queue = [];
    if (next === this.state) return;
    this.state = next;
    for (const listener of this.listeners) listener();
  };
}

/**
 * Sends this phone's answer to an approval. The card shows the choice as
 * sending until the host reports who answered; if the request fails, it says
 * why, unless the terminal answered first, which the resolution shows anyway.
 * Returns false when there is nothing to answer.
 */
export async function answerApproval(
  store: ChatStore,
  id: string,
  choiceId: string,
  send: (approvalId: string, choiceId: string) => Promise<void>,
): Promise<boolean> {
  store.flush();
  const approval = approvalOf(store.getState(), id);
  if (!approval || approval.resolution || approval.sending !== null) return false;
  if (!approval.choices.some((c) => c.id === choiceId)) return false;
  store.dispatch({ type: 'answering', id, choiceId });
  try {
    await send(id, choiceId);
  } catch (error) {
    store.dispatch({ type: 'answer_failed', id, message: error instanceof Error ? error.message : String(error) });
  }
  return true;
}

const stores = new Map<string, ChatStore>();

/** The conversation of one session on one host, kept while the app runs. */
export function chatStore(hostId: string, sessionId: string): ChatStore {
  const key = `${hostId}/${sessionId}`;
  let store = stores.get(key);
  if (store) {
    // Most recently used last.
    stores.delete(key);
  } else {
    store = new ChatStore();
    if (stores.size >= MAX_STORES) stores.delete(stores.keys().next().value!);
  }
  stores.set(key, store);
  return store;
}
