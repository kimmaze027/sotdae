// Names a peer chooses (device, host, and client names) end up in front of a
// person: the host operator's terminal and logs, and the phone's screen. The
// host operator relies on the printed device name to spot a stranger who
// paired, so names must not carry characters that can rewrite or hide what is
// printed: control characters (C0, DEL, C1, including ESC), format characters
// (bidi overrides, zero-width characters), and line or paragraph separators.
import { z } from 'zod';

const UNPRINTABLE = /[\p{Cc}\p{Cf}\u2028\u2029]/u;
const UNPRINTABLE_ALL = /[\p{Cc}\p{Cf}\u2028\u2029]/gu;
const PRINTABLE = /^[^\p{Cc}\p{Cf}\u2028\u2029]*$/u;

/** True when `text` has no control, format, or separator characters. */
export function isPrintable(text: string): boolean {
  return !UNPRINTABLE.test(text);
}

/** Zod schema for a printable name of `min` to `max` UTF-16 code units. */
export function printableText(min: number, max: number) {
  return z.string().min(min).max(max).regex(PRINTABLE, 'contains control or format characters');
}

/**
 * Turns any string into a valid name: drops unprintable characters, folds
 * whitespace runs into one space, trims, and cuts to `max` code units without
 * splitting a surrogate pair. Returns `fallback` when nothing is left.
 */
export function cleanName(text: string, max: number, fallback: string): string {
  let out = '';
  for (const char of text.replace(UNPRINTABLE_ALL, ' ').replace(/\s+/g, ' ').trim()) {
    if (out.length + char.length > max) break;
    out += char;
  }
  out = out.trimEnd();
  return out.length > 0 ? out : fallback;
}

/** One piece of text for display: shown as is, or one unprintable character to show as a code. */
export interface DisplayPiece {
  text: string;
  /** Set for an unprintable character: its code point as `U+XXXX`. */
  code?: string;
}

/**
 * Splits text that a person must read exactly, such as a command to approve,
 * into printable runs and single unprintable characters (control, format, and
 * separator characters), so a client can show each of those as a visible code
 * instead of letting it reorder, hide, or rewrite the text around it. Line
 * feeds and tabs stay as text.
 */
export function revealUnprintable(text: string): DisplayPiece[] {
  const pieces: DisplayPiece[] = [];
  let start = 0;
  for (const match of text.matchAll(UNPRINTABLE_ALL)) {
    const char = match[0];
    if (char === '\n' || char === '\t') continue;
    if (match.index > start) pieces.push({ text: text.slice(start, match.index) });
    pieces.push({ text: char, code: `U+${char.codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0')}` });
    start = match.index + char.length;
  }
  if (start < text.length || pieces.length === 0) pieces.push({ text: text.slice(start) });
  return pieces;
}

/**
 * Escapes unprintable characters as `\u{…}` for output to a terminal or log,
 * so a name that predates validation, or comes from elsewhere, is shown
 * literally instead of being interpreted.
 */
export function escapeUnprintable(text: string): string {
  return text.replace(UNPRINTABLE_ALL, (char) => `\\u{${char.codePointAt(0)!.toString(16)}}`);
}
