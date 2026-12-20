// Host state directory: host key, paired devices, and the control socket.
// The directory is 0700 and every file in it 0600, because the host key and
// the device list together decide who can run commands on this machine.
import { randomBytes } from 'node:crypto';
import { chmodSync, mkdirSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

export function defaultStateDir(env: NodeJS.ProcessEnv = process.env): string {
  if (env.SOTDAE_HOST_HOME) return resolve(env.SOTDAE_HOST_HOME);
  if (process.platform === 'darwin') return join(homedir(), 'Library', 'Application Support', 'sotdae-host');
  if (process.platform === 'win32') {
    return join(env.LOCALAPPDATA ?? join(homedir(), 'AppData', 'Local'), 'sotdae-host');
  }
  return join(env.XDG_STATE_HOME ?? join(homedir(), '.local', 'state'), 'sotdae-host');
}

/** Creates the state directory if needed and makes sure only this user can read it. */
export function ensureStateDir(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (process.platform === 'win32') return;
  const stat = statSync(dir);
  if (process.getuid && stat.uid !== process.getuid()) {
    throw new Error(`${dir} belongs to another user; refusing to use it.`);
  }
  if ((stat.mode & 0o077) !== 0) chmodSync(dir, 0o700);
}

/** Writes a file atomically with mode 0600. */
export function writePrivateFile(path: string, content: string): void {
  const temp = `${path}.${randomBytes(6).toString('hex')}.tmp`;
  writeFileSync(temp, content, { mode: 0o600, flag: 'wx' });
  renameSync(temp, path);
}

/** Tightens a file that was loosened by hand; returns true when it had to. */
export function ensurePrivateFile(path: string): boolean {
  if (process.platform === 'win32') return false;
  const stat = statSync(path);
  if ((stat.mode & 0o077) === 0) return false;
  chmodSync(path, 0o600);
  return true;
}

export const paths = (stateDir: string) => ({
  hostKey: join(stateDir, 'host-key.json'),
  devices: join(stateDir, 'devices.json'),
  push: join(stateDir, 'push.json'),
  controlSocket:
    process.platform === 'win32'
      ? `\\\\.\\pipe\\sotdae-host-${Buffer.from(stateDir).toString('hex').slice(-32)}`
      : join(stateDir, 'control.sock'),
});
