import { Alert, FlatList, Pressable, Text, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { hosts, type HostConnection } from '../connection';
import type { StoredHost } from '../storage';
import { common, describeConnection, useConnectionState, useHosts, useNow } from '../ui';

export function HostsScreen(props: { onOpenHost: (hostId: string) => void; onPair: () => void }) {
  const { loaded, hosts: list } = useHosts();
  const now = useNow();

  return (
    <SafeAreaView style={common.screen} edges={['top', 'bottom']}>
      <View style={common.header}>
        <Text style={common.title}>Computers</Text>
        <Pressable onPress={props.onPair} accessibilityRole="button" hitSlop={8}>
          <Text style={common.headerAction}>Pair</Text>
        </Pressable>
      </View>
      <FlatList
        data={list}
        keyExtractor={(host) => host.id}
        contentContainerStyle={{ padding: 16, gap: 10, flexGrow: 1 }}
        renderItem={({ item }) => (
          <HostRow host={item} connection={hosts.connection(item.id)} now={now} onOpen={props.onOpenHost} />
        )}
        ListEmptyComponent={
          loaded ? (
            <View style={{ flex: 1, justifyContent: 'center', gap: 16 }}>
              <Text style={[common.body, { textAlign: 'center' }]}>No computers paired yet.</Text>
              <Text style={[common.muted, { textAlign: 'center' }]}>
                Run `sotdae-host start` and `sotdae-host pair` on your computer, then scan the code.
              </Text>
              <Pressable style={common.button} onPress={props.onPair} accessibilityRole="button">
                <Text style={common.buttonText}>Pair a computer</Text>
              </Pressable>
            </View>
          ) : undefined
        }
      />
    </SafeAreaView>
  );
}

function HostRow(props: {
  host: StoredHost;
  connection: HostConnection | undefined;
  now: number;
  onOpen: (hostId: string) => void;
}) {
  const state = useConnectionState(props.connection);
  const status = describeConnection(state, props.now);

  const forget = () =>
    Alert.alert(
      `Forget ${props.host.name}?`,
      'This phone stops connecting to it and asks it to stop sending notifications here. If the computer is out of reach now, it may keep sending them until the app reaches it again. To remove the phone on the computer for good, run `sotdae-host devices revoke` there.',
      [
        { text: 'Cancel', style: 'cancel' },
        { text: 'Forget', style: 'destructive', onPress: () => void hosts.forget(props.host.id) },
      ],
    );

  return (
    <Pressable
      style={common.row}
      onPress={() => props.onOpen(props.host.id)}
      onLongPress={forget}
      accessibilityRole="button"
      accessibilityHint="Long press to forget this computer"
    >
      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
        <View style={{ width: 10, height: 10, borderRadius: 5, backgroundColor: status.color }} />
        <Text style={[common.body, { fontWeight: '600', flex: 1 }]} numberOfLines={1}>
          {props.host.name}
        </Text>
      </View>
      <Text style={common.muted}>host id {props.host.id}</Text>
      <Text style={common.muted}>{status.text}</Text>
      {state.status === 'failed' || state.status === 'waiting' ? (
        <Pressable onPress={() => props.connection?.retry()} hitSlop={8} accessibilityRole="button">
          <Text style={[common.headerAction, { fontSize: 14, marginTop: 4 }]}>Retry now</Text>
        </Pressable>
      ) : null}
    </Pressable>
  );
}
