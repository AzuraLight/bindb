/**
 * Classifies one SQL statement for metadata refresh: which schemas a structure change touches, or whether the
 * statement ends the transaction.
 *
 * @remarks Only the first statement is read. A structure change maps to what must be read again: the named
 * schemas, the current schema for unqualified names, the schema list for schema-level statements, or everything
 * loaded when the names cannot be read.
 */
import { Cursor } from './sqlTokens';
import type { Dialect } from './sqlTokens';

export type { Dialect } from './sqlTokens';

export type DdlScope =
  | { readonly kind: 'unknown' }
  | { readonly kind: 'schemaList' }
  | { readonly kind: 'schemas'; readonly names: readonly string[]; readonly current: boolean };

export type StatementClass =
  | { readonly kind: 'ddl'; readonly scope: DdlScope }
  | { readonly kind: 'commit' }
  | { readonly kind: 'rollback' }
  | { readonly kind: 'other' };

const SCHEMA_LIST = 'schemaList';

/** Names a structure change touches; `SCHEMA_LIST` for a schema-level statement; `null` when unreadable. */
type Touched = readonly string[][] | typeof SCHEMA_LIST | null;

const one = (name: string[] | null): Touched => (name === null ? null : [name]);

/** Reads `item [, item]...`; `null` when any item is unreadable. */
function commaList(c: Cursor, item: () => string[][] | null): Touched {
  const out: string[][] = [];
  for (;;) {
    const names = item();
    if (names === null) return null;
    out.push(...names);
    if (!c.isPunct(',')) return out;
    c.pos++;
  }
}

/** Reads `name [, name]...`, skipping `( ... )` after each name when `skipArgs`. */
function nameList(c: Cursor, skipArgs: boolean): Touched {
  return commaList(c, () => {
    const name = c.name();
    if (name === null) return null;
    if (skipArgs && c.isPunct('(')) c.skipParens();
    return [name];
  });
}

/** The table after the next `ON`, for index and trigger statements. */
function tableAfterOn(c: Cursor): Touched {
  if (!c.skipPast('ON')) return null;
  if (c.dialect === 'postgres') c.accept('ONLY');
  return one(c.name());
}

/** `first` plus what `read` returns after every later `phrase` up to the end of the statement. */
function withLater(c: Cursor, first: string[], phrase: string, read: () => string[] | null | undefined): Touched {
  const out = [first];
  while (!c.done) {
    if (!c.accept(phrase)) {
      c.pos++;
      continue;
    }
    const name = read();
    if (name === null) return null;
    if (name !== undefined) out.push(name);
  }
  return out;
}

const PG_OBJECTS = ['MATERIALIZED VIEW', 'FOREIGN TABLE', 'TABLE', 'VIEW', 'INDEX', 'FUNCTION', 'PROCEDURE', 'TRIGGER', 'SEQUENCE'];

function pgCreate(c: Cursor): Touched {
  while (c.acceptAny(['OR REPLACE', 'GLOBAL', 'LOCAL', 'TEMPORARY', 'TEMP', 'UNLOGGED', 'UNIQUE', 'CONSTRAINT', 'RECURSIVE']));
  if (c.accept('SCHEMA')) return SCHEMA_LIST;
  const kind = c.acceptAny(PG_OBJECTS);
  if (kind === undefined) return null;
  if (kind === 'INDEX' || kind === 'TRIGGER') return tableAfterOn(c);
  c.accept('IF NOT EXISTS');
  return one(c.name());
}

function pgAlter(c: Cursor): Touched {
  if (c.accept('SCHEMA')) return SCHEMA_LIST;
  const kind = c.acceptAny(PG_OBJECTS);
  if (kind === undefined) return null;
  if ((kind === 'TABLE' || kind === 'INDEX' || kind === 'MATERIALIZED VIEW') && c.accept('ALL IN TABLESPACE')) return null;
  while (c.acceptAny(['IF EXISTS', 'ONLY']));
  if (kind === 'TRIGGER') return tableAfterOn(c);
  const name = c.name();
  if (name === null) return null;
  return withLater(c, name, 'SET SCHEMA', () => {
    const schema = c.namePart();
    return schema === undefined || schema === null ? schema : [schema, name[name.length - 1]];
  });
}

function pgDrop(c: Cursor): Touched {
  if (c.accept('SCHEMA')) return SCHEMA_LIST;
  const kind = c.acceptAny(PG_OBJECTS);
  if (kind === undefined) return null;
  while (c.acceptAny(['CONCURRENTLY', 'IF EXISTS']));
  if (kind === 'TRIGGER') return tableAfterOn(c);
  return nameList(c, kind === 'FUNCTION' || kind === 'PROCEDURE');
}

const MYSQL_SCHEMA = ['DATABASE', 'SCHEMA'];

/** Skips `[ALGORITHM = value] [DEFINER = user] [SQL SECURITY value]` of MySQL views and routines. */
function skipMysqlViewPrefix(c: Cursor): boolean {
  if (c.word() === 'ALGORITHM' && c.isPunct('=', 1)) {
    c.pos += 3;
    return true;
  }
  if (c.word() === 'DEFINER' && c.isPunct('=', 1)) {
    c.pos += 2;
    skipMysqlUser(c);
    return true;
  }
  if (c.accept('SQL SECURITY')) {
    c.pos++;
    return true;
  }
  return false;
}

function skipMysqlUser(c: Cursor): void {
  if (c.accept('CURRENT_USER')) {
    if (c.isPunct('(') && c.isPunct(')', 1)) c.pos += 2;
    return;
  }
  const userPart = (): void => {
    const t = c.peek();
    if (t?.type === 'word' || t?.type === 'ident' || t?.type === 'string') c.pos++;
  };
  userPart();
  if (c.isPunct('@')) {
    c.pos++;
    userPart();
  }
}

function mysqlCreate(c: Cursor): Touched {
  while (skipMysqlViewPrefix(c) || c.acceptAny(['OR REPLACE', 'TEMPORARY', 'UNIQUE', 'FULLTEXT', 'SPATIAL', 'AGGREGATE']));
  if (c.acceptAny(MYSQL_SCHEMA)) return SCHEMA_LIST;
  const kind = c.acceptAny(['TABLE', 'VIEW', 'INDEX', 'FUNCTION', 'PROCEDURE', 'TRIGGER']);
  if (kind === undefined) return null;
  c.accept('IF NOT EXISTS');
  if (kind === 'INDEX' || kind === 'TRIGGER') return tableAfterOn(c);
  return one(c.name());
}

function mysqlAlter(c: Cursor): Touched {
  while (skipMysqlViewPrefix(c));
  if (c.acceptAny(MYSQL_SCHEMA)) return SCHEMA_LIST;
  const kind = c.acceptAny(['TABLE', 'VIEW', 'PROCEDURE', 'FUNCTION']);
  if (kind === undefined) return null;
  const name = c.name();
  if (name === null || kind !== 'TABLE') return one(name);
  return withLater(c, name, 'RENAME', () => {
    c.acceptAny(['TO', 'AS']);
    return c.name();
  });
}

function mysqlDrop(c: Cursor): Touched {
  c.accept('TEMPORARY');
  if (c.acceptAny(MYSQL_SCHEMA)) return SCHEMA_LIST;
  const kind = c.acceptAny(['TABLE', 'VIEW', 'INDEX', 'PROCEDURE', 'FUNCTION', 'TRIGGER']);
  if (kind === undefined) return null;
  c.accept('IF EXISTS');
  if (kind === 'INDEX') return tableAfterOn(c);
  return kind === 'TABLE' || kind === 'VIEW' ? nameList(c, false) : one(c.name());
}

/** `RENAME TABLE a TO b [, c TO d]...`: every name before and after `TO`. */
function mysqlRenameTable(c: Cursor): Touched {
  return commaList(c, () => {
    const from = c.name();
    if (from === null || !c.accept('TO')) return null;
    const to = c.name();
    return to === null ? null : [from, to];
  });
}

const SQLITE_OBJECTS = ['TABLE', 'VIEW', 'INDEX', 'TRIGGER'];

function sqliteCreate(c: Cursor): Touched {
  while (c.acceptAny(['TEMP', 'TEMPORARY', 'UNIQUE', 'VIRTUAL']));
  if (c.acceptAny(SQLITE_OBJECTS) === undefined) return null;
  c.accept('IF NOT EXISTS');
  return one(c.name());
}

function sqliteAlter(c: Cursor): Touched {
  return c.accept('TABLE') ? one(c.name()) : null;
}

function sqliteDrop(c: Cursor): Touched {
  if (c.acceptAny(SQLITE_OBJECTS) === undefined) return null;
  c.accept('IF EXISTS');
  return one(c.name());
}

const DDL: Record<Dialect, Record<'CREATE' | 'ALTER' | 'DROP', (c: Cursor) => Touched>> = {
  postgres: { CREATE: pgCreate, ALTER: pgAlter, DROP: pgDrop },
  mysql: { CREATE: mysqlCreate, ALTER: mysqlAlter, DROP: mysqlDrop },
  sqlite: { CREATE: sqliteCreate, ALTER: sqliteAlter, DROP: sqliteDrop },
};

/** Schemas of the touched names: the part before the object name, or the current schema for a bare name. */
function ddl(touched: Touched): StatementClass {
  if (touched === SCHEMA_LIST) return { kind: 'ddl', scope: { kind: 'schemaList' } };
  if (touched === null) return { kind: 'ddl', scope: { kind: 'unknown' } };
  const names: string[] = [];
  let current = false;
  for (const name of touched) {
    if (name.length < 2) current = true;
    else if (!names.includes(name[name.length - 2])) names.push(name[name.length - 2]);
  }
  return { kind: 'ddl', scope: { kind: 'schemas', names, current } };
}

const COMMIT: StatementClass = { kind: 'commit' };
const ROLLBACK: StatementClass = { kind: 'rollback' };
const OTHER: StatementClass = { kind: 'other' };

const ROLLBACK_NOISE: Record<Dialect, readonly string[]> = {
  postgres: ['WORK', 'TRANSACTION'],
  mysql: ['WORK'],
  sqlite: ['TRANSACTION'],
};

export function classifyStatement(sql: string, dialect: Dialect): StatementClass {
  const c = new Cursor(sql, dialect);
  const first = c.word();
  c.pos++;
  switch (first) {
    case 'CREATE':
    case 'ALTER':
    case 'DROP':
      return ddl(DDL[dialect][first](c));
    case 'RENAME':
      return dialect === 'mysql' && c.accept('TABLE') ? ddl(mysqlRenameTable(c)) : OTHER;
    case 'ATTACH':
    case 'DETACH':
      return dialect === 'sqlite' ? ddl(SCHEMA_LIST) : OTHER;
    case 'COMMIT':
      return dialect === 'postgres' && c.word() === 'PREPARED' ? OTHER : COMMIT;
    case 'END':
      return dialect === 'mysql' ? OTHER : COMMIT;
    case 'ROLLBACK':
      if (dialect === 'postgres' && c.word() === 'PREPARED') return OTHER;
      c.acceptAny(ROLLBACK_NOISE[dialect]);
      return c.word() === 'TO' ? OTHER : ROLLBACK;
    case 'ABORT':
      return dialect === 'postgres' ? ROLLBACK : OTHER;
    default:
      return OTHER;
  }
}
