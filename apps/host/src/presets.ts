// Session presets offered to the phone: the user's shell, plus agent CLIs that
// are installed. Agents run unmodified, under the user's own login.
import { execFile } from 'node:child_process';
import { accessSync, constants } from 'node:fs';
import { basename, delimiter, join } from 'node:path';
import type { Preset } from '@sotdae/protocol';
import type { AgentAdapter } from './agents/adapter.ts';

export function findExecutable(name: string, path: string | undefined): string | undefined {
  for (const dir of (path ?? '').split(delimiter)) {
    if (!dir) continue;
    const candidate = join(dir, name);
    try {
      accessSync(candidate, constants.X_OK);
      return candidate;
    } catch {
      // Not here.
    }
  }
  return undefined;
}

/**
 * The PATH a login shell sets up. A daemon started by launchd or systemd gets
 * a minimal PATH, while agent CLIs are often installed in directories that
 * only the user's shell profile adds.
 */
export function loginShellPath(shell: string, timeoutMs = 5000): Promise<string | undefined> {
  return new Promise((resolve) => {
    execFile(shell, ['-l', '-c', 'printf "%s" "$PATH"'], { timeout: timeoutMs }, (error, stdout) => {
      resolve(error || !stdout.trim() ? undefined : stdout.trim());
    });
  });
}

export function mergePaths(...paths: (string | undefined)[]): string {
  const seen = new Set<string>();
  for (const path of paths) for (const dir of (path ?? '').split(delimiter)) if (dir) seen.add(dir);
  return [...seen].join(delimiter);
}

/** The agents offered as presets: each adapter's CLI, when it is on PATH. */
export function detectPresets(shell: string, path: string | undefined, agents: readonly AgentAdapter[]): Preset[] {
  const presets: Preset[] = [{ id: 'shell', label: `Shell (${basename(shell)})`, command: [shell, '-l'] }];
  const bash = findExecutable('bash', path);
  if (bash && basename(shell) !== 'bash') presets.push({ id: 'bash', label: 'bash', command: [bash, '-l'] });
  for (const agent of agents) {
    const executable = findExecutable(agent.executable, path);
    if (executable) presets.push({ id: agent.kind, label: agent.label, command: [executable], agent: agent.kind });
  }
  return presets;
}

export function defaultShell(env: NodeJS.ProcessEnv = process.env): string {
  if (env.SHELL) return env.SHELL;
  return findExecutable('bash', env.PATH) ?? '/bin/sh';
}
