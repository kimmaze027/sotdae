// Runs inside the terminal WebView, next to xterm.js. Talks to React Native
// through window.ReactNativeWebView.postMessage (out) and window.sotdae (in,
// called by injectJavaScript). Plain browser JavaScript: it is inlined into
// the generated HTML as is.
(function () {
  var post = function (message) {
    window.ReactNativeWebView.postMessage(JSON.stringify(message));
  };

  var term = new Terminal({
    cursorBlink: true,
    fontFamily: 'Menlo, "DejaVu Sans Mono", "Roboto Mono", monospace',
    fontSize: 13,
    scrollback: 5000,
    allowProposedApi: false,
    macOptionIsMeta: true,
    // Links in terminal output (OSC 8) never open anything.
    linkHandler: { activate: function () {} },
    theme: { background: '#0E1424', foreground: '#E6E9F0', cursor: '#F2B84B', selectionBackground: '#3A4A70' },
  });
  var fit = new FitAddon.FitAddon();
  term.loadAddon(fit);
  term.open(document.getElementById('terminal'));

  var ctrl = false;
  var encoder = new TextEncoder();

  function sendBytes(bytes) {
    var binary = '';
    for (var i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
    post({ type: 'input', data: btoa(binary) });
  }

  // Ctrl from the extra-keys row applies to the next typed character.
  function applyCtrl(text) {
    if (!ctrl || text.length !== 1) return text;
    ctrl = false;
    post({ type: 'ctrl', active: false });
    var c = text.toUpperCase().charCodeAt(0);
    if (c >= 64 && c <= 95) return String.fromCharCode(c - 64); // @ A-Z [ \ ] ^ _
    if (c === 32) return '\x00';
    if (c === 63) return '\x7f';
    return text;
  }

  term.onData(function (data) {
    sendBytes(encoder.encode(applyCtrl(data)));
  });
  term.onBinary(function (data) {
    var bytes = new Uint8Array(data.length);
    for (var i = 0; i < data.length; i++) bytes[i] = data.charCodeAt(i) & 0xff;
    sendBytes(bytes);
  });
  term.onResize(function (size) {
    post({ type: 'resize', cols: size.cols, rows: size.rows });
  });

  function refit() {
    try {
      fit.fit();
    } catch (e) {
      // Not laid out yet.
    }
  }
  window.addEventListener('resize', refit);

  var KEYS = {
    esc: '\x1b',
    tab: '\t',
    up: ['\x1b[A', '\x1bOA'],
    down: ['\x1b[B', '\x1bOB'],
    right: ['\x1b[C', '\x1bOC'],
    left: ['\x1b[D', '\x1bOD'],
    home: ['\x1b[H', '\x1bOH'],
    end: ['\x1b[F', '\x1bOF'],
    pageup: '\x1b[5~',
    pagedown: '\x1b[6~',
  };

  window.sotdae = {
    write: function (base64) {
      var binary = atob(base64);
      var bytes = new Uint8Array(binary.length);
      for (var i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
      term.write(bytes);
    },
    reset: function () {
      term.reset();
    },
    key: function (name) {
      var seq = KEYS[name];
      if (Array.isArray(seq)) seq = term.modes.applicationCursorKeysMode ? seq[1] : seq[0];
      if (seq) sendBytes(encoder.encode(seq));
    },
    text: function (text) {
      sendBytes(encoder.encode(applyCtrl(text)));
    },
    setCtrl: function (active) {
      ctrl = !!active;
    },
    focus: function () {
      term.focus();
    },
    blur: function () {
      term.blur();
    },
  };

  refit();
  post({ type: 'ready', cols: term.cols, rows: term.rows });
})();
