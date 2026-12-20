// Keys and paired hosts, kept in the OS secure store (iOS Keychain, Android
// Keystore-backed storage). The device key lets its holder run commands on
// every paired computer, so items are readable only on this device after the
// first unlock and are excluded from backups and keychain sync.
import * as SecureStore from 'expo-secure-store';
import { fromBase64, generateKeyPair, publicKeyFromSecret, toBase64, type KeyPair } from '@sotdae/protocol';

/** Readable only on this device after the first unlock; not in backups. Used for every item the app stores. */
export const OPTIONS: SecureStore.SecureStoreOptions = {
  keychainAccessible: SecureStore.AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY,
};
const DEVICE_KEY = 'sotdae.device-key';
const HOST_INDEX = 'sotdae.hosts';
const FORGOTTEN = 'sotdae.forgotten-hosts';
const hostItem = (id: string) => `sotdae.host.${id}`;

export interface StoredHost {
  /** Fingerprint of `hostPublicKey`; see hostPolicy.hostIdFor. */
  id: string;
  name: string;
  /** Addresses to try, the last one that worked first. */
  addresses: string[];
  port: number;
  /** Base64 X25519 static public key of the host. */
  hostPublicKey: string;
  /** Milliseconds since the Unix epoch. */
  pairedAt: number;
}

let deviceKey: Promise<KeyPair> | null = null;

/** The phone's long-term key pair, created on first use. */
export function getDeviceKey(): Promise<KeyPair> {
  deviceKey ??= (async () => {
    const stored = await SecureStore.getItemAsync(DEVICE_KEY, OPTIONS);
    if (stored) {
      const secretKey = fromBase64(stored);
      return { secretKey, publicKey: publicKeyFromSecret(secretKey) };
    }
    const key = generateKeyPair();
    await SecureStore.setItemAsync(DEVICE_KEY, toBase64(key.secretKey), OPTIONS);
    return key;
  })();
  deviceKey.catch(() => {
    deviceKey = null;
  });
  return deviceKey;
}

async function readIndex(): Promise<string[]> {
  const raw = await SecureStore.getItemAsync(HOST_INDEX, OPTIONS);
  if (!raw) return [];
  const ids: unknown = JSON.parse(raw);
  return Array.isArray(ids) ? ids.filter((id): id is string => typeof id === 'string') : [];
}

export async function loadHosts(): Promise<StoredHost[]> {
  const hosts: StoredHost[] = [];
  for (const id of await readIndex()) {
    const raw = await SecureStore.getItemAsync(hostItem(id), OPTIONS);
    if (raw) hosts.push(JSON.parse(raw) as StoredHost);
  }
  return hosts;
}

export async function saveHost(host: StoredHost): Promise<void> {
  await SecureStore.setItemAsync(hostItem(host.id), JSON.stringify(host), OPTIONS);
  const ids = await readIndex();
  if (!ids.includes(host.id)) {
    await SecureStore.setItemAsync(HOST_INDEX, JSON.stringify([...ids, host.id]), OPTIONS);
  }
}

/**
 * Hosts forgotten while out of reach, which may still push to this phone.
 * The app tells each one to stop when it can reach it again.
 */
export async function loadForgottenHosts(): Promise<StoredHost[]> {
  const raw = await SecureStore.getItemAsync(FORGOTTEN, OPTIONS);
  const hosts: unknown = raw ? JSON.parse(raw) : [];
  // Written only by saveForgottenHosts on this device, from StoredHost values.
  const stored = hosts as StoredHost[];
  return Array.isArray(hosts) ? stored : [];
}

export async function saveForgottenHosts(hosts: readonly StoredHost[]): Promise<void> {
  await SecureStore.setItemAsync(FORGOTTEN, JSON.stringify(hosts), OPTIONS);
}

export async function removeHost(id: string): Promise<void> {
  const ids = await readIndex();
  await SecureStore.setItemAsync(HOST_INDEX, JSON.stringify(ids.filter((x) => x !== id)), OPTIONS);
  await SecureStore.deleteItemAsync(hostItem(id), OPTIONS);
}
