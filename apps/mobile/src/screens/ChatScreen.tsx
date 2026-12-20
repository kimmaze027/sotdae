// The structured view of an agent session: the conversation, tool calls,
// diffs, and approval cards, with a composer for the next prompt. The raw
// terminal of the same session is one tap away; both views attach to the
// same session, the chat to its agent events only.
import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import { ActivityIndicator, FlatList, KeyboardAvoidingView, Pressable, Text, TextInput, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { MAX_PROMPT_TEXT, RequestError, type DiffEvent, type SessionInfo } from '@sotdae/protocol';
import { AGENT_LABELS, ApprovalCard, DiffLink, MessageRow, NoticeRow, ToolRow } from '../chat/ChatItems';
import type { ChatItem, ChatState } from '../chat/reducer.ts';
import { answerApproval, chatStore } from '../chat/store.ts';
import { hosts } from '../connection';
import { NotifyButton } from './NotifyButton';
import { colors, common, describeConnection, useConnectionState, useNow, useSessions } from '../ui';

/** Widest the conversation gets on a tablet, for readable line lengths. */
const MAX_CONTENT_WIDTH = 820;

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function ChatScreen(props: {
  hostId: string;
  sessionId: string;
  onBack: () => void;
  onTerminal: () => void;
  onOpenDiff: (diffId: string) => void;
}) {
  const connection = hosts.connection(props.hostId);
  const state = useConnectionState(connection);
  const sessions = useSessions(connection);
  const now = useNow();
  const client = state.status === 'connected' ? state.client : null;
  const store = useMemo(() => chatStore(props.hostId, props.sessionId), [props.hostId, props.sessionId]);
  const chat = useSyncExternalStore(store.subscribe, store.getState);
  const session: SessionInfo | undefined = sessions?.find((s) => s.id === props.sessionId);
  const [attachError, setAttachError] = useState<string | null>(null);
  const [draft, setDraft] = useState('');
  const [sending, setSending] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);

  useEffect(() => {
    if (!client) return;
    let active = true;
    const off = client.onEvent((event) => {
      if (event.t === 'sessions' || event.sessionId !== props.sessionId) return;
      if (event.t === 'agent') store.event(event.seq, event.event);
      else if (event.t === 'exit') store.exit(event.seq);
    });
    store.flush();
    client.attach(props.sessionId, store.getState().lastSeq + 1, ['agent']).then(
      (reply) => {
        if (!active) return;
        setAttachError(null);
        // The replay follows this reply, so the notice lands before it.
        if (reply.truncated) store.dispatch({ type: 'gap' });
      },
      (error: unknown) => {
        if (!active) return;
        setAttachError(
          error instanceof RequestError && error.code === 'not_found'
            ? 'This session no longer exists on the computer.'
            : `Could not open the session: ${errorText(error)}`,
        );
      },
    );
    return () => {
      active = false;
      off();
      if (!client.isClosed) client.detach(props.sessionId).catch(() => {});
    };
  }, [client, store, props.sessionId]);

  const onAnswer = useCallback(
    (approvalId: string, choiceId: string) => {
      if (!client) return;
      void answerApproval(store, approvalId, choiceId, (id, choice) => client.approve(props.sessionId, id, choice));
    },
    [client, store, props.sessionId],
  );

  const send = async () => {
    const text = draft.trim();
    if (!client || !text || sending) return;
    setSending(true);
    setActionError(null);
    try {
      await client.prompt(props.sessionId, text);
      setDraft('');
    } catch (error) {
      setActionError(`Not sent: ${errorText(error)}`);
    } finally {
      setSending(false);
    }
  };

  const stop = () => {
    setActionError(null);
    client?.interrupt(props.sessionId).catch((error: unknown) => setActionError(`Could not stop: ${errorText(error)}`));
  };

  // Newest first for the inverted list, which keeps the latest at the bottom.
  const data = useMemo(() => [...chat.items].reverse(), [chat.items]);
  const renderItem = useCallback(
    ({ item }: { item: ChatItem }) => (
      <ChatRow item={item} chat={chat} onAnswer={onAnswer} onTerminal={props.onTerminal} onOpenDiff={props.onOpenDiff} />
    ),
    [chat, onAnswer, props.onTerminal, props.onOpenDiff],
  );

  const agent = session?.agent;
  const exited = session?.state === 'exited' || chat.exited;
  const status = describeConnection(state, now);
  const activity = !client
    ? status.text
    : exited
      ? 'Exited'
      : chat.pending.length > 0
        ? 'Waiting for your answer'
        : chat.running
          ? 'Working…'
          : agent?.state === 'starting'
            ? 'Starting…'
            : 'Ready';
  const canPrompt = client !== null && !exited && agent?.state === 'ready';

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
            {agent ? `${AGENT_LABELS[agent.kind]} · ` : ''}
            {activity}
          </Text>
        </View>
        {agent ? <NotifyButton hostId={props.hostId} sessionId={props.sessionId} /> : null}
        <Pressable onPress={props.onTerminal} hitSlop={8} accessibilityRole="button" accessibilityLabel="Show the terminal">
          <Text style={common.headerAction}>Terminal</Text>
        </Pressable>
      </View>
      {agent?.state === 'unavailable' ? (
        <View style={{ padding: 12, gap: 4, backgroundColor: colors.surface }}>
          <Text style={common.body}>Chat is not available for this session.</Text>
          <Text style={common.muted}>{agent.problem ?? 'The agent integration could not start.'} The terminal works as usual.</Text>
        </View>
      ) : null}
      {attachError ? <Text style={[common.error, { padding: 12 }]}>{attachError}</Text> : null}
      <KeyboardAvoidingView style={{ flex: 1 }} behavior="padding">
        {data.length === 0 ? (
          // Outside the inverted list: the inversion is platform specific
          // (Android flips both axes), so content inside it would be mirrored.
          <View style={{ flex: 1, justifyContent: 'flex-end', padding: 24 }}>
            {client && !attachError ? (
              <Text style={[common.muted, { textAlign: 'center' }]}>
                {agent?.state === 'ready' ? 'Nothing here yet. Send a prompt to start.' : 'Waiting for the agent…'}
              </Text>
            ) : null}
          </View>
        ) : (
          <FlatList
            inverted
            data={data}
            keyExtractor={(item) => item.key}
            renderItem={renderItem}
            style={{ flex: 1, width: '100%', maxWidth: MAX_CONTENT_WIDTH, alignSelf: 'center' }}
            contentContainerStyle={{ padding: 12, gap: 12 }}
            keyboardShouldPersistTaps="handled"
            initialNumToRender={12}
            windowSize={9}
          />
        )}
        <View
          style={{
            borderTopWidth: 1,
            borderTopColor: colors.border,
            backgroundColor: colors.surface,
            padding: 8,
            gap: 6,
          }}
        >
          {actionError ? <Text style={[common.error, { paddingHorizontal: 4 }]}>{actionError}</Text> : null}
          <View style={{ flexDirection: 'row', alignItems: 'flex-end', gap: 8, width: '100%', maxWidth: MAX_CONTENT_WIDTH, alignSelf: 'center' }}>
            <TextInput
              value={draft}
              onChangeText={setDraft}
              editable={canPrompt}
              multiline
              maxLength={MAX_PROMPT_TEXT}
              placeholder={canPrompt ? 'Message the agent' : exited ? 'The session has ended' : 'Not available'}
              placeholderTextColor={colors.muted}
              accessibilityLabel="Prompt"
              style={{
                flex: 1,
                maxHeight: 140,
                minHeight: 44,
                color: colors.text,
                fontSize: 15,
                backgroundColor: colors.background,
                borderRadius: 10,
                paddingHorizontal: 12,
                paddingTop: 11,
                paddingBottom: 11,
              }}
            />
            {chat.running && canPrompt ? (
              <Pressable
                onPress={stop}
                accessibilityRole="button"
                accessibilityLabel="Stop the agent"
                style={({ pressed }) => [
                  common.secondaryButton,
                  { minHeight: 44, justifyContent: 'center', borderWidth: 1, borderColor: colors.bad, opacity: pressed ? 0.7 : 1 },
                ]}
              >
                <Text style={[common.secondaryButtonText, { color: colors.bad }]}>Stop</Text>
              </Pressable>
            ) : null}
            <Pressable
              onPress={() => void send()}
              disabled={!canPrompt || sending || draft.trim() === ''}
              accessibilityRole="button"
              accessibilityLabel="Send"
              style={({ pressed }) => [
                common.button,
                {
                  minHeight: 44,
                  justifyContent: 'center',
                  paddingVertical: 10,
                  opacity: !canPrompt || draft.trim() === '' ? 0.5 : pressed ? 0.8 : 1,
                },
              ]}
            >
              {sending ? <ActivityIndicator color={colors.accentText} /> : <Text style={common.buttonText}>Send</Text>}
            </Pressable>
          </View>
        </View>
      </KeyboardAvoidingView>
    </SafeAreaView>
  );
}

const NO_DIFFS: DiffEvent[] = [];

function ChatRow(props: {
  item: ChatItem;
  chat: ChatState;
  onAnswer: (approvalId: string, choiceId: string) => void;
  onTerminal: () => void;
  onOpenDiff: (diffId: string) => void;
}) {
  const { item, chat } = props;
  switch (item.kind) {
    case 'message':
      return <MessageRow item={item} />;
    case 'tool': {
      const diffs = item.diffIds.length === 0 ? NO_DIFFS : item.diffIds.flatMap((id) => chat.diffs.get(id) ?? []);
      return <ToolRow item={item} diffs={diffs} onOpenDiff={props.onOpenDiff} />;
    }
    case 'diff': {
      const diff = chat.diffs.get(item.diffId);
      return diff ? <DiffLink diff={diff} onPress={() => props.onOpenDiff(diff.id)} /> : null;
    }
    case 'approval':
      return <ApprovalCard item={item} onAnswer={props.onAnswer} onTerminal={props.onTerminal} />;
    case 'notice':
      return <NoticeRow item={item} />;
  }
}
