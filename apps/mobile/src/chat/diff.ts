// Unified diff lines for display, with old and new line numbers.

export interface DiffLine {
  kind: 'hunk' | 'add' | 'del' | 'context' | 'note';
  /** The line without its `+`, `-`, or space prefix. */
  text: string;
  oldLine: number | null;
  newLine: number | null;
}

const HUNK = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@(.*)$/;

/** Splits a unified diff (without the `---`/`+++` header) into display lines. */
export function parseUnified(unified: string): DiffLine[] {
  const lines: DiffLine[] = [];
  let oldLine = 0;
  let newLine = 0;
  const raw = unified.split('\n');
  // A diff ends with a newline; the empty piece after it is not a line.
  if (raw[raw.length - 1] === '') raw.pop();
  for (const line of raw) {
    const hunk = HUNK.exec(line);
    if (hunk) {
      oldLine = Number(hunk[1]);
      newLine = Number(hunk[2]);
      lines.push({ kind: 'hunk', text: line, oldLine: null, newLine: null });
    } else if (line.startsWith('+')) {
      lines.push({ kind: 'add', text: line.slice(1), oldLine: null, newLine: newLine++ });
    } else if (line.startsWith('-')) {
      lines.push({ kind: 'del', text: line.slice(1), oldLine: oldLine++, newLine: null });
    } else if (line.startsWith('\\')) {
      // "\ No newline at end of file"
      lines.push({ kind: 'note', text: line.slice(1).trim(), oldLine: null, newLine: null });
    } else {
      lines.push({ kind: 'context', text: line.slice(1), oldLine: oldLine++, newLine: newLine++ });
    }
  }
  return lines;
}
