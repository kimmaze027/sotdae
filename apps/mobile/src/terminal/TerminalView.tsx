// xterm.js in a WebView. The page (terminalHtml.generated.ts, built from
// scripts/terminal-page.js) is local and self-contained; it never loads
// anything from the network and every navigation away from it is blocked, so
// terminal output (untrusted) cannot open pages or links.
import { forwardRef, useCallback, useImperativeHandle, useRef } from 'react';
import { StyleSheet } from 'react-native';
import { WebView, type WebViewMessageEvent } from 'react-native-webview';
import { TERMINAL_HTML } from './terminalHtml.generated';
import { colors } from '../ui';

export type ExtraKey = 'esc' | 'tab' | 'up' | 'down' | 'left' | 'right' | 'home' | 'end' | 'pageup' | 'pagedown';

export interface TerminalHandle {
  /** Writes base64 terminal output. Calls within one frame are batched. */
  write(base64: string): void;
  /** Writes a local notice (not from the host), dimmed. */
  notice(text: string): void;
  reset(): void;
  key(name: ExtraKey): void;
  setCtrl(active: boolean): void;
  focus(): void;
  blur(): void;
}

type PageMessage =
  | { type: 'ready'; cols: number; rows: number }
  | { type: 'resize'; cols: number; rows: number }
  | { type: 'input'; data: string }
  | { type: 'ctrl'; active: boolean };

export interface TerminalViewProps {
  onReady: (cols: number, rows: number) => void;
  onResize: (cols: number, rows: number) => void;
  /** Base64 bytes typed by the user. */
  onInput: (base64: string) => void;
  onCtrlConsumed: () => void;
}

const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;

function isPageMessage(value: unknown): value is PageMessage {
  if (typeof value !== 'object' || value === null) return false;
  const message = value as Record<string, unknown>;
  switch (message.type) {
    case 'ready':
    case 'resize':
      return Number.isInteger(message.cols) && Number.isInteger(message.rows);
    case 'input':
      return typeof message.data === 'string' && BASE64.test(message.data);
    case 'ctrl':
      return typeof message.active === 'boolean';
    default:
      return false;
  }
}

function utf8ToBase64(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

export const TerminalView = forwardRef<TerminalHandle, TerminalViewProps>(function TerminalView(props, ref) {
  const webView = useRef<WebView<object>>(null);
  const pending = useRef<string[]>([]);
  const flushScheduled = useRef(false);
  const propsRef = useRef(props);
  propsRef.current = props;

  const run = useCallback((script: string) => {
    webView.current?.injectJavaScript(`${script};true;`);
  }, []);

  const flush = useCallback(() => {
    flushScheduled.current = false;
    const chunks = pending.current;
    pending.current = [];
    if (chunks.length > 0) run(chunks.map((chunk) => `window.sotdae.write(${JSON.stringify(chunk)})`).join(';'));
  }, [run]);

  const write = useCallback(
    (base64: string) => {
      pending.current.push(base64);
      if (!flushScheduled.current) {
        flushScheduled.current = true;
        requestAnimationFrame(flush);
      }
    },
    [flush],
  );

  useImperativeHandle(
    ref,
    () => ({
      write,
      notice(text) {
        write(utf8ToBase64(`\r\n\x1b[2m[${text}]\x1b[0m\r\n`));
      },
      reset() {
        pending.current = [];
        run('window.sotdae.reset()');
      },
      key(name) {
        run(`window.sotdae.key(${JSON.stringify(name)})`);
      },
      setCtrl(active) {
        run(`window.sotdae.setCtrl(${active ? 'true' : 'false'})`);
      },
      focus() {
        run('window.sotdae.focus()');
      },
      blur() {
        run('window.sotdae.blur()');
      },
    }),
    [run, write],
  );

  const onMessage = useCallback((event: WebViewMessageEvent) => {
    let message: unknown;
    try {
      message = JSON.parse(event.nativeEvent.data);
    } catch {
      return;
    }
    if (!isPageMessage(message)) return;
    const handlers = propsRef.current;
    switch (message.type) {
      case 'ready':
        return handlers.onReady(message.cols, message.rows);
      case 'resize':
        return handlers.onResize(message.cols, message.rows);
      case 'input':
        return handlers.onInput(message.data);
      case 'ctrl':
        return handlers.onCtrlConsumed();
    }
  }, []);

  return (
    // WebView's default type parameter (undefined) collapses its props to never.
    <WebView<object>
      ref={webView}
      style={styles.webView}
      containerStyle={styles.webView}
      source={{ html: TERMINAL_HTML, baseUrl: 'about:blank' }}
      // Every URL must pass the whitelist so that onShouldStartLoadWithRequest
      // sees it: the WebView hands URLs outside the whitelist to the OS to open.
      originWhitelist={['*']}
      onShouldStartLoadWithRequest={(request) => request.url.startsWith('about:')}
      setSupportMultipleWindows={false}
      javaScriptEnabled
      domStorageEnabled={false}
      cacheEnabled={false}
      incognito
      allowFileAccess={false}
      allowsLinkPreview={false}
      dataDetectorTypes={['none']}
      keyboardDisplayRequiresUserAction={false}
      hideKeyboardAccessoryView
      scrollEnabled={false}
      bounces={false}
      overScrollMode="never"
      automaticallyAdjustContentInsets={false}
      contentInsetAdjustmentBehavior="never"
      textZoom={100}
      onMessage={onMessage}
    />
  );
});

const styles = StyleSheet.create({
  webView: { flex: 1, backgroundColor: colors.background },
});
