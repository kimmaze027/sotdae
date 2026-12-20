import { useCallback, useEffect, useState } from 'react';
import { BackHandler, Linking } from 'react-native';
import { StatusBar } from 'expo-status-bar';
import { SafeAreaProvider } from 'react-native-safe-area-context';
import { PAIRING_URI_PREFIX } from '@sotdae/protocol';
import { hosts } from './src/connection';
import { onNotificationOpened } from './src/notifications';
import { notificationTarget } from './src/pushPrefs';
import { ChatScreen } from './src/screens/ChatScreen';
import { DiffScreen } from './src/screens/DiffScreen';
import { HostsScreen } from './src/screens/HostsScreen';
import { PairScreen } from './src/screens/PairScreen';
import { SessionsScreen } from './src/screens/SessionsScreen';
import { TerminalScreen } from './src/screens/TerminalScreen';

type Route =
  | { name: 'hosts' }
  | { name: 'pair'; uri?: string }
  | { name: 'sessions'; hostId: string }
  | { name: 'terminal'; hostId: string; sessionId: string }
  | { name: 'chat'; hostId: string; sessionId: string }
  | { name: 'diff'; hostId: string; sessionId: string; diffId: string };

export default function App() {
  const [stack, setStack] = useState<Route[]>([{ name: 'hosts' }]);
  const push = useCallback((route: Route) => setStack((s) => [...s, route]), []);
  const back = useCallback(() => setStack((s) => (s.length > 1 ? s.slice(0, -1) : s)), []);
  /** Switches the top screen, as between the chat and the terminal of one session. */
  const replace = useCallback((route: Route) => setStack((s) => [...s.slice(0, -1), route]), []);

  useEffect(() => {
    void hosts.load();
  }, []);

  // A tapped notification opens the chat of the session it is about.
  useEffect(
    () =>
      onNotificationOpened((data) => {
        void hosts.load().then(() => {
          const target = notificationTarget(
            data,
            hosts.getSnapshot().hosts.map((h) => h.id),
          );
          if (!target) return;
          setStack([
            { name: 'hosts' },
            { name: 'sessions', hostId: target.hostId },
            { name: 'chat', hostId: target.hostId, sessionId: target.sessionId },
          ]);
        });
      }),
    [],
  );

  // A pairing link (from the system camera or another app) opens the pair
  // screen, which asks before pairing.
  useEffect(() => {
    const open = (url: string | null | undefined) => {
      if (url?.startsWith(PAIRING_URI_PREFIX)) setStack([{ name: 'hosts' }, { name: 'pair', uri: url }]);
    };
    void Linking.getInitialURL().then(open);
    const subscription = Linking.addEventListener('url', (event) => open(event.url));
    return () => subscription.remove();
  }, []);

  useEffect(() => {
    const subscription = BackHandler.addEventListener('hardwareBackPress', () => {
      if (stack.length <= 1) return false;
      back();
      return true;
    });
    return () => subscription.remove();
  }, [stack.length, back]);

  const route = stack[stack.length - 1]!;
  let screen;
  switch (route.name) {
    case 'hosts':
      screen = (
        <HostsScreen
          onOpenHost={(hostId) => push({ name: 'sessions', hostId })}
          onPair={() => push({ name: 'pair' })}
        />
      );
      break;
    case 'pair':
      screen = (
        <PairScreen
          key={route.uri ?? 'scan'}
          initialUri={route.uri}
          onCancel={back}
          onPaired={(hostId) => setStack([{ name: 'hosts' }, { name: 'sessions', hostId }])}
        />
      );
      break;
    case 'sessions':
      screen = (
        <SessionsScreen
          hostId={route.hostId}
          onBack={back}
          onOpenSession={(sessionId, view) => push({ name: view, hostId: route.hostId, sessionId })}
        />
      );
      break;
    case 'terminal':
      screen = (
        <TerminalScreen
          key={route.sessionId}
          hostId={route.hostId}
          sessionId={route.sessionId}
          onBack={back}
          onChat={() => replace({ name: 'chat', hostId: route.hostId, sessionId: route.sessionId })}
        />
      );
      break;
    case 'chat':
      screen = (
        <ChatScreen
          key={route.sessionId}
          hostId={route.hostId}
          sessionId={route.sessionId}
          onBack={back}
          onTerminal={() => replace({ name: 'terminal', hostId: route.hostId, sessionId: route.sessionId })}
          onOpenDiff={(diffId) => push({ name: 'diff', hostId: route.hostId, sessionId: route.sessionId, diffId })}
        />
      );
      break;
    case 'diff':
      screen = (
        <DiffScreen
          key={`${route.sessionId}/${route.diffId}`}
          hostId={route.hostId}
          sessionId={route.sessionId}
          diffId={route.diffId}
          onBack={back}
        />
      );
      break;
  }

  return (
    <SafeAreaProvider>
      <StatusBar style="light" />
      {screen}
    </SafeAreaProvider>
  );
}
