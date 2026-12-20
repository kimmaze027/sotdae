// Agent messages are Markdown. The chat renders prose as text and fenced code
// blocks in a monospace box; everything else stays as written, which reads
// fine for the lists, emphasis, and headings agents use.

export interface Segment {
  kind: 'text' | 'code';
  text: string;
  /** The fence's info string, for example `ts`. */
  lang?: string;
}

const FENCE = /^ {0,3}(`{3,}|~{3,})\s*([^`\s]*)[^`]*$/;

/**
 * Splits a message into prose and fenced code blocks. A fence that is not
 * closed yet (text still streaming) runs to the end of the message.
 */
export function segments(text: string): Segment[] {
  const out: Segment[] = [];
  let prose: string[] = [];
  let code: string[] | null = null;
  let fence = '';
  let lang = '';
  const flushProse = () => {
    const joined = prose.join('\n').replace(/^\n+|\n+$/g, '');
    if (joined) out.push({ kind: 'text', text: joined });
    prose = [];
  };
  for (const line of text.split('\n')) {
    if (code === null) {
      const open = FENCE.exec(line);
      if (open) {
        flushProse();
        code = [];
        fence = open[1]!;
        lang = open[2] ?? '';
      } else {
        prose.push(line);
      }
    } else if (closes(line.trim(), fence)) {
      out.push({ kind: 'code', text: code.join('\n'), ...(lang ? { lang } : {}) });
      code = null;
    } else {
      code.push(line);
    }
  }
  if (code !== null) out.push({ kind: 'code', text: code.join('\n'), ...(lang ? { lang } : {}) });
  else flushProse();
  return out;
}

/**
 * Splits prose into plain text and inline code spans (text between matching
 * runs of backticks on one line), without the backticks.
 */
export function inlineCode(text: string): { text: string; code: boolean }[] {
  const out: { text: string; code: boolean }[] = [];
  let last = 0;
  for (const match of text.matchAll(/(?<!`)(`+)([^`\n]|[^`\n][^\n]*?[^`\n])\1(?!`)/g)) {
    if (match.index > last) out.push({ text: text.slice(last, match.index), code: false });
    out.push({ text: match[2]!, code: true });
    last = match.index + match[0].length;
  }
  if (last < text.length || out.length === 0) out.push({ text: text.slice(last), code: false });
  return out;
}

/** A closing fence: the opening fence's character, at least as many times, alone. */
function closes(line: string, fence: string): boolean {
  return line.length >= fence.length && [...line].every((c) => c === fence[0]);
}
