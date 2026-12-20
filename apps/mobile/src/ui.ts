import { useEffect, useState, useSyncExternalStore } from 'react';
import { StyleSheet } from 'react-native';
import type { SessionInfo } from '@sotdae/protocol';
import { hosts, type ConnectionState, type HostConnection } from './connection';

export const colors = {
  background: '#0E1424',
  surface: '#1F2A44',
  surfaceRaised: '#2A3758',
  border: '#34436A',
  text: '#E6E9F0',
  muted: '#98A2BB',
  accent: '#E9B43A',
  accentText: '#1F1405',
  good: '#4FC48A',
  warn: '#E9B43A',
  bad: '#F06A6A',
};

export const common = StyleSheet.create({
  screen: { flex: 1, backgroundColor: colors.background },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 16,
    paddingVertical: 12,
    gap: 12,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: colors.border,
  },
  title: { color: colors.text, fontSize: 20, fontWeight: '600', flex: 1 },
  body: { color: colors.text, fontSize: 15 },
  muted: { color: colors.muted, fontSize: 13 },
  error: { color: colors.bad, fontSize: 14 },
  button: {
    backgroundColor: colors.accent,
    borderRadius: 10,
    paddingVertical: 12,
    paddingHorizontal: 16,
    alignItems: 'center',
  },
  buttonText: { color: colors.accentText, fontSize: 16, fontWeight: '600' },
  secondaryButton: {
    backgroundColor: colors.surfaceRaised,
    borderRadius: 10,
    paddingVertical: 10,
    paddingHorizontal: 14,
    alignItems: 'center',
  },
  secondaryButtonText: { color: colors.text, fontSize: 15, fontWeight: '500' },
  headerAction: { color: colors.accent, fontSize: 16, fontWeight: '500' },
  row: {
    backgroundColor: colors.surface,
    borderRadius: 12,
    padding: 14,
    gap: 4,
  },
});

const PAUSED: ConnectionState = { status: 'paused' };
const noop = () => () => {};

export function useHosts() {
  return useSyncExternalStore(hosts.subscribe, hosts.getSnapshot);
}

export function useConnectionState(connection: HostConnection | undefined): ConnectionState {
  return useSyncExternalStore(connection?.subscribe ?? noop, connection?.getState ?? (() => PAUSED));
}

export function useSessions(connection: HostConnection | undefined): SessionInfo[] | null {
  return useSyncExternalStore(connection?.subscribeSessions ?? noop, connection?.getSessions ?? (() => null));
}

/** Current time, refreshed every second, for countdowns. */
export function useNow(): number {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  return now;
}

/** A short, honest description of a connection state and its color. */
export function describeConnection(state: ConnectionState, now: number): { text: string; color: string } {
  switch (state.status) {
    case 'connected':
      return {
        text: state.rttMs === null ? `Connected via ${state.address}` : `Connected via ${state.address}, ${state.rttMs} ms`,
        color: colors.good,
      };
    case 'connecting':
      return { text: state.attempt > 1 ? `Reconnecting (attempt ${state.attempt})…` : 'Connecting…', color: colors.warn };
    case 'waiting': {
      const seconds = Math.max(0, Math.ceil((state.retryAt - now) / 1000));
      return { text: `${state.error} Retrying in ${seconds} s.`, color: colors.bad };
    }
    case 'failed':
      return { text: state.error, color: colors.bad };
    case 'paused':
      return { text: 'Not connected', color: colors.muted };
  }
}
