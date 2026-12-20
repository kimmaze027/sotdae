// LAN addresses to put in the pairing code, most useful first.
import { hostname, networkInterfaces } from 'node:os';
import { cleanName } from '@sotdae/protocol';

// Virtual interfaces a phone on the LAN cannot reach.
const VIRTUAL = /^(lo|docker|br-|veth|virbr|vmnet|vboxnet|utun|awdl|llw|bridge|tun|tap|zt|tailscale|ham)/i;
/** 100.64.0.0/10, shared address space that VPN overlays use. */
const SHARED = /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./;
const MAX_ADDRESSES = 8;

export function lanAddresses(): string[] {
  const preferred: string[] = [];
  const others: string[] = [];
  for (const [name, entries] of Object.entries(networkInterfaces())) {
    for (const entry of entries ?? []) {
      if (entry.internal || entry.family !== 'IPv4' || entry.address.startsWith('169.254.')) continue;
      (VIRTUAL.test(name) || SHARED.test(entry.address) ? others : preferred).push(entry.address);
    }
  }
  // The mDNS name follows the LAN addresses, for networks that renumber, and
  // goes before virtual ones so the address cap does not cut it.
  const local = hostname();
  return [...preferred, ...(local.endsWith('.local') ? [local] : []), ...others].slice(0, MAX_ADDRESSES);
}

export const MAX_HOST_NAME = 64;

export function displayHostName(): string {
  return cleanName(hostname().replace(/\.local$/, ''), MAX_HOST_NAME, 'computer');
}
