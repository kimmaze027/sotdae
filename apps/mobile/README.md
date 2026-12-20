# Sotdae mobile app

Expo (React Native, TypeScript) app for iOS and Android. It pairs with
`sotdae-host` on your computers, shows each computer's connection state and
sessions, starts new sessions from the host's presets, and runs a terminal
for each session.

## Development build

The app uses native modules that Expo Go does not ship with the right
configuration, so run it as a development build:

```sh
pnpm install                      # also builds the terminal page (postinstall)
cd apps/mobile
pnpm android                      # expo run:android: prebuild, Gradle build, install, Metro
pnpm ios                          # expo run:ios: needs Xcode and CocoaPods
```

`expo run:*` generates the `android/` and `ios/` folders (not committed) from
`app.json`. Android needs Android Studio's SDK and JDK 17; iOS needs a full
Xcode, not only the command line tools.

### Native modules

| Module | Why | Platform notes |
| --- | --- | --- |
| `expo-camera` | Scans the pairing QR code | Camera permission (iOS `NSCameraUsageDescription`, Android `CAMERA`); microphone is not requested |
| `expo-secure-store` | Device key and paired hosts | iOS Keychain, `AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY`; Android Keystore-backed, excluded from backups |
| `expo-crypto` | `crypto.getRandomValues` for key generation (Hermes has none) | |
| `react-native-webview` | Hosts the xterm.js terminal | |
| `expo-clipboard` | Paste a pairing link on devices without a camera | |
| `expo-build-properties` | Android `usesCleartextTraffic` | See below |

### Network

The phone connects to `ws://<address>:<port>` on the LAN. The WebSocket itself
is not TLS: everything after the first two frames is encrypted and
authenticated by the Noise channel described in
[docs/protocol.md](../../docs/protocol.md), and the host's key is pinned at
pairing. The platforms still need to allow a non-TLS socket:

- Android: `usesCleartextTraffic` is on (network security config cannot scope
  it to private IP ranges).
- iOS: `NSAllowsLocalNetworking` in App Transport Security, and
  `NSLocalNetworkUsageDescription` for the local network permission prompt
  (iOS 14 and later, real devices).

## Pairing without a camera

Simulators and emulators have no usable camera. Run
`sotdae-host pair --uri` and either paste the printed `sotdae://pair?…` link
in the pair screen, or open it as a deep link, which shows the pairing offer
for confirmation:

```sh
adb shell am start -a android.intent.action.VIEW -d "'sotdae://pair?…'"   # Android emulator
xcrun simctl openurl booted 'sotdae://pair?…'                            # iOS simulator
```

## Chat

Sessions started from a `claude` or `codex` preset open in the chat: the
conversation, tool calls (tap to expand the result), file changes (tap to open
the diff, with per-file navigation and syntax highlighting), and approval
cards with the agent's own choices. The composer sends the next prompt; Stop
interrupts the turn. **Terminal** in the header opens the same session's
terminal, and **Chat** there comes back. When the host could not start the
agent integration (for example a CLI too old), the session opens in the
terminal and the session list says why.

## Push notifications

The app can be told when an agent waits for an approval or ends a turn while
the app is not connected. What the notifications contain and who can see
them: [docs/privacy.md](../../docs/privacy.md).

Push needs values that belong to whoever publishes the build, read from the
environment by `app.config.js` at build time; none of them is committed:

| Variable | What |
| --- | --- |
| `SOTDAE_EAS_PROJECT_ID` | The EAS project id that Expo push tokens are issued for (`eas init`). |
| `SOTDAE_GOOGLE_SERVICES_FILE` | Path to the Firebase `google-services.json` for the Android package `io.github.kimmaze027.sotdae`. The FCM service account key goes into the EAS project's credentials (`eas credentials`), not into the app. |

iOS additionally needs an APNs key in the EAS project's credentials. Without
these values the app builds and runs, and the **Alerts** button says push is
not set up in this build.

Mute a computer with **Alerts** on its session list, or one session with
**Alerts** in its chat header. Tapping a notification opens that session's
chat.

## Terminal

`scripts/build-terminal-html.mjs` inlines `@xterm/xterm`, `@xterm/addon-fit`,
and `scripts/terminal-page.js` into one HTML page
(`src/terminal/terminalHtml.generated.ts`, generated on install, not
committed). The WebView loads only that page and blocks every navigation, so
terminal output cannot open links or pages. The row above the keyboard sends
Esc, Tab, arrows, Home/End, Page Up/Down, and a one-shot Ctrl modifier; the
terminal resizes the host's pseudo-terminal to the phone's viewport.
