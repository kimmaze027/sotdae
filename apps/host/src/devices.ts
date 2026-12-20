// Paired devices, stored as JSON (mode 0600) and re-read on every lookup.
// While the daemon runs it is the only writer: `sotdae-host devices revoke`
// asks it through the control socket, so a revocation cannot be lost to the
// daemon's own read-modify-write (pairing, last-seen times). The CLI edits the
// file itself only when no daemon is running.
import { existsSync, readFileSync } from 'node:fs';
import { z } from 'zod';
import { bytesEqual, fingerprint, fromBase64, toBase64 } from '@sotdae/protocol';
import { ensurePrivateFile, writePrivateFile } from './state.ts';

const pairedDeviceSchema = z.object({
  /** Fingerprint of the device public key. */
  id: z.string(),
  name: z.string(),
  /** Base64 X25519 public key. */
  publicKey: z.string(),
  pairedAt: z.number(),
  lastSeenAt: z.number().nullable(),
});

const devicesFileSchema = z.object({ version: z.literal(1), devices: z.array(pairedDeviceSchema) });

export type PairedDevice = z.infer<typeof pairedDeviceSchema>;
type DevicesFile = z.infer<typeof devicesFileSchema>;

export class DeviceStore {
  private readonly file: string;

  constructor(file: string) {
    this.file = file;
  }

  list(): PairedDevice[] {
    if (!existsSync(this.file)) return [];
    ensurePrivateFile(this.file);
    const parsed = devicesFileSchema.safeParse(JSON.parse(readFileSync(this.file, 'utf8')));
    if (!parsed.success) throw new Error(`${this.file} is not a Sotdae devices file.`);
    return parsed.data.devices;
  }

  findByKey(publicKey: Uint8Array): PairedDevice | undefined {
    return this.list().find((device) => bytesEqual(fromBase64(device.publicKey), publicKey));
  }

  /** Adds a device, or renames it when the key is already paired. */
  add(name: string, publicKey: Uint8Array, now = Date.now()): PairedDevice {
    const devices = this.list();
    const id = fingerprint(publicKey);
    const existing = devices.find((device) => device.id === id);
    if (existing) {
      existing.name = name;
      this.save(devices);
      return existing;
    }
    const device: PairedDevice = { id, name, publicKey: toBase64(publicKey), pairedAt: now, lastSeenAt: null };
    devices.push(device);
    this.save(devices);
    return device;
  }

  touch(id: string, now = Date.now()): void {
    const devices = this.list();
    const device = devices.find((d) => d.id === id);
    if (!device) return;
    device.lastSeenAt = now;
    this.save(devices);
  }

  /**
   * Removes the device whose id is or starts with `idOrPrefix` (at least 4
   * characters). Throws when the prefix is ambiguous.
   */
  revoke(idOrPrefix: string): PairedDevice | undefined {
    const needle = idOrPrefix.trim().toLowerCase();
    if (needle.length < 4) throw new Error('Give at least 4 characters of the device id.');
    const devices = this.list();
    const matches = devices.filter((device) => device.id === needle || device.id.startsWith(needle));
    if (matches.length > 1) throw new Error(`"${idOrPrefix}" matches ${matches.length} devices; give more of the id.`);
    const match = matches[0];
    if (!match) return undefined;
    this.save(devices.filter((device) => device !== match));
    return match;
  }

  private save(devices: PairedDevice[]): void {
    const content: DevicesFile = { version: 1, devices };
    writePrivateFile(this.file, `${JSON.stringify(content, null, 2)}\n`);
  }
}
