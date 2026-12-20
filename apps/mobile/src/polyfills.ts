// The protocol's key generation reads crypto.getRandomValues, which Hermes does
// not provide. expo-crypto fills it from the OS CSPRNG.
import { getRandomValues } from 'expo-crypto';

const target = globalThis as { crypto?: { getRandomValues?: unknown } };
if (typeof target.crypto?.getRandomValues !== 'function') {
  target.crypto = { ...target.crypto, getRandomValues };
}
