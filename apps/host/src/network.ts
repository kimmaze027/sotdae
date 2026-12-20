// LAN addresses to put in the pairing code, most useful first.
import { hostname, networkInterfaces } from 'node:os';

// Virtual interfaces a phone on the LAN cannot reach.
const VIRTUAL = /^(lo|docker|br-|veth|virbr|vmnet|vboxnet|utun|awdl|llw|bridge|tun|tap|zt|tailscale|ham)/i;

export function lanAddresses(): string[] {
  const preferred: string[] = [];
  const others: string[] = [];
  for (const [name, entries] of Object.entries(networkInterfaces())) {
    for (const entry of entries ?? []) {
      if (entry.internal || entry.family !== 'IPv4' || entry.address.startsWith('169.254.')) continue;
      (VIRTUAL.test(name) ? others : preferred).push(entry.address);
    }
  }
  const addresses = [...preferred, ...others];
  // mDNS name as a last resort, for networks that renumber.
  const local = hostname();
  if (local.endsWith('.local')) addresses.push(local);
  return addresses.slice(0, 8);
}

export function displayHostName(): string {
  return hostname().replace(/\.local$/, '');
}
