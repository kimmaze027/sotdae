// Reading an agent CLI's version and help text, to check for the interfaces
// an adapter needs before relying on them.
import { execFile } from 'node:child_process';

/** Runs `executable args` and returns its standard output, or null when it fails. */
export function capture(
  executable: string,
  args: readonly string[],
  env: Record<string, string>,
  timeoutMs = 15_000,
): Promise<string | null> {
  return new Promise((resolve) => {
    execFile(executable, args, { env, timeout: timeoutMs, maxBuffer: 1024 * 1024 }, (error, stdout) => {
      resolve(error ? null : String(stdout));
    });
  });
}

/** The first `major.minor.patch` in `text`. */
export function parseVersion(text: string): string | null {
  return /\b(\d+\.\d+\.\d+)\b/.exec(text)?.[1] ?? null;
}

/** Negative, zero, or positive as `a` is older than, equal to, or newer than `b`. */
export function compareVersions(a: string, b: string): number {
  const pa = a.split('.').map(Number);
  const pb = b.split('.').map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const diff = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}
