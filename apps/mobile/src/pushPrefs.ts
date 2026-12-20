// Which notifications the user muted, what each host is told, and where a
// tapped notification leads. Pure, so it runs under `node --test`.
import type { PushSettings } from '@sotdae/protocol';

/** The protocol's limit on muted sessions per host. */
export const MAX_MUTED_SESSIONS = 256;
const SESSION_ID = /^[A-Za-z0-9_-]{1,64}$/;

export interface PushPrefs {
  mutedHosts: string[];
  /** Per host id. */
  mutedSessions: Record<string, string[]>;
}

export const EMPTY_PREFS: PushPrefs = { mutedHosts: [], mutedSessions: {} };

/** Reads stored preferences; anything unreadable counts as nothing muted. */
export function parsePrefs(raw: string | null): PushPrefs {
  if (!raw) return EMPTY_PREFS;
  try {
    const value = JSON.parse(raw) as Partial<PushPrefs>;
    const mutedHosts = Array.isArray(value.mutedHosts) ? value.mutedHosts.filter((id) => typeof id === 'string') : [];
    const mutedSessions: Record<string, string[]> = {};
    if (value.mutedSessions && typeof value.mutedSessions === 'object') {
      for (const [hostId, ids] of Object.entries(value.mutedSessions)) {
        if (Array.isArray(ids)) mutedSessions[hostId] = ids.filter((id) => typeof id === 'string' && SESSION_ID.test(id));
      }
    }
    return { mutedHosts, mutedSessions };
  } catch {
    return EMPTY_PREFS;
  }
}

export function isHostMuted(prefs: PushPrefs, hostId: string): boolean {
  return prefs.mutedHosts.includes(hostId);
}

export function isSessionMuted(prefs: PushPrefs, hostId: string, sessionId: string): boolean {
  return prefs.mutedSessions[hostId]?.includes(sessionId) ?? false;
}

export function setHostMuted(prefs: PushPrefs, hostId: string, muted: boolean): PushPrefs {
  const others = prefs.mutedHosts.filter((id) => id !== hostId);
  return { ...prefs, mutedHosts: muted ? [...others, hostId] : others };
}

/** Mutes or unmutes a session; past the limit, the oldest mute is dropped. */
export function setSessionMuted(prefs: PushPrefs, hostId: string, sessionId: string, muted: boolean): PushPrefs {
  const others = (prefs.mutedSessions[hostId] ?? []).filter((id) => id !== sessionId);
  const next = muted ? [...others, sessionId].slice(-MAX_MUTED_SESSIONS) : others;
  return withSessions(prefs, hostId, next);
}

/** Drops mutes of sessions the host no longer has. */
export function pruneSessions(prefs: PushPrefs, hostId: string, liveSessionIds: readonly string[]): PushPrefs {
  const muted = prefs.mutedSessions[hostId];
  if (!muted) return prefs;
  const kept = muted.filter((id) => liveSessionIds.includes(id));
  return kept.length === muted.length ? prefs : withSessions(prefs, hostId, kept);
}

/** Forgets a host that was removed from the phone. */
export function forgetHost(prefs: PushPrefs, hostId: string): PushPrefs {
  return withSessions(setHostMuted(prefs, hostId, false), hostId, []);
}

function withSessions(prefs: PushPrefs, hostId: string, ids: string[]): PushPrefs {
  const mutedSessions = { ...prefs.mutedSessions };
  if (ids.length > 0) mutedSessions[hostId] = ids;
  else delete mutedSessions[hostId];
  return { ...prefs, mutedSessions };
}

/** What one host is told: where to push (if anywhere) and what not to push. */
export function settingsFor(prefs: PushPrefs, hostId: string, token: string | null): PushSettings {
  return {
    token: token ? { service: 'expo', token } : null,
    muted: isHostMuted(prefs, hostId),
    mutedSessions: prefs.mutedSessions[hostId] ?? [],
  };
}

/** Whether a notification names a host that is paired on this phone. */
export function fromPairedHost(data: unknown, isPaired: (hostId: string) => boolean): boolean {
  return typeof data === 'object' && data !== null && 'hostId' in data && typeof data.hostId === 'string' && isPaired(data.hostId);
}

/**
 * The session a tapped notification is about, if it names a paired host and
 * a well-formed session id. A payload is never trusted beyond that: the
 * content itself comes from the host over the encrypted channel.
 */
export function notificationTarget(data: unknown, pairedHostIds: readonly string[]): { hostId: string; sessionId: string } | null {
  if (!data || typeof data !== 'object') return null;
  const { hostId, sessionId } = data as { hostId?: unknown; sessionId?: unknown };
  if (typeof hostId !== 'string' || !pairedHostIds.includes(hostId)) return null;
  if (typeof sessionId !== 'string' || !SESSION_ID.test(sessionId)) return null;
  return { hostId, sessionId };
}
