// Push notifications on the phone: asks for permission, gets an Expo push
// token, tells each connected host where to push and what the user muted, and
// reports taps on notifications. A notification only says that something
// happened in a session; the app shows what after it connects (see
// docs/privacy.md).
import { useSyncExternalStore } from 'react';
import { Platform } from 'react-native';
import Constants from 'expo-constants';
import * as Notifications from 'expo-notifications';
import { AndroidImportance } from 'expo-notifications';
import * as SecureStore from 'expo-secure-store';
import { AGENT_PROTOCOL_VERSION, type SotdaeClient } from '@sotdae/protocol';
import {
  EMPTY_PREFS,
  forgetHost,
  parsePrefs,
  pruneSessions,
  setHostMuted,
  setSessionMuted,
  settingsFor,
  type PushPrefs,
} from './pushPrefs.ts';

const PREFS_KEY = 'sotdae.push-prefs';
/** The Android channel the host's messages name. */
const CHANNEL = 'agents';

export type PushStatus =
  | { status: 'starting' }
  | { status: 'on'; token: string }
  | { status: 'denied' }
  | { status: 'unavailable'; reason: string };

interface Snapshot {
  prefs: PushPrefs;
  status: PushStatus;
}

// The app is open: show what arrives anyway, as it is about a host this phone
// may not be connected to right now.
Notifications.setNotificationHandler({
  handleNotification: async () => ({
    shouldShowBanner: true,
    shouldShowList: true,
    shouldPlaySound: false,
    shouldSetBadge: false,
  }),
});

function projectId(): string | undefined {
  const extra = Constants.expoConfig?.extra as { eas?: { projectId?: string } } | undefined;
  return extra?.eas?.projectId ?? Constants.easConfig?.projectId;
}

class PushNotifications {
  private snapshot: Snapshot = { prefs: EMPTY_PREFS, status: { status: 'starting' } };
  private readonly listeners = new Set<() => void>();
  private readonly clients = new Map<string, SotdaeClient>();
  private started: Promise<void> | null = null;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  getSnapshot = (): Snapshot => this.snapshot;

  /** Loads the user's mutes and registers for push; asks for permission the first time. */
  start(): Promise<void> {
    this.started ??= this.register();
    return this.started;
  }

  /** A host connected: it gets this phone's settings now and on every change. */
  connected(hostId: string, client: SotdaeClient): void {
    this.clients.set(hostId, client);
    client.onClose(() => {
      if (this.clients.get(hostId) === client) this.clients.delete(hostId);
    });
    void this.start().then(() => this.sync(hostId));
  }

  /** The host's sessions changed: mutes of sessions that are gone are dropped. */
  sessionsChanged(hostId: string, sessionIds: readonly string[]): void {
    this.update(pruneSessions(this.snapshot.prefs, hostId, sessionIds), hostId);
  }

  setHostMuted(hostId: string, muted: boolean): void {
    this.update(setHostMuted(this.snapshot.prefs, hostId, muted), hostId);
  }

  setSessionMuted(hostId: string, sessionId: string, muted: boolean): void {
    this.update(setSessionMuted(this.snapshot.prefs, hostId, sessionId, muted), hostId);
  }

  /**
   * The host is being removed from this phone: while still connected, it is
   * told to stop pushing here. Run before the connection closes.
   */
  async forgetHost(hostId: string): Promise<void> {
    const client = this.clients.get(hostId);
    this.clients.delete(hostId);
    this.update(forgetHost(this.snapshot.prefs, hostId));
    if (client && client.welcome.version >= AGENT_PROTOCOL_VERSION) {
      await client.setPush({ token: null, muted: true, mutedSessions: [] }).catch(() => {});
    }
  }

  private async register(): Promise<void> {
    this.set({ prefs: parsePrefs(await SecureStore.getItemAsync(PREFS_KEY)) });
    this.set({ status: await this.requestToken() });
    // A rotated device token yields a new Expo token; hosts get it on the next sync.
    Notifications.addPushTokenListener(() => {
      void this.requestToken().then((status) => {
        this.set({ status });
        for (const hostId of this.clients.keys()) this.sync(hostId);
      });
    });
  }

  private async requestToken(): Promise<PushStatus> {
    try {
      // Android shows the permission prompt only once a channel exists.
      if (Platform.OS === 'android') {
        await Notifications.setNotificationChannelAsync(CHANNEL, {
          name: 'Agent activity',
          description: 'An agent needs your approval, or finished or failed a turn.',
          importance: AndroidImportance.HIGH,
        });
      }
      let permission = await Notifications.getPermissionsAsync();
      if (!permission.granted && permission.canAskAgain) permission = await Notifications.requestPermissionsAsync();
      if (!permission.granted) return { status: 'denied' };
      const id = projectId();
      if (!id) return { status: 'unavailable', reason: 'Push is not set up in this build of the app.' };
      const token = await Notifications.getExpoPushTokenAsync({ projectId: id });
      return { status: 'on', token: token.data };
    } catch (error) {
      return { status: 'unavailable', reason: error instanceof Error ? error.message : String(error) };
    }
  }

  private update(prefs: PushPrefs, hostId?: string): void {
    if (prefs === this.snapshot.prefs) return;
    this.set({ prefs });
    void SecureStore.setItemAsync(PREFS_KEY, JSON.stringify(prefs));
    if (hostId !== undefined) this.sync(hostId);
  }

  private sync(hostId: string): void {
    const client = this.clients.get(hostId);
    const { status, prefs } = this.snapshot;
    // Until registration settles, saying "no token" would only wipe the host's copy.
    if (!client || status.status === 'starting' || client.welcome.version < AGENT_PROTOCOL_VERSION) return;
    client.setPush(settingsFor(prefs, hostId, status.status === 'on' ? status.token : null)).catch(() => {
      // The connection dropped; the next one syncs again.
    });
  }

  private set(change: Partial<Snapshot>): void {
    this.snapshot = { ...this.snapshot, ...change };
    for (const listener of this.listeners) listener();
  }
}

export const pushNotifications = new PushNotifications();

export function usePush(): Snapshot {
  return useSyncExternalStore(pushNotifications.subscribe, pushNotifications.getSnapshot);
}

/**
 * Calls `listener` with the data of each notification the user taps, also the
 * one that launched the app.
 */
export function onNotificationOpened(listener: (data: unknown) => void): () => void {
  const seen = new Set<string>();
  const handle = (response: Notifications.NotificationResponse | null) => {
    if (!response || response.actionIdentifier !== Notifications.DEFAULT_ACTION_IDENTIFIER) return;
    const id = response.notification.request.identifier;
    if (seen.has(id)) return;
    seen.add(id);
    listener(response.notification.request.content.data);
  };
  handle(Notifications.getLastNotificationResponse());
  const subscription = Notifications.addNotificationResponseReceivedListener(handle);
  return () => subscription.remove();
}
