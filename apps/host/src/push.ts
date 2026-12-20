// Push notifications: tells a paired phone that is not connected when an agent
// waits for an approval or a turn ends. Payloads say only what happened and
// which host and session, as opaque ids; the phone fetches the content over
// the encrypted channel once the user opens the app (docs/privacy.md).
//
// Delivery goes through the Expo push service, which forwards to Firebase
// Cloud Messaging or the Apple Push Notification service. The host needs no
// credentials for it: the phone's push token is the address.
import { existsSync, readFileSync } from 'node:fs';
import { z } from 'zod';
import type { AgentEvent, PushSettings } from '@sotdae/protocol';
import type { Logger } from './log.ts';
import { ensurePrivateFile, writePrivateFile } from './state.ts';

export const EXPO_PUSH_URL = 'https://exp.host/--/api/v2/push/send';
/** Wait this long before sending, so what the user handles at the keyboard needs no push. */
export const DEFAULT_PUSH_DELAY_MS = 3000;
const SEND_TIMEOUT_MS = 10_000;
/** Most messages per request to the Expo push service. */
const BATCH = 100;

/** What a notification is about. The phone words it; the host sends only this. */
export type PushKind = 'approval' | 'finished' | 'failed';

const TEXT: Record<PushKind, { title: string; body: string }> = {
  approval: { title: 'Approval needed', body: 'An agent is waiting for your answer.' },
  finished: { title: 'Turn finished', body: 'An agent finished its turn.' },
  failed: { title: 'Turn failed', body: 'An agent stopped with an error.' },
};

export interface PushMessage {
  to: string;
  title: string;
  body: string;
  data: { type: PushKind; hostId: string; sessionId: string };
  priority: 'high';
  sound: 'default';
  channelId: 'agents';
}

/** Per message, in order: sent, or why not. `unregistered`: the token is gone for good. */
export type PushResult = { ok: true } | { ok: false; unregistered: boolean; error: string };

export interface PushSender {
  send(messages: PushMessage[]): Promise<PushResult[]>;
}

const ticketSchema = z.union([
  z.object({ status: z.literal('ok') }),
  z.object({
    status: z.literal('error'),
    message: z.string().optional(),
    details: z.object({ error: z.string().optional() }).optional(),
  }),
]);
const responseSchema = z.object({ data: z.array(ticketSchema) });

/** Sends through the Expo push service's documented HTTP/2 JSON API. */
export class ExpoPushSender implements PushSender {
  private readonly url: string;

  constructor(url = EXPO_PUSH_URL) {
    this.url = url;
  }

  async send(messages: PushMessage[]): Promise<PushResult[]> {
    const results: PushResult[] = [];
    for (let i = 0; i < messages.length; i += BATCH) {
      const batch = messages.slice(i, i + BATCH);
      try {
        results.push(...(await this.post(batch)));
      } catch (error) {
        const failed: PushResult = { ok: false, unregistered: false, error: (error as Error).message };
        results.push(...batch.map(() => failed));
      }
    }
    return results;
  }

  private async post(messages: PushMessage[]): Promise<PushResult[]> {
    const response = await fetch(this.url, {
      method: 'POST',
      headers: { accept: 'application/json', 'content-type': 'application/json' },
      body: JSON.stringify(messages),
      signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
    });
    if (!response.ok) throw new Error(`push service answered HTTP ${response.status}`);
    const { data } = responseSchema.parse(await response.json());
    if (data.length !== messages.length) throw new Error('push service answered for a different number of messages');
    return data.map((ticket) =>
      ticket.status === 'ok'
        ? { ok: true }
        : {
            ok: false,
            unregistered: ticket.details?.error === 'DeviceNotRegistered',
            error: ticket.details?.error ?? ticket.message ?? 'unknown error',
          },
    );
  }
}

const settingsSchema = z.object({
  token: z.object({ service: z.literal('expo'), token: z.string() }).nullable(),
  muted: z.boolean(),
  mutedSessions: z.array(z.string()),
});
const fileSchema = z.object({ version: z.literal(1), devices: z.record(z.string(), settingsSchema) });

/** Each paired device's push settings, in a 0600 file next to the device list. */
export class PushStore {
  private readonly file: string;
  private readonly devices: Map<string, PushSettings>;

  constructor(file: string, log: Logger) {
    this.file = file;
    this.devices = new Map();
    if (!existsSync(file)) return;
    try {
      if (ensurePrivateFile(file)) log.warn(`${file} was readable by others; tightened it to 0600.`);
      const parsed = fileSchema.parse(JSON.parse(readFileSync(file, 'utf8')));
      for (const [id, settings] of Object.entries(parsed.devices)) this.devices.set(id, settings);
    } catch (error) {
      // Only notification settings: phones send theirs again on their next connection.
      log.warn(`ignoring unreadable push settings in ${file}: ${(error as Error).message}`);
    }
  }

  get(deviceId: string): PushSettings | undefined {
    return this.devices.get(deviceId);
  }

  entries(): [string, PushSettings][] {
    return [...this.devices];
  }

  set(deviceId: string, settings: PushSettings): void {
    this.devices.set(deviceId, { token: settings.token, muted: settings.muted, mutedSessions: [...settings.mutedSessions] });
    this.save();
  }

  /** Forgets a device; returns whether it had settings. */
  remove(deviceId: string): boolean {
    if (!this.devices.delete(deviceId)) return false;
    this.save();
    return true;
  }

  /** Drops a token the push service no longer accepts, unless the phone sent a new one meanwhile. */
  dropToken(deviceId: string, token: string): void {
    const settings = this.devices.get(deviceId);
    if (settings?.token?.token !== token) return;
    this.devices.set(deviceId, { ...settings, token: null });
    this.save();
  }

  private save(): void {
    writePrivateFile(this.file, `${JSON.stringify({ version: 1, devices: Object.fromEntries(this.devices) }, null, 2)}\n`);
  }
}

export interface NotifierOptions {
  hostId: string;
  store: PushStore;
  sender: PushSender;
  /** Ids of the devices paired now; settings of others are dropped. */
  pairedDevices: () => ReadonlySet<string>;
  /** A device with an open connection sees events live and gets no push. */
  isConnected: (deviceId: string) => boolean;
  log: Logger;
  delayMs?: number;
}

interface Pending {
  kind: PushKind;
  timer: ReturnType<typeof setTimeout>;
  /** For `approval`: the requests still open. */
  approvals: Set<string>;
}

/**
 * Turns agent events into at most one pending notification per session. A
 * notification waits `delayMs` and is dropped when what it reports is over by
 * then: the approval was answered, or the next turn started.
 */
export class Notifier {
  private readonly options: NotifierOptions;
  private readonly delayMs: number;
  private readonly pending = new Map<string, Pending>();
  private readonly sending = new Set<Promise<void>>();

  constructor(options: NotifierOptions) {
    this.options = options;
    this.delayMs = options.delayMs ?? DEFAULT_PUSH_DELAY_MS;
  }

  onAgentEvent(sessionId: string, event: AgentEvent): void {
    const pending = this.pending.get(sessionId);
    switch (event.type) {
      case 'approval':
        if (pending?.kind === 'approval') pending.approvals.add(event.id);
        else this.schedule(sessionId, 'approval', event.id);
        return;
      case 'approval_resolved':
        if (pending?.kind !== 'approval') return;
        pending.approvals.delete(event.id);
        if (pending.approvals.size === 0) this.cancel(sessionId);
        return;
      case 'turn_started':
        if (pending && pending.kind !== 'approval') this.cancel(sessionId);
        return;
      case 'turn_finished':
        if (event.status === 'interrupted') {
          // The user stopped it, so they know; an approval it left open is moot.
          this.cancel(sessionId);
        } else {
          this.schedule(sessionId, event.status === 'completed' ? 'finished' : 'failed');
        }
        return;
      default:
        return;
    }
  }

  /** Cancels what is pending and waits for sends in flight. */
  async close(): Promise<void> {
    for (const sessionId of [...this.pending.keys()]) this.cancel(sessionId);
    await Promise.all(this.sending);
  }

  private schedule(sessionId: string, kind: PushKind, approvalId?: string): void {
    this.cancel(sessionId);
    const timer = setTimeout(() => {
      this.pending.delete(sessionId);
      const sending = this.send(sessionId, kind)
        .catch((error: unknown) => this.options.log.error(`push for session ${sessionId} failed: ${String(error)}`))
        .finally(() => this.sending.delete(sending));
      this.sending.add(sending);
    }, this.delayMs);
    timer.unref();
    this.pending.set(sessionId, { kind, timer, approvals: new Set(approvalId === undefined ? [] : [approvalId]) });
  }

  /** Whether a notification about the session waits to be sent; for tests. */
  isPending(sessionId: string): boolean {
    return this.pending.has(sessionId);
  }

  private cancel(sessionId: string): void {
    const pending = this.pending.get(sessionId);
    if (!pending) return;
    clearTimeout(pending.timer);
    this.pending.delete(sessionId);
  }

  private async send(sessionId: string, kind: PushKind): Promise<void> {
    const { store, sender, log, hostId } = this.options;
    const paired = this.options.pairedDevices();
    const targets: { deviceId: string; token: string }[] = [];
    for (const [deviceId, settings] of store.entries()) {
      if (!paired.has(deviceId)) {
        store.remove(deviceId);
        continue;
      }
      if (!settings.token || settings.muted || settings.mutedSessions.includes(sessionId)) continue;
      if (this.options.isConnected(deviceId)) continue;
      targets.push({ deviceId, token: settings.token.token });
    }
    if (targets.length === 0) return;
    const messages = targets.map(
      ({ token }): PushMessage => ({
        to: token,
        ...TEXT[kind],
        data: { type: kind, hostId, sessionId },
        priority: 'high',
        sound: 'default',
        channelId: 'agents',
      }),
    );
    const results = await sender.send(messages);
    results.forEach((result, i) => {
      const target = targets[i]!;
      if (result.ok) return;
      if (result.unregistered) {
        log.info(`push token of device ${target.deviceId} is no longer registered; dropped it`);
        store.dropToken(target.deviceId, target.token);
      } else {
        log.warn(`push to device ${target.deviceId} failed: ${result.error}`);
      }
    });
  }
}
