// `sotdae-host` command line.
import { parseArgs } from 'node:util';
import QRCode from 'qrcode';
import { escapeUnprintable, isPrintable } from '@sotdae/protocol';
import { DaemonNotRunningError, controlRequest, type ControlMessage, type DaemonStatus, type PairingInfo } from './control.ts';
import { DEFAULT_PORT, HOST_VERSION, startDaemon, type DaemonOptions } from './daemon.ts';
import { DeviceStore } from './devices.ts';
import { consoleLogger } from './log.ts';
import { MAX_HOST_NAME } from './network.ts';
import { defaultStateDir, ensureStateDir, paths } from './state.ts';

const USAGE = `Usage: sotdae-host <command> [options]

Commands:
  start                 Run the host daemon in the foreground.
  pair                  Show a QR code that pairs a phone (daemon must be running).
  devices list          List paired devices.
  devices revoke <id>   Remove a paired device and close its connections.
  status                Show whether the daemon is running.

Options:
  --state-dir <dir>     State directory (default: ${defaultStateDir()}).
                        Also set by SOTDAE_HOST_HOME.
  start:
    --port <port>       TCP port (default: ${DEFAULT_PORT}).
    --listen <address>  Address to listen on (default: 0.0.0.0, all IPv4 interfaces).
    --name <name>       Host name shown on the phone (default: this computer's name).
    --presets <ids>     Offer only these presets, comma-separated: shell, bash,
                        claude, codex (default: every one that is installed).
    --claude-phone-approvals
                        Let the phone answer Claude Code's permission requests.
                        A held request shows a waiting message in the terminal;
                        typing in the terminal takes it back (docs/adapters.md).
  pair:
    --ttl <seconds>     How long the code stays valid (default: 300).
    --address <addr>    Address the phone should use; repeat for several.
    --uri               Also print the pairing code as text, for pasting.
  devices list:
    --json              Machine-readable output.
  -h, --help            Show this help.
  -v, --version         Show the version.
`;

class UsageError extends Error {}

const PRESET_IDS = ['shell', 'bash', 'claude', 'codex'];

function fail(message: string): never {
  process.stderr.write(`sotdae-host: ${message}\n`);
  process.exit(1);
}

function formatTime(ms: number | null): string {
  return ms === null ? 'never' : new Date(ms).toLocaleString();
}

async function start(options: Omit<DaemonOptions, 'log'>): Promise<void> {
  const log = consoleLogger();
  const daemon = await startDaemon({ ...options, log });
  let stopping = false;
  const stop = async (signal: string) => {
    if (stopping) return;
    stopping = true;
    log.info(`${signal}: stopping sessions and shutting down`);
    await daemon.close();
    process.exit(0);
  };
  process.on('SIGINT', () => void stop('SIGINT'));
  process.on('SIGTERM', () => void stop('SIGTERM'));
  process.on('SIGHUP', () => void stop('SIGHUP'));
}

async function pair(stateDir: string, ttlSeconds: number, addresses: string[], showUri: boolean): Promise<void> {
  let pairing: PairingInfo | null = null;
  let outcome: ControlMessage | null = null;
  const request = controlRequest(
    paths(stateDir).controlSocket,
    { op: 'pair', ttlMs: ttlSeconds * 1000, ...(addresses.length ? { addresses } : {}) },
    (message) => {
      if ('ok' in message) {
        if (!message.ok) fail(message.error);
        if ('pairing' in message) {
          pairing = message.pairing;
          void show(message.pairing);
        }
        return false;
      }
      outcome = message;
      return true;
    },
  );
  const show = async (info: PairingInfo) => {
    const qr = await QRCode.toString(info.uri, { type: 'terminal', small: true, errorCorrectionLevel: 'M' });
    const expires = new Date(info.expiresAt).toLocaleTimeString();
    process.stdout.write(
      `\nScan with the Sotdae app to pair with ${escapeUnprintable(info.hostName)} (${info.hostId}).\n\n${qr}\n` +
        `Addresses: ${info.addresses.join(', ')}  port ${info.port}\n` +
        `The code works once and expires at ${expires}. Anyone who sees it can pair; do not share it.\n`,
    );
    if (showUri) process.stdout.write(`\nPairing code:\n${info.uri}\n`);
    process.stdout.write('\nWaiting for a phone... (Ctrl-C to cancel)\n');
  };
  process.on('SIGINT', () => {
    request.cancel();
    process.stdout.write('\nCancelled; the code is no longer valid.\n');
    process.exit(130);
  });
  try {
    await request.done;
  } catch (error) {
    fail((error as Error).message);
  }
  const result = outcome as ControlMessage | null;
  if (result && 'event' in result && result.event === 'paired') {
    // The name is the phone's choice; the id is the fingerprint of its key, which the app shows too.
    process.stdout.write(`\nPaired "${escapeUnprintable(result.device.name)}" (device ${result.device.id}).\n`);
  } else if (result && 'event' in result && result.event === 'expired') {
    fail('The pairing code expired. Run `sotdae-host pair` again.');
  } else if (!pairing) {
    fail('The daemon closed the connection.');
  } else {
    fail('The daemon stopped before a phone paired.');
  }
}

function listDevices(stateDir: string, json: boolean): void {
  const devices = new DeviceStore(paths(stateDir).devices).list();
  if (json) {
    process.stdout.write(`${JSON.stringify(devices.map(({ publicKey: _key, ...rest }) => rest), null, 2)}\n`);
    return;
  }
  if (devices.length === 0) {
    process.stdout.write('No paired devices. Run `sotdae-host pair` to add one.\n');
    return;
  }
  for (const device of devices) {
    process.stdout.write(
      `${device.id}  ${escapeUnprintable(device.name)}\n    paired ${formatTime(device.pairedAt)}, last seen ${formatTime(device.lastSeenAt)}\n`,
    );
  }
}

async function revokeDevice(stateDir: string, id: string): Promise<void> {
  // A running daemon is the only writer of the devices file; see devices.ts.
  let answer: ControlMessage | null = null;
  try {
    await controlRequest(paths(stateDir).controlSocket, { op: 'revoke', device: id }, (message) => {
      answer = message;
      return true;
    }).done;
  } catch (error) {
    if (!(error instanceof DaemonNotRunningError)) throw error;
    const removed = new DeviceStore(paths(stateDir).devices).revoke(id);
    if (!removed) fail(`No paired device matches "${id}".`);
    process.stdout.write(`Revoked "${escapeUnprintable(removed.name)}" (${removed.id}).\n`);
    return;
  }
  const result = answer as ControlMessage | null;
  if (!result || !('ok' in result)) fail('No answer from the daemon.');
  if (!result.ok) fail(result.error);
  if (!('revoked' in result)) fail('Unexpected answer from the daemon.');
  process.stdout.write(`Revoked "${escapeUnprintable(result.revoked.name)}" (${result.revoked.id}).\n`);
  if (result.disconnected > 0) process.stdout.write(`Closed ${result.disconnected} live connection(s).\n`);
}

async function status(stateDir: string): Promise<void> {
  let result: DaemonStatus | null = null;
  try {
    await controlRequest(paths(stateDir).controlSocket, { op: 'status' }, (message) => {
      if ('status' in message) result = message.status;
      return true;
    }).done;
  } catch (error) {
    if (error instanceof DaemonNotRunningError) {
      process.stdout.write('sotdae-host is not running.\n');
      process.exit(3);
    }
    throw error;
  }
  const s = result as DaemonStatus | null;
  if (!s) fail('No answer from the daemon.');
  process.stdout.write(
    `sotdae-host ${s.version} running (pid ${s.pid})\n` +
      `host ${s.hostName} (${s.hostId}), port ${s.port}\n` +
      `addresses: ${s.addresses.join(', ') || 'none'}\n` +
      `${s.sessions} session(s), ${s.connections} connected device(s)\n`,
  );
}

async function main(argv: string[]): Promise<void> {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      'state-dir': { type: 'string' },
      port: { type: 'string' },
      listen: { type: 'string' },
      name: { type: 'string' },
      presets: { type: 'string' },
      'claude-phone-approvals': { type: 'boolean' },
      ttl: { type: 'string' },
      address: { type: 'string', multiple: true },
      uri: { type: 'boolean' },
      json: { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
      version: { type: 'boolean', short: 'v' },
    },
  });
  if (values.version) {
    process.stdout.write(`${HOST_VERSION}\n`);
    return;
  }
  const [command, sub, arg] = positionals;
  if (values.help || !command) {
    process.stdout.write(USAGE);
    return;
  }
  const stateDir = values['state-dir'] ?? defaultStateDir();
  ensureStateDir(stateDir);

  switch (command) {
    case 'start': {
      const port = Number(values.port ?? DEFAULT_PORT);
      if (!Number.isInteger(port) || port < 0 || port > 65535) throw new UsageError('--port must be 0-65535');
      const name = values.name;
      if (name !== undefined && (name.trim().length === 0 || name.length > MAX_HOST_NAME || !isPrintable(name))) {
        throw new UsageError(`--name must be 1-${MAX_HOST_NAME} printable characters`);
      }
      const presetIds = values.presets?.split(',').map((id) => id.trim());
      if (presetIds && (presetIds.length === 0 || presetIds.some((id) => !PRESET_IDS.includes(id)))) {
        throw new UsageError(`--presets takes a comma-separated list of ${PRESET_IDS.join(', ')}`);
      }
      return start({
        stateDir,
        port,
        listen: values.listen ?? '0.0.0.0',
        ...(name === undefined ? {} : { hostName: name.trim() }),
        ...(presetIds === undefined ? {} : { presetIds }),
        claudePhoneApprovals: values['claude-phone-approvals'] ?? false,
      });
    }
    case 'pair': {
      const ttl = Number(values.ttl ?? 300);
      if (!Number.isFinite(ttl) || ttl < 10 || ttl > 3600) throw new UsageError('--ttl must be 10-3600 seconds');
      return pair(stateDir, ttl, values.address ?? [], values.uri ?? false);
    }
    case 'devices':
      if (sub === 'list' || sub === undefined) return listDevices(stateDir, values.json ?? false);
      if (sub === 'revoke') {
        if (!arg) throw new UsageError('devices revoke needs a device id (see `sotdae-host devices list`)');
        return revokeDevice(stateDir, arg);
      }
      throw new UsageError(`unknown devices command "${sub}"`);
    case 'status':
      return status(stateDir);
    default:
      throw new UsageError(`unknown command "${command}"`);
  }
}

main(process.argv.slice(2)).catch((error: unknown) => {
  if (error instanceof UsageError || (error instanceof Error && 'code' in error && String(error.code).startsWith('ERR_PARSE_ARGS'))) {
    process.stderr.write(`sotdae-host: ${error.message}\n\n${USAGE}`);
    process.exit(2);
  }
  fail(error instanceof Error ? error.message : String(error));
});
