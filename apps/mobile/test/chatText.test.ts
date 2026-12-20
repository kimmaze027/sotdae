/// <reference types="node" />
// Diff parsing, syntax highlighting, and message segments for the chat view.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseUnified } from '../src/chat/diff.ts';
import { highlightLine, languageFor } from '../src/chat/highlight.ts';
import { inlineCode, segments } from '../src/chat/markdown.ts';

test('a unified diff gets old and new line numbers per hunk', () => {
  const lines = parseUnified('@@ -3,3 +3,4 @@ def f():\n a = 1\n-b = 2\n+b = 3\n+c = 4\n d\n@@ -20 +21 @@\n-x\n+y\n\\ No newline at end of file\n');
  assert.deepEqual(
    lines.map((l) => [l.kind, l.oldLine, l.newLine, l.text]),
    [
      ['hunk', null, null, '@@ -3,3 +3,4 @@ def f():'],
      ['context', 3, 3, 'a = 1'],
      ['del', 4, null, 'b = 2'],
      ['add', null, 4, 'b = 3'],
      ['add', null, 5, 'c = 4'],
      ['context', 5, 6, 'd'],
      ['hunk', null, null, '@@ -20 +21 @@'],
      ['del', 20, null, 'x'],
      ['add', null, 21, 'y'],
      ['note', null, null, 'No newline at end of file'],
    ],
  );
  // A blank context line keeps its place; only the final newline is dropped.
  assert.deepEqual(parseUnified('@@ -1,2 +1,2 @@\n \n-a\n+b').map((l) => l.kind), ['hunk', 'context', 'del', 'add']);
});

test('the language comes from the file name', () => {
  assert.equal(languageFor('src/app.tsx'), languageFor('main.go'));
  assert.ok(languageFor('a/b/script.py'));
  assert.ok(languageFor('Dockerfile'));
  assert.equal(languageFor('README'), null);
  assert.equal(languageFor('.gitignore'), null);
});

const kinds = (line: string, path: string, inBlock = false) =>
  highlightLine(line, languageFor(path), inBlock).tokens.map((t) => `${t.kind}:${t.text}`);

test('keywords, strings, numbers, and comments are told apart', () => {
  assert.deepEqual(kinds('const x = "a // b"; // note', 'a.ts'), [
    'keyword:const',
    'plain: x = ',
    'string:"a // b"',
    'plain:; ',
    'comment:// note',
  ]);
  assert.deepEqual(kinds("return 'hi' if n > 10 else None  # done", 'a.py'), [
    'keyword:return',
    'plain: ',
    "string:'hi'",
    'plain: ',
    'keyword:if',
    'plain: n > ',
    'number:10',
    'plain: ',
    'keyword:else',
    'plain: ',
    'keyword:None',
    'plain:  ',
    'comment:# done',
  ]);
  // An escaped quote does not end the string.
  assert.deepEqual(kinds('s = "a\\"b" + c', 'x.js'), ['plain:s = ', 'string:"a\\"b"', 'plain: + c']);
  // Identifiers that contain digits are not numbers.
  assert.deepEqual(kinds('v2 = 2', 'x.rs'), ['plain:v2 = ', 'number:2']);
});

test('a block comment carries over to the next line', () => {
  const language = languageFor('a.c');
  const first = highlightLine('int a; /* starts', language);
  assert.equal(first.inBlock, true);
  const second = highlightLine('still */ int b;', language, first.inBlock);
  assert.equal(second.inBlock, false);
  assert.deepEqual(second.tokens, [
    { kind: 'comment', text: 'still */' },
    { kind: 'plain', text: ' ' },
    { kind: 'keyword', text: 'int' },
    { kind: 'plain', text: ' b;' },
  ]);
  // A line inside the comment is all comment.
  assert.deepEqual(highlightLine('const x = 1', language, true), { tokens: [{ kind: 'comment', text: 'const x = 1' }], inBlock: true });
  // Plain text files are not tokenized.
  assert.deepEqual(highlightLine('just "text" // here', null).tokens, [{ kind: 'plain', text: 'just "text" // here' }]);
});

test('messages split into prose and fenced code, also while a fence is still open', () => {
  assert.deepEqual(segments('Here is the fix:\n\n```ts\nconst a = 1;\n\nconst b = 2;\n```\nDone.'), [
    { kind: 'text', text: 'Here is the fix:' },
    { kind: 'code', text: 'const a = 1;\n\nconst b = 2;', lang: 'ts' },
    { kind: 'text', text: 'Done.' },
  ]);
  assert.deepEqual(segments('Streaming:\n~~~\nline 1\n```\nline 2'), [
    { kind: 'text', text: 'Streaming:' },
    { kind: 'code', text: 'line 1\n```\nline 2' },
  ]);
  assert.deepEqual(segments('No code here.'), [{ kind: 'text', text: 'No code here.' }]);
});

test('inline code spans lose their backticks; unmatched backticks stay text', () => {
  assert.deepEqual(inlineCode('I created `NOTES.md` and ``a`b``.'), [
    { text: 'I created ', code: false },
    { text: 'NOTES.md', code: true },
    { text: ' and ', code: false },
    { text: 'a`b', code: true },
    { text: '.', code: false },
  ]);
  assert.deepEqual(inlineCode('a ` b'), [{ text: 'a ` b', code: false }]);
  assert.deepEqual(inlineCode('``x`'), [{ text: '``x`', code: false }]);
});
