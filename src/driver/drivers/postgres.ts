import pg from 'pg';
import Cursor from 'pg-cursor';
import type { ServerConfig } from '../config';
import type { Connector, RowsChunk } from '../types';
import { readOrClose, wrapConnection } from './connection';

// Dates and times keep the server's text: a JavaScript Date drops microseconds and reads a timestamp without a time
// zone in the local zone. The driver process owns its pg module, so changing the global parsers is safe here.
for (const oid of [
  pg.types.builtins.DATE,
  pg.types.builtins.TIME,
  pg.types.builtins.TIMESTAMP,
  pg.types.builtins.TIMESTAMPTZ,
  pg.types.builtins.TIMETZ,
  pg.types.builtins.INTERVAL,
]) {
  pg.types.setTypeParser(oid, 'text', (value: string) => value);
}

/** Type names of the built-in types, keyed by type OID (for example `23` → `INT4`). */
const BUILTIN_TYPE_NAMES: Record<number, string> = Object.fromEntries(
  Object.entries(pg.types.builtins).map(([name, oid]) => [oid, name]),
);

/** User-defined types (outside `pg_catalog` and `information_schema`), excluding array types. */
const USER_TYPES_SQL = `
  SELECT t.oid::integer AS oid, t.typname AS name
  FROM pg_type t
  LEFT JOIN pg_catalog.pg_namespace n ON n.oid = t.typnamespace
  WHERE (t.typrelid = 0 OR (SELECT c.relkind = 'c' FROM pg_catalog.pg_class c WHERE c.oid = t.typrelid))
    AND n.nspname NOT IN ('pg_catalog', 'information_schema')
    AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_type el WHERE el.oid = t.typelem AND el.typarray = t.oid)`;

type Chunk = { rows: unknown[][]; result: pg.QueryResult };

/** Reads up to `n` rows with the callback form of `read`, the only form that also gives the field list. */
const read = (cursor: Cursor<unknown[]>, n: number): Promise<Chunk> =>
  new Promise((resolve, reject) => {
    cursor.read(n, (err, rows, result) => (err ? reject(err) : resolve({ rows, result })));
  });

/** Closes a cursor. Closing one that has ended does nothing. */
const close = (cursor: Cursor<unknown[]>): Promise<void> =>
  new Promise((resolve, reject) => {
    cursor.close((err) => (err ? reject(err) : resolve()));
  });

/**
 * PostgreSQL connector (the `pg` library).
 *
 * @remarks Statements run through `pg-cursor` with rows as arrays, so a result can be read in chunks.
 * int8 and numeric values arrive as strings (pg's default); dates and times as the server's text.
 * Column type names come from pg's built-in type list and the user-defined types read once at connect time;
 * a type created later reports `null`.
 */
export const postgresConnector: Connector<ServerConfig & { driver: 'postgres' }> = {
  async connect(cfg, credentials) {
    const client = new pg.Client({ host: cfg.host, port: cfg.port, database: cfg.database, user: cfg.user, password: credentials.password });
    /** Set when the connection was lost; later calls fail with pg's "not queryable" error. */
    let lost = false;
    // A connection lost while idle, or while a cursor waits between reads, is reported only as an 'error' event;
    // with no listener it would end the process.
    client.on('error', () => { lost = true; });
    await client.connect();
    const { serverVersion, typeNames } = await readOrClose(
      async () => {
        const v = (await client.query<{ server_version: string }>('SHOW server_version')).rows[0].server_version;
        const user = (await client.query<{ oid: number; name: string }>(USER_TYPES_SQL)).rows;
        const names: Record<number, string> = Object.fromEntries(user.map((t) => [t.oid, t.name]));
        return { serverVersion: v, typeNames: { ...names, ...BUILTIN_TYPE_NAMES } };
      },
      () => client.end(),
    );

    let cursor: Cursor<unknown[]> | undefined;
    /** Reads the next chunk of the open cursor; forgets it when it ends or fails (pg-cursor has closed it then). */
    const next = async (n: number): Promise<RowsChunk> => {
      const c = cursor!;
      try {
        const { rows } = await read(c, n);
        const done = rows.length < n;
        if (done) {
          cursor = undefined;
        }
        return { rows, done };
      } catch (e) {
        cursor = undefined;
        throw e;
      }
    };

    return wrapConnection(
      'postgres',
      serverVersion,
      async (sql, params) => {
        const r = await client.query(sql, params);
        return { columns: (r.fields ?? []).map((f) => f.name), rows: r.rows ?? [] };
      },
      () => client.end(),
      {
        async execute(sql, params, fetchSize) {
          const c = client.query(new Cursor<unknown[]>(sql, params, { rowMode: 'array' }));
          // A failed read leaves the cursor finished on both sides (measured), so there is nothing to close.
          const { rows, result } = await read(c, fetchSize);
          if (result.fields.length === 0) {
            return { kind: 'update', affectedRows: result.rowCount, reconnected: false };
          }
          const done = rows.length < fetchSize;
          if (!done) cursor = c;
          return {
            kind: 'rows',
            columns: result.fields.map((f) => ({ name: f.name, type: typeNames[f.dataTypeID] ?? null })),
            rows,
            done,
            reconnected: false,
          };
        },
        fetch: next,
        async closeResult() {
          const c = cursor;
          cursor = undefined;
          // Closing a cursor on a lost connection never completes (measured); there is nothing left to close.
          if (c && !lost) await close(c);
        },
      },
    );
  },
};
