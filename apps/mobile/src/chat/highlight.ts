// A small syntax highlighter for diffs: comments, strings, numbers, and
// keywords of common languages, one line at a time. It only colors text, so a
// language construct it does not know shows as plain text, never wrongly.

export type TokenKind = 'plain' | 'keyword' | 'string' | 'comment' | 'number';

export interface Token {
  kind: TokenKind;
  text: string;
}

export interface Language {
  /** Line comment starts, such as `//` or `#`. */
  line: readonly string[];
  /** Block comment delimiters, such as `/*` and `*\/`. */
  block: readonly [string, string] | null;
  /** Characters that open and close a string. */
  quotes: string;
  keywords: ReadonlySet<string>;
}

const words = (text: string): ReadonlySet<string> => new Set(text.split(/\s+/).filter(Boolean));

const C_LIKE_KEYWORDS =
  'abstract as async await bool boolean break case catch char class const continue default defer delete do double ' +
  'else enum export extends float int long short signed sizeof string unsigned ' +
  'false final finally fn for func function go if impl implements import in instanceof interface let match mod mut ' +
  'namespace new nil null override package private protected pub public readonly return self static struct super ' +
  'switch this throw throws true try type typeof undefined use val var void when where while with yield';
const PYTHON_KEYWORDS =
  'and as assert async await break class continue def del elif else except False finally for from global if import ' +
  'in is lambda None nonlocal not or pass raise return self True try while with yield match case';
const RUBY_KEYWORDS =
  'begin break case class def do else elsif end ensure false for if in module next nil not or redo rescue retry ' +
  'return self super then true undef unless until when while yield require';
const SHELL_KEYWORDS =
  'case do done elif else esac exit export fi for function if in local readonly return set shift then unset until while';
const SQL_KEYWORDS =
  'select from where insert into values update set delete create table drop alter add index primary key foreign ' +
  'references join left right inner outer on group by order having limit offset and or not null as distinct union';
const DATA_KEYWORDS = 'true false null';

const cLike: Language = { line: ['//'], block: ['/*', '*/'], quotes: '"\'`', keywords: words(C_LIKE_KEYWORDS) };
const hash = (keywords: string): Language => ({ line: ['#'], block: null, quotes: '"\'', keywords: words(keywords) });

const BY_EXTENSION: Record<string, Language> = {};
for (const ext of 'js jsx mjs cjs ts tsx mts cts java kt kts swift go rs c h cc cpp cxx hpp cs dart scala php'.split(' ')) {
  BY_EXTENSION[ext] = cLike;
}
BY_EXTENSION.py = hash(PYTHON_KEYWORDS);
BY_EXTENSION.rb = hash(RUBY_KEYWORDS);
for (const ext of ['sh', 'bash', 'zsh']) BY_EXTENSION[ext] = hash(SHELL_KEYWORDS);
for (const ext of ['yml', 'yaml', 'toml']) BY_EXTENSION[ext] = hash(DATA_KEYWORDS);
BY_EXTENSION.json = { line: [], block: null, quotes: '"', keywords: words(DATA_KEYWORDS) };
BY_EXTENSION.css = { line: [], block: ['/*', '*/'], quotes: '"\'', keywords: words('') };
BY_EXTENSION.scss = { line: ['//'], block: ['/*', '*/'], quotes: '"\'', keywords: words('') };
BY_EXTENSION.sql = { line: ['--'], block: ['/*', '*/'], quotes: '\'"', keywords: words(SQL_KEYWORDS) };
BY_EXTENSION.lua = { line: ['--'], block: null, quotes: '"\'', keywords: words('and break do else elseif end false for function if in local nil not or repeat return then true until while') };

const BY_NAME: Record<string, Language> = {
  Makefile: hash(''),
  Dockerfile: hash('FROM RUN CMD COPY ADD ENV ARG WORKDIR EXPOSE ENTRYPOINT USER VOLUME LABEL'),
};

/** The language of a file, from its name, or null for plain text. */
export function languageFor(path: string): Language | null {
  const name = path.slice(path.lastIndexOf('/') + 1);
  const byName = BY_NAME[name];
  if (byName) return byName;
  const dot = name.lastIndexOf('.');
  if (dot <= 0) return null;
  return BY_EXTENSION[name.slice(dot + 1).toLowerCase()] ?? null;
}

const WORD = /[A-Za-z_$][\w$]*/y;
const NUMBER = /\d[\w.]*/y;

/**
 * Splits one line into tokens. `inBlock` says whether the line starts inside
 * a block comment; the result says whether the next one does.
 */
export function highlightLine(text: string, language: Language | null, inBlock = false): { tokens: Token[]; inBlock: boolean } {
  if (!language) return { tokens: text ? [{ kind: 'plain', text }] : [], inBlock: false };
  const tokens: Token[] = [];
  const push = (kind: TokenKind, piece: string) => {
    if (!piece) return;
    const last = tokens[tokens.length - 1];
    if (last && last.kind === kind) last.text += piece;
    else tokens.push({ kind, text: piece });
  };
  let i = 0;
  if (inBlock && language.block) {
    const end = text.indexOf(language.block[1]);
    if (end < 0) return { tokens: text ? [{ kind: 'comment', text }] : [], inBlock: true };
    i = end + language.block[1].length;
    push('comment', text.slice(0, i));
  }
  while (i < text.length) {
    if (language.line.some((start) => text.startsWith(start, i))) {
      push('comment', text.slice(i));
      break;
    }
    if (language.block && text.startsWith(language.block[0], i)) {
      const end = text.indexOf(language.block[1], i + language.block[0].length);
      if (end < 0) {
        push('comment', text.slice(i));
        return { tokens, inBlock: true };
      }
      push('comment', text.slice(i, end + language.block[1].length));
      i = end + language.block[1].length;
      continue;
    }
    const char = text[i]!;
    if (language.quotes.includes(char)) {
      let j = i + 1;
      while (j < text.length && text[j] !== char) j += text[j] === '\\' ? 2 : 1;
      push('string', text.slice(i, j + 1));
      i = j + 1;
      continue;
    }
    WORD.lastIndex = i;
    const word = WORD.exec(text);
    if (word) {
      push(language.keywords.has(word[0]) ? 'keyword' : 'plain', word[0]);
      i += word[0].length;
      continue;
    }
    NUMBER.lastIndex = i;
    const number = NUMBER.exec(text);
    if (number) {
      push('number', number[0]);
      i += number[0].length;
      continue;
    }
    push('plain', char);
    i += 1;
  }
  return { tokens, inBlock: false };
}
