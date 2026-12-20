// The parts of a conversation: messages, tool calls, file changes, approval
// cards, and notices. Each is memoized on its item, which the reducer replaces
// only when it changes, so a streaming message re-renders alone.
import { memo, useState } from 'react';
import { ActivityIndicator, Platform, Pressable, ScrollView, Text, View, type TextStyle } from 'react-native';
import type { AgentKind, ApprovalChoice, DiffEvent } from '@sotdae/protocol';
import { colors, common } from '../ui';
import { segments } from './markdown.ts';
import type { ApprovalItem, MessageItem, NoticeItem, ToolItem } from './reducer.ts';

export const mono: TextStyle = { fontFamily: Platform.select({ ios: 'Menlo', default: 'monospace' }), fontSize: 13 };

/** Longest text shown before "Show more"; the rest renders on request. */
const COLLAPSED_CHARS = 4000;

export const AGENT_LABELS: Record<AgentKind, string> = { claude: 'Claude Code', codex: 'Codex' };

export const MessageRow = memo(function MessageRow({ item }: { item: MessageItem }) {
  const [full, setFull] = useState(false);
  const long = item.text.length > COLLAPSED_CHARS;
  const text = long && !full ? `${item.text.slice(0, COLLAPSED_CHARS)}…` : item.text;
  if (item.role === 'user') {
    return (
      <View style={{ alignSelf: 'flex-end', maxWidth: '88%', backgroundColor: colors.surfaceRaised, borderRadius: 14, padding: 12 }}>
        <Text style={common.body} selectable>
          {text}
        </Text>
        {long ? <ShowMore full={full} onToggle={() => setFull(!full)} /> : null}
      </View>
    );
  }
  return (
    <View style={{ gap: 8 }}>
      {segments(text).map((segment, i) =>
        segment.kind === 'code' ? (
          <ScrollView
            key={i}
            horizontal
            style={{ backgroundColor: colors.surface, borderRadius: 8 }}
            contentContainerStyle={{ padding: 10 }}
          >
            <Text style={[mono, { color: colors.text }]} selectable>
              {segment.text}
            </Text>
          </ScrollView>
        ) : (
          <Text key={i} style={[common.body, { lineHeight: 21 }]} selectable>
            {segment.text}
          </Text>
        ),
      )}
      {item.done ? null : <ActivityIndicator size="small" color={colors.muted} style={{ alignSelf: 'flex-start' }} />}
      {long ? <ShowMore full={full} onToggle={() => setFull(!full)} /> : null}
    </View>
  );
});

function ShowMore(props: { full: boolean; onToggle: () => void }) {
  return (
    <Pressable onPress={props.onToggle} hitSlop={8} accessibilityRole="button">
      <Text style={[common.headerAction, { fontSize: 14 }]}>{props.full ? 'Show less' : 'Show more'}</Text>
    </Pressable>
  );
}

const TOOL_STATUS: Record<ToolItem['status'], { mark: string; color: string; a11y: string }> = {
  running: { mark: '…', color: colors.warn, a11y: 'running' },
  completed: { mark: '✓', color: colors.good, a11y: 'completed' },
  failed: { mark: '✕', color: colors.bad, a11y: 'failed' },
  declined: { mark: '⊘', color: colors.muted, a11y: 'declined' },
};

export const ToolRow = memo(
  function ToolRow(props: { item: ToolItem; diffs: DiffEvent[]; onOpenDiff: (diffId: string) => void }) {
    const { item } = props;
    const [open, setOpen] = useState(false);
    const status = TOOL_STATUS[item.status];
    return (
      <View style={{ backgroundColor: colors.surface, borderRadius: 10, overflow: 'hidden' }}>
        <Pressable
          onPress={() => setOpen(!open)}
          accessibilityRole="button"
          accessibilityState={{ expanded: open }}
          accessibilityLabel={`${item.name}, ${status.a11y}. ${item.title}`}
          style={({ pressed }) => ({ flexDirection: 'row', gap: 8, padding: 10, alignItems: 'flex-start', opacity: pressed ? 0.7 : 1 })}
        >
          {item.status === 'running' ? (
            <ActivityIndicator size="small" color={status.color} style={{ width: 16 }} />
          ) : (
            <Text style={{ color: status.color, width: 16, textAlign: 'center', fontWeight: '700' }}>{status.mark}</Text>
          )}
          <View style={{ flex: 1, gap: 2 }}>
            <Text style={[common.muted, { fontWeight: '600' }]}>{item.name}</Text>
            {item.title ? (
              <Text style={[mono, { color: colors.text }]} numberOfLines={open ? undefined : 2} selectable={open}>
                {item.title}
              </Text>
            ) : null}
          </View>
          <Text style={common.muted}>{open ? '▾' : '▸'}</Text>
        </Pressable>
        {open && item.result ? (
          <ScrollView
            horizontal
            style={{ borderTopWidth: 1, borderTopColor: colors.border, backgroundColor: colors.background }}
            contentContainerStyle={{ padding: 10 }}
          >
            <Text style={[mono, { color: colors.muted }]} selectable>
              {item.result}
              {item.truncated ? '\n…' : ''}
            </Text>
          </ScrollView>
        ) : null}
        {props.diffs.length > 0 ? (
          <View style={{ borderTopWidth: 1, borderTopColor: colors.border, padding: 6, gap: 4 }}>
            {props.diffs.map((diff) => (
              <DiffLink key={diff.id} diff={diff} onPress={() => props.onOpenDiff(diff.id)} />
            ))}
          </View>
        ) : null}
      </View>
    );
  },
  (a, b) =>
    a.item === b.item &&
    a.onOpenDiff === b.onOpenDiff &&
    a.diffs.length === b.diffs.length &&
    a.diffs.every((diff, i) => diff === b.diffs[i]),
);

export function DiffLink(props: { diff: DiffEvent; onPress: () => void }) {
  const { diff } = props;
  return (
    <Pressable
      onPress={props.onPress}
      accessibilityRole="button"
      accessibilityLabel={`Changes to ${diff.path}: ${diff.additions} added, ${diff.deletions} removed lines`}
      style={({ pressed }) => ({
        flexDirection: 'row',
        alignItems: 'center',
        gap: 8,
        paddingHorizontal: 8,
        paddingVertical: 8,
        borderRadius: 8,
        backgroundColor: pressed ? colors.surfaceRaised : colors.background,
      })}
    >
      <Text style={[mono, { color: colors.text, flex: 1 }]} numberOfLines={1} ellipsizeMode="head">
        {diff.path}
      </Text>
      <Text style={[mono, { color: colors.good }]}>+{diff.additions}</Text>
      <Text style={[mono, { color: colors.bad }]}>−{diff.deletions}</Text>
      <Text style={common.muted}>›</Text>
    </Pressable>
  );
}

const RESOLVED_BY: Record<'phone' | 'terminal' | 'agent', string> = {
  phone: 'on a phone',
  terminal: 'in the terminal',
  agent: 'by the agent',
};

export const ApprovalCard = memo(function ApprovalCard(props: {
  item: ApprovalItem;
  onAnswer: (approvalId: string, choiceId: string) => void;
  onTerminal: () => void;
}) {
  const { item } = props;
  const [open, setOpen] = useState(false);
  const resolved = item.resolution;
  const longDetail = item.detail.split('\n').length > 8 || item.detail.length > 600;
  const chosen = resolved?.choiceId ? item.choices.find((c) => c.id === resolved.choiceId) : undefined;
  return (
    <View
      style={{
        borderRadius: 12,
        padding: 12,
        gap: 10,
        borderWidth: 1,
        borderColor: resolved ? colors.border : colors.accent,
        backgroundColor: colors.surface,
      }}
      accessibilityLabel={resolved ? undefined : `Approval needed: ${item.title}`}
    >
      <Text style={[common.body, { fontWeight: '600' }]}>{item.title}</Text>
      {item.detail ? (
        <Pressable onPress={() => longDetail && setOpen(!open)} disabled={!longDetail} accessibilityRole={longDetail ? 'button' : undefined}>
          <Text style={[mono, { color: colors.text }]} numberOfLines={longDetail && !open ? 8 : undefined} selectable={!longDetail || open}>
            {item.detail}
          </Text>
          {longDetail ? <Text style={[common.muted, { marginTop: 4 }]}>{open ? 'Show less' : 'Show all'}</Text> : null}
        </Pressable>
      ) : null}
      {resolved ? (
        <Text style={common.muted}>
          {resolved.by === 'agent' && !chosen ? 'No longer waiting for an answer.' : `${chosen ? `“${chosen.label}”` : 'Answered'} ${RESOLVED_BY[resolved.by]}.`}
        </Text>
      ) : item.choices.length === 0 ? (
        <Pressable style={common.secondaryButton} onPress={props.onTerminal} accessibilityRole="button">
          <Text style={common.secondaryButtonText}>Answer in the terminal</Text>
        </Pressable>
      ) : (
        <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}>
          {item.choices.map((choice) => (
            <ChoiceButton
              key={choice.id}
              choice={choice}
              sending={item.sending === choice.id}
              disabled={item.sending !== null}
              onPress={() => props.onAnswer(item.id, choice.id)}
            />
          ))}
        </View>
      )}
      {item.failure && !resolved ? <Text style={common.error}>Not sent: {item.failure}</Text> : null}
    </View>
  );
});

function ChoiceButton(props: { choice: ApprovalChoice; sending: boolean; disabled: boolean; onPress: () => void }) {
  const { choice } = props;
  const primary = choice.kind === 'approve';
  const danger = choice.kind === 'deny';
  return (
    <Pressable
      onPress={props.onPress}
      disabled={props.disabled}
      accessibilityRole="button"
      accessibilityState={{ disabled: props.disabled, busy: props.sending }}
      style={({ pressed }) => ({
        minHeight: 44,
        minWidth: 88,
        flexGrow: 1,
        paddingHorizontal: 14,
        paddingVertical: 10,
        borderRadius: 10,
        alignItems: 'center',
        justifyContent: 'center',
        borderWidth: danger ? 1 : 0,
        borderColor: colors.bad,
        backgroundColor: primary ? colors.accent : danger ? 'transparent' : colors.surfaceRaised,
        opacity: props.disabled && !props.sending ? 0.5 : pressed ? 0.8 : 1,
      })}
    >
      {props.sending ? (
        <ActivityIndicator size="small" color={primary ? colors.accentText : colors.text} />
      ) : (
        <Text style={{ fontSize: 15, fontWeight: '600', color: primary ? colors.accentText : danger ? colors.bad : colors.text }}>
          {choice.label}
        </Text>
      )}
    </Pressable>
  );
}

export const NoticeRow = memo(function NoticeRow({ item }: { item: NoticeItem }) {
  return (
    <Text style={[item.tone === 'error' ? common.error : common.muted, { textAlign: 'center', paddingHorizontal: 12 }]} selectable>
      {item.text}
    </Text>
  );
});
