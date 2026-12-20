// The contract between the session manager and an agent adapter. An adapter
// knows one agent CLI: how to check that the installed version has the
// documented interfaces it needs, how to start the CLI so those interfaces
// report to the host, and how to turn what they report into agent events.
//
// The CLI always runs in the session's pseudo-terminal, unmodified and under
// the user's own login, so the terminal keeps working whatever the adapter
// does. An adapter never reads or forwards the user's credentials.
import type { AgentEvent, AgentInfo, AgentKind } from '@sotdae/protocol';
import type { Logger } from '../log.ts';

/** What an adapter can do to its session. */
export interface AgentHost {
  /** Adds an event to the session's stream; the session numbers it. */
  emit(event: AgentEvent): void;
  /** Changes the agent's state in the session description. */
  setState(state: AgentInfo['state'], problem?: string): void;
  /** Types into the terminal, as the user would at the keyboard. */
  writeTerminal(data: string): void;
  log: Logger;
}

/** The result of checking an installed CLI. */
export interface ProbeResult {
  /** The CLI's own version string, when it could be read. */
  version: string | null;
  /** Why the adapter cannot run with this CLI; the terminal still works. */
  problem?: string;
}

export interface LaunchOptions {
  sessionId: string;
  /** The CLI found on the session's PATH. */
  executable: string;
  cwd: string;
  /** The session environment, for processes the adapter starts itself. */
  env: Record<string, string>;
  host: AgentHost;
}

export interface AgentLaunch {
  /** Argv for the pseudo-terminal. */
  command: string[];
  /** Variables added to the session environment. */
  env: Record<string, string>;
  driver: AgentDriver;
}

/** Requests from a phone. Each settles once the request was carried out. */
export interface AgentDriver {
  /** Sends the next prompt the way the user would. */
  prompt(text: string): Promise<void>;
  /** Stops the current turn; does nothing when the agent is idle. */
  interrupt(): Promise<void>;
  /** Answers an open approval. Throws AgentError `not_found` when it is settled. */
  approve(approvalId: string, choiceId: string): Promise<void>;
  /**
   * Someone typed into the session's terminal; runs before the input reaches
   * the agent, so an adapter can hand open requests back to the terminal.
   * Returns true when the input did that and must not reach the agent.
   */
  terminalInput?(): boolean;
  /** The session's process ended: release everything. */
  close(): void;
}

export interface AgentAdapter {
  readonly kind: AgentKind;
  readonly label: string;
  /** The program name looked up on PATH. */
  readonly executable: string;
  /** Starts what the adapter shares between sessions; called once at daemon start. */
  start?(): Promise<void>;
  close?(): Promise<void>;
  probe(executable: string, env: Record<string, string>): Promise<ProbeResult>;
  /** Called right before the terminal is spawned; must not block. */
  launch(options: LaunchOptions): AgentLaunch;
}

export class AgentError extends Error {
  override name = 'AgentError';
  readonly code: 'not_found' | 'unsupported';

  constructor(code: 'not_found' | 'unsupported', message: string) {
    super(message);
    this.code = code;
  }
}
