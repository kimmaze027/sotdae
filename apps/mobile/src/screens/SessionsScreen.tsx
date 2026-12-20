import { useState } from 'react';
import { ActivityIndicator, FlatList, Pressable, ScrollView, Text, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import type { SessionInfo } from '@sotdae/protocol';
import { AGENT_LABELS } from '../chat/ChatItems';
import { hosts } from '../connection';
import { NotifyButton } from './NotifyButton';
import { colors, common, describeConnection, useConnectionState, useHosts, useNow, useSessions } from '../ui';

/** Sessions start at this size and resize as soon as the terminal view opens. */
const INITIAL_SIZE = { cols: 80, rows: 24 };

export function SessionsScreen(props: {
  hostId: string;
  onOpenSession: (sessionId: string, view: 'chat' | 'terminal') => void;
  onBack: () => void;
}) {
  const { hosts: list } = useHosts();
  const host = list.find((h) => h.id === props.hostId);
  const connection = hosts.connection(props.hostId);
  const state = useConnectionState(connection);
  const sessions = useSessions(connection);
  const now = useNow();
  const [starting, setStarting] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const status = describeConnection(state, now);
  const client = state.status === 'connected' ? state.client : null;

  const start = async (presetId: string) => {
    if (!client || starting) return;
    setStarting(presetId);
    setError(null);
    try {
      const session = await client.createSession({ preset: presetId, ...INITIAL_SIZE });
      props.onOpenSession(session.id, viewFor(session));
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setStarting(null);
    }
  };

  return (
    <SafeAreaView style={common.screen} edges={['top', 'bottom']}>
      <View style={common.header}>
        <Pressable onPress={props.onBack} hitSlop={8} accessibilityRole="button">
          <Text style={common.headerAction}>Back</Text>
        </Pressable>
        <Text style={common.title} numberOfLines={1}>
          {host?.name ?? 'Computer'}
        </Text>
        <NotifyButton hostId={props.hostId} />
      </View>
      <View style={{ paddingHorizontal: 16, paddingTop: 12, gap: 6 }}>
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
          <View style={{ width: 10, height: 10, borderRadius: 5, backgroundColor: status.color }} />
          <Text style={[common.muted, { flex: 1 }]}>{status.text}</Text>
          {state.status === 'failed' || state.status === 'waiting' ? (
            <Pressable onPress={() => connection?.retry()} hitSlop={8} accessibilityRole="button">
              <Text style={[common.headerAction, { fontSize: 14 }]}>Retry</Text>
            </Pressable>
          ) : null}
        </View>
        {client ? (
          <>
            <Text style={[common.muted, { marginTop: 8 }]}>New session</Text>
            <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ gap: 8 }}>
              {client.welcome.presets.map((preset) => (
                <Pressable
                  key={preset.id}
                  style={[common.secondaryButton, starting === preset.id ? { opacity: 0.6 } : null]}
                  disabled={starting !== null}
                  onPress={() => void start(preset.id)}
                  accessibilityRole="button"
                  accessibilityLabel={`Start ${preset.label}`}
                >
                  <Text style={common.secondaryButtonText}>{preset.label}</Text>
                </Pressable>
              ))}
            </ScrollView>
          </>
        ) : null}
        {error ? <Text style={common.error}>{error}</Text> : null}
      </View>
      <FlatList
        data={sessions ?? []}
        keyExtractor={(session) => session.id}
        contentContainerStyle={{ padding: 16, gap: 10, flexGrow: 1 }}
        renderItem={({ item }) => <SessionRow session={item} now={now} onOpen={props.onOpenSession} />}
        ListEmptyComponent={
          client && sessions === null ? (
            <ActivityIndicator color={colors.accent} />
          ) : sessions !== null ? (
            <Text style={[common.muted, { textAlign: 'center', marginTop: 24 }]}>
              No sessions on this computer. Start one above.
            </Text>
          ) : undefined
        }
      />
    </SafeAreaView>
  );
}

/** Agent sessions open in the chat, unless their integration is unavailable. */
function viewFor(session: SessionInfo): 'chat' | 'terminal' {
  return session.agent && session.agent.state !== 'unavailable' ? 'chat' : 'terminal';
}

function SessionRow(props: { session: SessionInfo; now: number; onOpen: (id: string, view: 'chat' | 'terminal') => void }) {
  const { session } = props;
  const running = session.state === 'running';
  return (
    <Pressable style={common.row} onPress={() => props.onOpen(session.id, viewFor(session))} accessibilityRole="button">
      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
        <View
          style={{ width: 8, height: 8, borderRadius: 4, backgroundColor: running ? colors.good : colors.muted }}
        />
        <Text style={[common.body, { fontWeight: '600', flex: 1 }]} numberOfLines={1}>
          {session.title}
        </Text>
        <Text style={common.muted}>{age(props.now - session.createdAt)}</Text>
      </View>
      <Text style={common.muted} numberOfLines={1}>
        {session.command.join(' ')} · {session.cwd}
      </Text>
      {session.agent ? (
        <Text style={[common.muted, session.agent.state === 'unavailable' ? { color: colors.warn } : null]} numberOfLines={2}>
          {AGENT_LABELS[session.agent.kind]}
          {session.agent.version ? ` ${session.agent.version}` : ''}
          {session.agent.state === 'unavailable' ? ` · terminal only: ${session.agent.problem ?? 'integration unavailable'}` : ' · chat'}
        </Text>
      ) : null}
      {running ? null : (
        <Text style={common.muted}>
          Exited{session.exitCode === null ? '' : ` with code ${session.exitCode}`}
        </Text>
      )}
    </Pressable>
  );
}

function age(ms: number): string {
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 1) return 'just now';
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} h`;
  return `${Math.floor(hours / 24)} d`;
}
