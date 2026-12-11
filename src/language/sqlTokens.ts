/**
 * Splits the first SQL statement into tokens and reads names from them.
 *
 * @remarks Lexical rules differ per dialect: comments, strings, quoted identifiers, whitespace and name folding.
 * Whitespace and comments are dropped; reading stops at the first top-level `;`.
 */

export type Dialect = 'postgres' | 'mysql' | 'sqlite';

type Token =
  | { readonly type: 'word'; readonly text: string }
  /** A quoted identifier; `value` is `null` when the written text is not the real name. */
  | { readonly type: 'ident'; readonly value: string | null }
  | { readonly type: 'string' }
  | { readonly type: 'punct'; readonly text: string };

const WHITESPACE: Record<Dialect, string> = {
  postgres: ' \t\n\r\f\v',
  mysql: ' \t\n\v\f\r',
  sqlite: ' \t\n\f\r',
};

const LINE_END: Record<Dialect, string> = {
  postgres: '\n\r',
  mysql: '\n',
  sqlite: '\n',
};

const isWordChar = (c: number): boolean =>
  (c >= 0x30 && c <= 0x39) || (c >= 0x41 && c <= 0x5a) || (c >= 0x61 && c <= 0x7a) || c === 0x5f || c === 0x24 || c >= 0x80;

const DOLLAR_TAG = /\$(?:[A-Za-z_\u0080-\uffff][A-Za-z0-9_\u0080-\uffff]*)?\$/y;

/** The `$tag$` starting at `at`, if one does. */
function dollarTag(sql: string, at: number): string | undefined {
  DOLLAR_TAG.lastIndex = at;
  return DOLLAR_TAG.exec(sql)?.[0];
}

/** Reads a quoted run starting at the opening quote; an unterminated run ends at the end of input. */
function readQuoted(
  sql: string,
  open: number,
  close: string,
  doubled: boolean,
  backslash: boolean,
): { readonly value: string; readonly end: number } {
  let value = '';
  let i = open + 1;
  while (i < sql.length) {
    const ch = sql[i];
    if (backslash && ch === '\\') {
      value += sql[i + 1] ?? '';
      i += 2;
      continue;
    }
    if (ch === close) {
      if (doubled && sql[i + 1] === close) {
        value += close;
        i += 2;
        continue;
      }
      return { value, end: i + 1 };
    }
    value += ch;
    i++;
  }
  return { value, end: sql.length };
}

function skipBlockComment(sql: string, start: number, nested: boolean): number {
  let depth = 1;
  let i = start + 2;
  while (i < sql.length) {
    if (nested && sql[i] === '/' && sql[i + 1] === '*') {
      depth++;
      i += 2;
      continue;
    }
    if (sql[i] === '*' && sql[i + 1] === '/') {
      depth--;
      i += 2;
      if (depth === 0) return i;
      continue;
    }
    i++;
  }
  return sql.length;
}

function skipLine(sql: string, start: number, dialect: Dialect): number {
  let i = start;
  while (i < sql.length && !LINE_END[dialect].includes(sql[i])) i++;
  return i;
}

function tokenize(sql: string, dialect: Dialect): Token[] {
  const tokens: Token[] = [];
  const unicodeIdents: number[] = [];
  let inExecComment = false;
  let i = 0;
  const quoted = (open: number, close: string, doubled: boolean, backslash: boolean): string => {
    const q = readQuoted(sql, open, close, doubled, backslash);
    i = q.end;
    return q.value;
  };
  while (i < sql.length) {
    const ch = sql[i];
    const next = sql[i + 1];
    const tag = dialect === 'postgres' && ch === '$' ? dollarTag(sql, i) : undefined;
    if (WHITESPACE[dialect].includes(ch)) {
      i++;
    } else if (ch === '-' && next === '-' && (dialect !== 'mysql' || sql.charCodeAt(i + 2) <= 0x20)) {
      i = skipLine(sql, i + 2, dialect);
    } else if (dialect === 'mysql' && ch === '#') {
      i = skipLine(sql, i + 1, dialect);
    } else if (dialect === 'mysql' && inExecComment && ch === '*' && next === '/') {
      inExecComment = false;
      i += 2;
    } else if (dialect === 'mysql' && ch === '/' && next === '*' && sql[i + 2] === '!') {
      i += 3;
      while (i < sql.length && sql.charCodeAt(i) >= 0x30 && sql.charCodeAt(i) <= 0x39) i++;
      inExecComment = true;
    } else if (ch === '/' && next === '*') {
      i = skipBlockComment(sql, i, dialect === 'postgres');
    } else if (ch === ';') {
      break;
    } else if (dialect === 'postgres' && (ch === 'E' || ch === 'e') && next === "'") {
      quoted(i + 1, "'", true, true);
      tokens.push({ type: 'string' });
    } else if (dialect === 'postgres' && (ch === 'U' || ch === 'u') && next === '&' && sql[i + 2] === '"') {
      const value = quoted(i + 2, '"', true, false);
      unicodeIdents.push(tokens.length);
      tokens.push({ type: 'ident', value: value.includes('\\') ? null : value });
    } else if (ch === "'") {
      quoted(i, "'", true, dialect === 'mysql');
      tokens.push({ type: 'string' });
    } else if (ch === '"') {
      // A MySQL "..." is a string, but it only matters where a name goes, and there it is read as a name.
      tokens.push({ type: 'ident', value: quoted(i, '"', true, dialect === 'mysql') });
    } else if (ch === '`' && dialect !== 'postgres') {
      tokens.push({ type: 'ident', value: quoted(i, '`', true, false) });
    } else if (ch === '[' && dialect === 'sqlite') {
      tokens.push({ type: 'ident', value: quoted(i, ']', false, false) });
    } else if (tag !== undefined) {
      const close = sql.indexOf(tag, i + tag.length);
      i = close === -1 ? sql.length : close + tag.length;
      tokens.push({ type: 'string' });
    } else if (isWordChar(sql.charCodeAt(i))) {
      const start = i;
      while (i < sql.length && isWordChar(sql.charCodeAt(i))) i++;
      tokens.push({ type: 'word', text: sql.slice(start, i) });
    } else {
      tokens.push({ type: 'punct', text: ch });
      i++;
    }
  }
  for (const at of unicodeIdents) {
    const after = tokens[at + 1];
    if (after?.type === 'word' && asciiUpper(after.text) === 'UESCAPE') tokens[at] = { type: 'ident', value: null };
  }
  return tokens;
}

const asciiUpper = (s: string): string => s.replace(/[a-z]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0x20));

const asciiLower = (s: string): string => s.replace(/[A-Z]/g, (c) => String.fromCharCode(c.charCodeAt(0) + 0x20));

/** Reads tokens front to back. */
export class Cursor {
  pos = 0;
  readonly tokens: readonly Token[];

  constructor(
    sql: string,
    readonly dialect: Dialect,
  ) {
    this.tokens = tokenize(sql, dialect);
  }

  get done(): boolean {
    return this.pos >= this.tokens.length;
  }

  peek(offset = 0): Token | undefined {
    return this.tokens[this.pos + offset];
  }

  /** Upper-cased text of the word at `offset`, or `undefined` when that token is not a word. */
  word(offset = 0): string | undefined {
    const t = this.peek(offset);
    return t?.type === 'word' ? asciiUpper(t.text) : undefined;
  }

  isPunct(text: string, offset = 0): boolean {
    const t = this.peek(offset);
    return t?.type === 'punct' && t.text === text;
  }

  /** Consumes the words of `phrase` (space separated) when they all come next. */
  accept(phrase: string): boolean {
    const words = phrase.split(' ');
    if (!words.every((w, k) => this.word(k) === w)) return false;
    this.pos += words.length;
    return true;
  }

  /** Consumes the first of `phrases` that comes next and returns it. */
  acceptAny(phrases: readonly string[]): string | undefined {
    return phrases.find((p) => this.accept(p));
  }

  /** Moves past the next `word`; returns false when there is none. */
  skipPast(word: string): boolean {
    while (!this.done) {
      const found = this.word() === word;
      this.pos++;
      if (found) return true;
    }
    return false;
  }

  /** Moves past a `( ... )` group, nested groups included. */
  skipParens(): void {
    let depth = 0;
    do {
      if (this.isPunct('(')) depth++;
      else if (this.isPunct(')')) depth--;
      this.pos++;
    } while (depth > 0 && !this.done);
  }

  /** One name part without moving: `undefined` when the token is not a name, `null` when its real text is unknown. */
  namePart(): string | null | undefined {
    const t = this.peek();
    if (t?.type === 'word') return this.dialect === 'postgres' ? asciiLower(t.text) : t.text;
    if (t?.type === 'ident') return t.value;
    return undefined;
  }

  /** Reads `part(.part)*`; `null` when any part is missing or unknown. */
  name(): string[] | null {
    const parts: string[] = [];
    for (;;) {
      const part = this.namePart();
      if (part === undefined || part === null) return null;
      parts.push(part);
      this.pos++;
      if (!this.isPunct('.')) return parts;
      this.pos++;
    }
  }
}
