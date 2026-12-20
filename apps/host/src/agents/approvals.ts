// Open approvals of one session. The host settles each one exactly once:
// a phone's answer, the terminal, or the agent moving on, whichever the
// adapter sees first; `approval_resolved` reports how, and a later answer
// from a phone is refused.
import type { ApprovalEvent } from '@sotdae/protocol';
import { AgentError, type AgentHost } from './adapter.ts';

interface Open {
  event: ApprovalEvent;
  /** Delivers the phone's choice to the agent. */
  deliver: (choiceId: string) => void;
}

export class Approvals {
  private readonly open = new Map<string, Open>();
  private readonly host: AgentHost;

  constructor(host: AgentHost) {
    this.host = host;
  }

  /** Shows a new approval. `deliver` runs at most once, for a phone's answer. */
  add(event: ApprovalEvent, deliver: (choiceId: string) => void): void {
    this.open.set(event.id, { event, deliver });
    this.host.emit(event);
  }

  get size(): number {
    return this.open.size;
  }

  /** The open approvals, oldest first. */
  events(): ApprovalEvent[] {
    return [...this.open.values()].map((open) => open.event);
  }

  /** A phone's answer. */
  answer(id: string, choiceId: string): void {
    const open = this.open.get(id);
    if (!open) throw new AgentError('not_found', 'This request was already answered.');
    if (!open.event.choices.some((choice) => choice.id === choiceId)) {
      throw new AgentError('unsupported', 'This choice is not offered; answer in the terminal.');
    }
    this.open.delete(id);
    open.deliver(choiceId);
    this.host.emit({ type: 'approval_resolved', id, choiceId, by: 'phone' });
  }

  /** The request was settled elsewhere. Returns false when it was not open. */
  settle(id: string, by: 'terminal' | 'agent', choiceId: string | null = null): boolean {
    if (!this.open.delete(id)) return false;
    this.host.emit({ type: 'approval_resolved', id, choiceId, by });
    return true;
  }

  /** Settles every open approval, or those `filter` selects. */
  settleAll(by: 'terminal' | 'agent', filter: (event: ApprovalEvent) => boolean = () => true): void {
    for (const [id, open] of [...this.open]) if (filter(open.event)) this.settle(id, by);
  }
}
