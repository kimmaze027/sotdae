import { useCallback, useEffect, useRef, useState } from 'react';
import { Alert, KeyboardAvoidingView, Pressable, ScrollView, Text, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { RequestError, fromBase64, type SessionInfo, type SotdaeClient } from '@sotdae/protocol';
import { hosts } from '../connection';
import { TerminalView, type ExtraKey, type TerminalHandle } from '../terminal/TerminalView';
import { colors, common, describeConnection, useConnectionState, useNow, useSessions } from '../ui';

const KEYS: { label: string; key: ExtraKey; a11y: string }[] = [
  { label: 'Esc', key: 'esc', a11y: 'Escape' },
  { label: 'Tab', key: 'tab', a11y: 'Tab' },
  { label: '←', key: 'left', a11y: 'Left arrow' },
  { label: '↑', key: 'up', a11y: 'Up arrow' },
  { label: '↓', key: 'down', a11y: 'Down arrow' },
  { label: '→', key: 'right', a11y: 'Right arrow' },
  { label: 'Home', key: 'home', a11y: 'Home' },
  { label: 'End', key: 'end', a11y: 'End' },
  { label: 'PgUp', key: 'pageup', a11y: 'Page up' },
  { label: 'PgDn', key: 'pagedown', a11y: 'Page down' },
];

/** Sends a resize; the connection may have closed under us, which the status line reports. */
function resizeSession(client: SotdaeClient, sessionId: string, cols: number, rows: number): void {
  const clamp = (n: number) => Math.min(1000, Math.max(1, Math.round(n)));
  try {
    client.resize(sessionId, clamp(cols), clamp(rows));
  } catch {
    // Closed: the next attach sends the size again.
  }
}

export function TerminalScreen(props: { hostId: string; sessionId: string; onBack: () => void; onChat: () => void }) {
  const connection = hosts.connection(props.hostId);
  const state = useConnectionState(connection);
  const sessions = useSessions(connection);
  const now = useNow();
  const client = state.status === 'connected' ? state.client : null;
  const terminal = useRef<TerminalHandle>(null);
  const [ready, setReady] = useState(false);
  const [ctrl, setCtrl] = useState(false);
  const [attachError, setAttachError] = useState<string | null>(null);
  // Highest stream sequence number written to the terminal. Survives
  // reconnects, so a new connection resumes from the next one.
  const lastSeq = useRef(0);
  const size = useRef<{ cols: number; rows: number } | null>(null);
  const attachedClient = useRef<typeof client>(null);
  const session: SessionInfo | undefined = sessions?.find((s) => s.id === props.sessionId);
  const exited = session?.state === 'exited';

  useEffect(() => {
    if (!client || !ready) return;
    let active = true;
    const off = client.onEvent((event) => {
      // Agent events belong to the chat view; this attachment asks for none.
      if (event.t === 'sessions' || event.t === 'agent' || event.sessionId !== props.sessionId) return;
      if (event.seq <= lastSeq.current) return; // Already shown (replay overlap).
      lastSeq.current = event.seq;
      if (event.t === 'output') terminal.current?.write(event.data);
      else {
        const how = event.exitCode !== null ? `exit code ${event.exitCode}` : `signal ${event.signal ?? '?'}`;
        terminal.current?.notice(`Process ended (${how})`);
      }
    });
    client.attach(props.sessionId, lastSeq.current + 1).then(
      (reply) => {
        if (!active) return;
        attachedClient.current = client;
        setAttachError(null);
        if (reply.truncated) {
          // The dropped output may have switched terminal modes that the
          // replay cannot restore, so start from a clean screen.
          terminal.current?.reset();
          if (lastSeq.current > 0) terminal.current?.notice('Some output was missed while disconnected');
        }
        if (size.current && reply.session.state === 'running') {
          resizeSession(client, props.sessionId, size.current.cols, size.current.rows);
        }
      },
      (error: unknown) => {
        if (!active) return;
        setAttachError(
          error instanceof RequestError && error.code === 'not_found'
            ? 'This session no longer exists on the computer.'
            : `Could not open the session: ${error instanceof Error ? error.message : String(error)}`,
        );
      },
    );
    return () => {
      active = false;
      off();
      if (attachedClient.current === client && !client.isClosed) client.detach(props.sessionId).catch(() => {});
      attachedClient.current = null;
    };
  }, [client, ready, props.sessionId]);

  const onReady = useCallback((cols: number, rows: number) => {
    size.current = { cols, rows };
    setReady(true);
  }, []);

  const onResize = useCallback(
    (cols: number, rows: number) => {
      size.current = { cols, rows };
      if (client && attachedClient.current === client && !exited) resizeSession(client, props.sessionId, cols, rows);
    },
    [client, exited, props.sessionId],
  );

  const onInput = useCallback(
    (base64: string) => {
      if (!client || exited) return;
      try {
        client.sendInput(props.sessionId, fromBase64(base64));
      } catch {
        // The connection just closed; the status line already says so.
      }
    },
    [client, exited, props.sessionId],
  );

  const toggleCtrl = () => {
    const next = !ctrl;
    setCtrl(next);
    terminal.current?.setCtrl(next);
  };

  const kill = () =>
    Alert.alert('End this session?', 'The process on the computer is terminated.', [
      { text: 'Cancel', style: 'cancel' },
      {
        text: 'End session',
        style: 'destructive',
        onPress: () => {
          client?.kill(props.sessionId).catch((error: unknown) => {
            Alert.alert('Could not end the session', error instanceof Error ? error.message : String(error));
          });
        },
      },
    ]);

  const status = describeConnection(state, now);

  return (
    <SafeAreaView style={common.screen} edges={['top', 'bottom']}>
      <View style={[common.header, { paddingVertical: 8 }]}>
        <Pressable onPress={props.onBack} hitSlop={8} accessibilityRole="button">
          <Text style={common.headerAction}>Back</Text>
        </Pressable>
        <View style={{ flex: 1 }}>
          <Text style={[common.body, { fontWeight: '600' }]} numberOfLines={1}>
            {session?.title ?? 'Session'}
          </Text>
          <Text style={[common.muted, { color: client ? colors.muted : status.color }]} numberOfLines={1}>
            {client ? (exited ? 'Exited' : 'Running') : status.text}
          </Text>
        </View>
        {session?.agent ? (
          <Pressable onPress={props.onChat} hitSlop={8} accessibilityRole="button" accessibilityLabel="Show the chat">
            <Text style={common.headerAction}>Chat</Text>
          </Pressable>
        ) : null}
        {client && !exited ? (
          <Pressable onPress={kill} hitSlop={8} accessibilityRole="button">
            <Text style={[common.headerAction, { color: colors.bad }]}>End</Text>
          </Pressable>
        ) : null}
      </View>
      {attachError ? <Text style={[common.error, { padding: 12 }]}>{attachError}</Text> : null}
      {/* Edge-to-edge Android does not resize the window for the keyboard either. */}
      <KeyboardAvoidingView style={{ flex: 1 }} behavior="padding">
        <TerminalView
          ref={terminal}
          onReady={onReady}
          onResize={onResize}
          onInput={onInput}
          onCtrlConsumed={() => setCtrl(false)}
        />
        <View style={{ borderTopWidth: 1, borderTopColor: colors.border, backgroundColor: colors.surface }}>
          <ScrollView
            horizontal
            keyboardShouldPersistTaps="always"
            showsHorizontalScrollIndicator={false}
            contentContainerStyle={{ paddingHorizontal: 6, paddingVertical: 6, gap: 6 }}
          >
            <ExtraKeyButton label="Ctrl" a11y="Control, applies to the next key" active={ctrl} onPress={toggleCtrl} />
            {KEYS.map((k) => (
              <ExtraKeyButton key={k.key} label={k.label} a11y={k.a11y} onPress={() => terminal.current?.key(k.key)} />
            ))}
            <ExtraKeyButton label="⌨︎" a11y="Show keyboard" onPress={() => terminal.current?.focus()} />
          </ScrollView>
        </View>
      </KeyboardAvoidingView>
    </SafeAreaView>
  );
}

function ExtraKeyButton(props: { label: string; a11y: string; active?: boolean; onPress: () => void }) {
  return (
    <Pressable
      onPress={props.onPress}
      accessibilityRole="button"
      accessibilityLabel={props.a11y}
      accessibilityState={props.active === undefined ? undefined : { selected: props.active }}
      style={({ pressed }) => ({
        minWidth: 44,
        height: 36,
        paddingHorizontal: 10,
        borderRadius: 8,
        alignItems: 'center',
        justifyContent: 'center',
        backgroundColor: props.active ? colors.accent : pressed ? colors.border : colors.surfaceRaised,
      })}
    >
      <Text style={{ color: props.active ? colors.accentText : colors.text, fontSize: 15, fontWeight: '500' }}>
        {props.label}
      </Text>
    </Pressable>
  );
}
