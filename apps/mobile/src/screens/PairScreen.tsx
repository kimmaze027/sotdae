import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ActivityIndicator, Platform, Pressable, ScrollView, Text, TextInput, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { CameraView, useCameraPermissions } from 'expo-camera';
import * as Clipboard from 'expo-clipboard';
import { PairingUriError, decodePairingUri, fingerprint, type PairingOffer } from '@sotdae/protocol';
import { hosts } from '../connection';
import { hostIdFor } from '../hostPolicy';
import { getDeviceKey } from '../storage';
import { colors, common, useNow } from '../ui';

type Status = { kind: 'idle' } | { kind: 'pairing'; hostName: string } | { kind: 'error'; message: string };

function parse(text: string): { offer: PairingOffer } | { error: string } {
  try {
    return { offer: decodePairingUri(text) };
  } catch (error) {
    return { error: error instanceof PairingUriError ? capitalize(error.message) : 'Not a Sotdae pairing code.' };
  }
}

const capitalize = (text: string) => text.charAt(0).toUpperCase() + text.slice(1) + '.';

/**
 * Pairs with a computer from its QR code. A code that arrives as a link (the
 * system camera, or another app) is only shown for confirmation: opening a
 * link must never pair the phone by itself. A scanned or pasted code pairs at
 * once, unless it would replace a paired computer with a different key.
 */
export function PairScreen(props: { initialUri?: string; onPaired: (hostId: string) => void; onCancel: () => void }) {
  const [permission, requestPermission] = useCameraPermissions();
  const [status, setStatus] = useState<Status>({ kind: 'idle' });
  const [pasted, setPasted] = useState('');
  const [linked, setLinked] = useState(props.initialUri ?? null);
  const busy = useRef(false);
  // The scanner reports the same code on every frame; try each code once.
  const lastScanned = useRef<string | null>(null);
  const now = useNow();
  const linkedOffer = useMemo(() => (linked ? parse(linked) : null), [linked]);
  const conflict = linkedOffer && 'offer' in linkedOffer ? hosts.conflictFor(linkedOffer.offer) : undefined;
  // Shown so the user can compare it with the device id `sotdae-host pair` prints.
  const [deviceId, setDeviceId] = useState<string | null>(null);
  useEffect(() => {
    let active = true;
    getDeviceKey().then(
      (key) => active && setDeviceId(fingerprint(key.publicKey)),
      () => {},
    );
    return () => {
      active = false;
    };
  }, []);

  const pair = useCallback(
    async (text: string, confirmed: boolean) => {
      if (busy.current) return;
      const parsed = parse(text);
      if ('error' in parsed) {
        setStatus({ kind: 'error', message: parsed.error });
        return;
      }
      if (!confirmed && hosts.conflictFor(parsed.offer)) {
        setStatus({ kind: 'idle' });
        setLinked(text);
        return;
      }
      busy.current = true;
      setStatus({ kind: 'pairing', hostName: parsed.offer.hostName });
      try {
        const host = await hosts.pair(parsed.offer);
        props.onPaired(host.id);
      } catch (error) {
        setStatus({ kind: 'error', message: error instanceof Error ? error.message : String(error) });
      } finally {
        busy.current = false;
      }
    },
    [props],
  );

  const pairing = status.kind === 'pairing';

  return (
    <SafeAreaView style={common.screen} edges={['top', 'bottom']}>
      <View style={common.header}>
        <Pressable onPress={props.onCancel} hitSlop={8} accessibilityRole="button">
          <Text style={common.headerAction}>Back</Text>
        </Pressable>
        <Text style={common.title}>Pair a computer</Text>
      </View>
      <ScrollView contentContainerStyle={{ padding: 16, gap: 16 }} keyboardShouldPersistTaps="handled">
        {linkedOffer ? (
          <View style={[common.row, { gap: 8 }]}>
            {'offer' in linkedOffer ? (
              <>
                <Text style={[common.body, { fontWeight: '600' }]}>Pair with {linkedOffer.offer.hostName}?</Text>
                <Text style={common.muted}>host id {hostIdFor(linkedOffer.offer.hostPublicKey)}</Text>
                <Text style={common.muted}>
                  {linkedOffer.offer.addresses.join(', ')} · port {linkedOffer.offer.port}
                </Text>
                <Text style={common.muted}>
                  {linkedOffer.offer.expiresAt > now
                    ? `Code valid for ${Math.ceil((linkedOffer.offer.expiresAt - now) / 1000)} s.`
                    : 'This code may have expired; the computer will tell.'}
                </Text>
                {conflict ? (
                  <Text style={common.error}>
                    This replaces {conflict.name} (host id {conflict.id}), which you paired with a different key. Compare the
                    host id with what `sotdae-host pair` prints.
                  </Text>
                ) : null}
                <Text style={common.muted}>
                  Pair only with a computer you control: it will be able to show you anything, and you will type into it.
                </Text>
                <View style={{ flexDirection: 'row', gap: 10 }}>
                  <Pressable
                    style={[common.button, { flex: 1 }]}
                    disabled={pairing}
                    onPress={() => void pair(linked ?? '', true)}
                    accessibilityRole="button"
                  >
                    <Text style={common.buttonText}>Pair</Text>
                  </Pressable>
                  <Pressable style={[common.secondaryButton, { flex: 1 }]} onPress={() => setLinked(null)}>
                    <Text style={common.secondaryButtonText}>Dismiss</Text>
                  </Pressable>
                </View>
              </>
            ) : (
              <Text style={common.error}>{linkedOffer.error}</Text>
            )}
          </View>
        ) : null}

        <Text style={common.muted}>
          On your computer, run `sotdae-host pair` and point the camera at the code it prints.
        </Text>
        <View style={{ aspectRatio: 1, borderRadius: 16, overflow: 'hidden', backgroundColor: colors.surface }}>
          {permission?.granted ? (
            pairing ? null : (
              <CameraView
                style={{ flex: 1 }}
                facing="back"
                barcodeScannerSettings={{ barcodeTypes: ['qr'] }}
                onBarcodeScanned={(result) => {
                  if (result.data === lastScanned.current) return;
                  lastScanned.current = result.data;
                  void pair(result.data, false);
                }}
              />
            )
          ) : (
            <View style={{ flex: 1, alignItems: 'center', justifyContent: 'center', gap: 12, padding: 16 }}>
              <Text style={[common.body, { textAlign: 'center' }]}>
                {permission && !permission.canAskAgain
                  ? 'Camera access is off. Turn it on in Settings, or paste the code below.'
                  : 'Sotdae uses the camera only to read pairing codes.'}
              </Text>
              {!permission || permission.canAskAgain ? (
                <Pressable style={common.button} onPress={() => void requestPermission()} accessibilityRole="button">
                  <Text style={common.buttonText}>Allow camera</Text>
                </Pressable>
              ) : null}
            </View>
          )}
          {pairing ? (
            <View style={{ position: 'absolute', inset: 0, alignItems: 'center', justifyContent: 'center', gap: 12 }}>
              <ActivityIndicator color={colors.accent} />
              <Text style={common.body}>Pairing with {status.hostName}…</Text>
            </View>
          ) : null}
        </View>

        {status.kind === 'error' ? <Text style={common.error}>{status.message}</Text> : null}

        <Text style={common.muted}>
          No camera? Run `sotdae-host pair --uri` and paste the `sotdae://pair` link here.
        </Text>
        <TextInput
          value={pasted}
          onChangeText={setPasted}
          placeholder="sotdae://pair?…"
          placeholderTextColor={colors.muted}
          autoCapitalize="none"
          autoCorrect={false}
          multiline
          style={{
            color: colors.text,
            backgroundColor: colors.surface,
            borderRadius: 10,
            padding: 12,
            minHeight: 64,
            fontFamily: Platform.select({ ios: 'Menlo', default: 'monospace' }),
            fontSize: 12,
          }}
        />
        <View style={{ flexDirection: 'row', gap: 10 }}>
          <Pressable
            style={[common.secondaryButton, { flex: 1 }]}
            onPress={() => void Clipboard.getStringAsync().then(setPasted)}
            accessibilityRole="button"
          >
            <Text style={common.secondaryButtonText}>Paste</Text>
          </Pressable>
          <Pressable
            style={[common.button, { flex: 1 }, pairing || pasted.trim() === '' ? { opacity: 0.5 } : null]}
            disabled={pairing || pasted.trim() === ''}
            onPress={() => void pair(pasted, false)}
            accessibilityRole="button"
          >
            <Text style={common.buttonText}>Pair</Text>
          </Pressable>
        </View>
        {deviceId ? (
          <Text style={common.muted}>
            This phone&apos;s device id is {deviceId}. After pairing, `sotdae-host pair` prints the same id.
          </Text>
        ) : null}
      </ScrollView>
    </SafeAreaView>
  );
}
