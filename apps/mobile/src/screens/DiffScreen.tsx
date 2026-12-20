// One file's change from an agent session, with syntax highlighting and
// navigation between every file the session changed.
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { FlatList, Pressable, Text, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import type { DiffEvent } from '@sotdae/protocol';
import { mono } from '../chat/ChatItems';
import { parseUnified, type DiffLine } from '../chat/diff.ts';
import { highlightLine, languageFor, type Token, type TokenKind } from '../chat/highlight.ts';
import { chatStore } from '../chat/store.ts';
import { colors, common } from '../ui';

const TOKEN_COLORS: Record<TokenKind, string> = {
  plain: colors.text,
  keyword: '#C9A2F2',
  string: '#9DD39B',
  comment: '#7D88A1',
  number: '#F2B36F',
};

const LINE_BACKGROUND: Record<DiffLine['kind'], string> = {
  add: 'rgba(79, 196, 138, 0.16)',
  del: 'rgba(240, 106, 106, 0.16)',
  context: 'transparent',
  hunk: colors.surface,
  note: 'transparent',
};

const MARK: Record<DiffLine['kind'], string> = { add: '+', del: '−', context: ' ', hunk: '', note: '' };

interface Row extends DiffLine {
  key: string;
  tokens: Token[];
}

/** Display rows of a diff, highlighted. Block comments carry across lines within a hunk. */
function rowsOf(diff: DiffEvent): Row[] {
  const language = languageFor(diff.path);
  let inBlock = false;
  return parseUnified(diff.unified).map((line, i) => {
    if (line.kind === 'hunk' || line.kind === 'note') {
      inBlock = false;
      return { ...line, key: String(i), tokens: [{ kind: 'plain', text: line.text }] };
    }
    const result = highlightLine(line.text, language, inBlock);
    inBlock = result.inBlock;
    return { ...line, key: String(i), tokens: result.tokens };
  });
}

function splitPath(path: string): { dir: string; name: string } {
  const slash = path.lastIndexOf('/');
  return slash < 0 ? { dir: '', name: path } : { dir: path.slice(0, slash + 1), name: path.slice(slash + 1) };
}

export function DiffScreen(props: { hostId: string; sessionId: string; diffId: string; onBack: () => void }) {
  const store = useMemo(() => chatStore(props.hostId, props.sessionId), [props.hostId, props.sessionId]);
  const chat = useSyncExternalStore(store.subscribe, store.getState);
  const [current, setCurrent] = useState(props.diffId);
  const order = chat.diffOrder;
  const index = order.indexOf(current);
  const diff = chat.diffs.get(current);
  const rows = useMemo(() => (diff ? rowsOf(diff) : []), [diff]);
  const gutter = useMemo(() => String(rows.reduce((max, r) => Math.max(max, r.oldLine ?? 0, r.newLine ?? 0), 0)).length, [rows]);
  const go = (to: number) => {
    const id = order[to];
    if (id !== undefined) setCurrent(id);
  };
  const path = diff ? splitPath(diff.path) : null;
  const files = useRef<FlatList<string>>(null);
  // Keep the open file's tab in view, also when it was chosen with Previous/Next.
  useEffect(() => {
    if (index >= 0) files.current?.scrollToIndex({ index, viewPosition: 0.5 });
  }, [index]);

  return (
    <SafeAreaView style={common.screen} edges={['top', 'bottom']}>
      <View style={[common.header, { paddingVertical: 8 }]}>
        <Pressable onPress={props.onBack} hitSlop={8} accessibilityRole="button">
          <Text style={common.headerAction}>Back</Text>
        </Pressable>
        <View style={{ flex: 1 }}>
          <Text style={[common.body, { fontWeight: '600' }]} numberOfLines={1}>
            {path?.name ?? 'File'}
          </Text>
          <Text style={common.muted} numberOfLines={1} ellipsizeMode="head">
            {path?.dir || ' '}
          </Text>
        </View>
        {diff ? (
          <Text style={mono}>
            <Text style={{ color: colors.good }}>+{diff.additions}</Text> <Text style={{ color: colors.bad }}>−{diff.deletions}</Text>
          </Text>
        ) : null}
      </View>
      {order.length > 1 ? (
        <FlatList
          ref={files}
          horizontal
          data={order}
          keyExtractor={(id) => id}
          showsHorizontalScrollIndicator={false}
          style={{ flexGrow: 0, borderBottomWidth: 1, borderBottomColor: colors.border }}
          contentContainerStyle={{ padding: 8, gap: 8 }}
          // A tab not laid out yet: scroll near it; the next change of file corrects it.
          onScrollToIndexFailed={(info) => files.current?.scrollToOffset({ offset: info.averageItemLength * info.index })}
          renderItem={({ item: id }) => {
            const file = chat.diffs.get(id);
            const selected = id === current;
            return (
              <Pressable
                onPress={() => setCurrent(id)}
                accessibilityRole="tab"
                accessibilityState={{ selected }}
                style={{
                  paddingHorizontal: 12,
                  paddingVertical: 8,
                  borderRadius: 16,
                  backgroundColor: selected ? colors.accent : colors.surfaceRaised,
                }}
              >
                <Text style={{ color: selected ? colors.accentText : colors.text, fontSize: 14 }} numberOfLines={1}>
                  {file ? splitPath(file.path).name : id}
                </Text>
              </Pressable>
            );
          }}
        />
      ) : null}
      <FlatList
        data={rows}
        keyExtractor={(row) => row.key}
        initialNumToRender={40}
        windowSize={11}
        contentContainerStyle={{ paddingVertical: 8 }}
        renderItem={({ item }) => <DiffRow row={item} gutter={gutter} />}
        ListEmptyComponent={
          <Text style={[common.muted, { padding: 16 }]}>{diff ? 'No line changes (a rename or an empty file).' : 'This change is no longer available.'}</Text>
        }
        ListFooterComponent={
          diff?.truncated ? (
            <Text style={[common.muted, { padding: 16 }]}>This diff was cut short. The computer has the full change.</Text>
          ) : undefined
        }
      />
      {order.length > 1 ? (
        <View
          style={{
            flexDirection: 'row',
            alignItems: 'center',
            gap: 12,
            padding: 8,
            borderTopWidth: 1,
            borderTopColor: colors.border,
            backgroundColor: colors.surface,
          }}
        >
          <Pressable
            style={[common.secondaryButton, { opacity: index > 0 ? 1 : 0.4 }]}
            disabled={index <= 0}
            onPress={() => go(index - 1)}
            accessibilityRole="button"
            accessibilityLabel="Previous file"
          >
            <Text style={common.secondaryButtonText}>‹ Previous</Text>
          </Pressable>
          <Text style={[common.muted, { flex: 1, textAlign: 'center' }]}>
            File {index + 1} of {order.length}
          </Text>
          <Pressable
            style={[common.secondaryButton, { opacity: index < order.length - 1 ? 1 : 0.4 }]}
            disabled={index >= order.length - 1}
            onPress={() => go(index + 1)}
            accessibilityRole="button"
            accessibilityLabel="Next file"
          >
            <Text style={common.secondaryButtonText}>Next ›</Text>
          </Pressable>
        </View>
      ) : null}
    </SafeAreaView>
  );
}

function DiffRow(props: { row: Row; gutter: number }) {
  const { row } = props;
  if (row.kind === 'hunk' || row.kind === 'note') {
    return (
      <Text style={[mono, { color: colors.muted, backgroundColor: LINE_BACKGROUND[row.kind], paddingHorizontal: 8, paddingVertical: 4 }]}>
        {row.text}
      </Text>
    );
  }
  const number = (n: number | null) => (n === null ? '' : String(n)).padStart(props.gutter, ' ');
  return (
    <View style={{ flexDirection: 'row', backgroundColor: LINE_BACKGROUND[row.kind] }}>
      <Text style={[mono, { color: colors.muted, paddingLeft: 6 }]} accessibilityElementsHidden importantForAccessibility="no">
        {number(row.oldLine)} {number(row.newLine)} {MARK[row.kind]}
      </Text>
      <Text style={[mono, { flex: 1, paddingLeft: 6, paddingRight: 8, color: colors.text }]} selectable>
        {row.tokens.map((token, i) => (
          <Text key={i} style={{ color: TOKEN_COLORS[token.kind] }}>
            {token.text}
          </Text>
        ))}
      </Text>
    </View>
  );
}
