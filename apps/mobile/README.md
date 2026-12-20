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

## Terminal

`scripts/build-terminal-html.mjs` inlines `@xterm/xterm`, `@xterm/addon-fit`,
and `scripts/terminal-page.js` into one HTML page
(`src/terminal/terminalHtml.generated.ts`, generated on install, not
committed). The WebView loads only that page and blocks every navigation, so
terminal output cannot open links or pages. The row above the keyboard sends
Esc, Tab, arrows, Home/End, Page Up/Down, and a one-shot Ctrl modifier; the
terminal resizes the host's pseudo-terminal to the phone's viewport.
