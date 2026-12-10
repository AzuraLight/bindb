import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import type { FileConfig } from '../config';
import type { Connector, RowsChunk } from '../types';
import { wrapConnection } from './connection';

/** How long a statement waits for another connection's lock before failing with SQLITE_BUSY (`timeout` option). */
const BUSY_TIMEOUT_MS = 5000;

/**
 * SQLite connector (the built-in `node:sqlite` module).
 *
 * @remarks Every `DatabaseSync` call is synchronous and blocks its process while it runs,
 * so this connector is meant to run inside the per-data-source driver process, not the extension host.
 * It takes no secrets.
 *
 * Statements: a statement with result columns is read lazily with `iterate()`, rows as arrays and integers as
 * `bigint`; any other statement runs with `run()` and reports `changes` as is (after DDL that is still the count of
 * the last INSERT, UPDATE or DELETE). `prepare()` compiles only the first statement of the text and ignores the
 * rest, so callers must pass one statement.
 */
export const sqliteConnector: Connector<FileConfig> = {
  async connect(cfg) {
    const db = new DatabaseSync(cfg.file, { timeout: BUSY_TIMEOUT_MS });
    const serverVersion = String((db.prepare('SELECT sqlite_version() AS v').get() as { v: string }).v);

    let iter: Iterator<unknown> | undefined;
    /** Reads up to `n` rows; forgets the iterator when it ends or fails (a failed iterator holds no lock, measured). */
    const take = (n: number): RowsChunk => {
      const it = iter!;
      const rows: unknown[][] = [];
      try {
        while (rows.length < n) {
          const r = it.next();
          if (r.done) {
            iter = undefined;
            return { rows, done: true };
          }
          rows.push(r.value as unknown[]);
        }
        return { rows, done: false };
      } catch (e) {
        iter = undefined;
        throw e;
      }
    };

    return wrapConnection(
      'sqlite',
      serverVersion,
      async (sql, params) => {
        const stmt = db.prepare(sql);
        const columns = stmt.columns().map((c) => c.name);
        const rows = stmt.all(...((params ?? []) as never[])) as Record<string, unknown>[];
        return { columns, rows };
      },
      () => db.close(),
      {
        async execute(sql, params, fetchSize) {
          const stmt = db.prepare(sql);
          const columns = stmt.columns();
          const args = params as SQLInputValue[];
          if (columns.length === 0) {
            const r = stmt.run(...args);
            return { kind: 'update', affectedRows: Number(r.changes) };
          }
          stmt.setReturnArrays(true);
          stmt.setReadBigInts(true);
          iter = stmt.iterate(...args);
          return {
            kind: 'rows',
            columns: columns.map((c) => ({ name: c.name, type: c.type })),
            ...take(fetchSize),
          };
        },
        async fetch(fetchSize) {
          return take(fetchSize);
        },
        async closeResult() {
          const it = iter;
          iter = undefined;
          it?.return?.();
        },
        transaction: () => (db.isTransaction ? 'open' : 'none'),
        async begin() { db.exec('BEGIN'); },
        async commit() {
          db.exec('COMMIT');
          return { rolledBack: false };
        },
        async rollback() { db.exec('ROLLBACK'); },
        isLost: () => false,
      },
    );
  },
};
