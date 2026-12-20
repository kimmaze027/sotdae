// The host's long-term X25519 key pair, created on first start.
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { existsSync, readFileSync } from 'node:fs';
import { fromBase64, generateKeyPair, publicKeyFromSecret, toBase64, type KeyPair } from '@sotdae/protocol';
import { ensurePrivateFile, writePrivateFile } from './state.ts';

/** Short, human-comparable fingerprint of a public key: 16 hex digits in groups of 4. */
export function fingerprint(publicKey: Uint8Array): string {
  const hex = createHash('sha256').update(publicKey).digest('hex').slice(0, 16);
  return hex.match(/.{4}/g)!.join('-');
}

const hostKeyFileSchema = z.object({ version: z.literal(1), secretKey: z.string() });

export function loadOrCreateHostKey(file: string, warn: (message: string) => void): KeyPair {
  if (existsSync(file)) {
    if (ensurePrivateFile(file)) warn(`${file} was readable by other users; set it to 0600.`);
    const stored = hostKeyFileSchema.safeParse(JSON.parse(readFileSync(file, 'utf8')));
    if (!stored.success) throw new Error(`${file} is not a Sotdae host key file.`);
    const secretKey = fromBase64(stored.data.secretKey);
    if (secretKey.length !== 32) throw new Error(`${file} holds an invalid key.`);
    return { secretKey, publicKey: publicKeyFromSecret(secretKey) };
  }
  const key = generateKeyPair();
  writePrivateFile(
    file,
    `${JSON.stringify({ version: 1, publicKey: toBase64(key.publicKey), secretKey: toBase64(key.secretKey) }, null, 2)}\n`,
  );
  return key;
}
