import type { DriverId } from '../config';
import {
  AutoCommitModeError,
  ConnectionClosedError,
  DEFAULT_FETCH_SIZE,
  InvalidArgumentError,
  NoOpenResultError,
  setErrorTransaction,
  StatementCancelledError,
  type ColumnInfo,
  type Connection,
  type QueryResult,
  type RowsChunk,
  type TransactionInfo,
  type TransactionResult,
  type TransactionState,
} from '../types';

/** What a driver's statement returns; {@link wrapConnection} adds the reconnect and transaction fields. */
export type StatementResult = ({ kind: 'rows'; columns: ColumnInfo[] } & RowsChunk) | { kind: 'update'; affectedRows: number | null };

/**
 * Statement execution and transaction control of one driver. {@link wrapConnection} calls it one call at a time and
 * only in a valid state: `fetch` and `closeResult` only while a result is open, `execute`, `begin`, `commit`,
 * `rollback` and `setAutoCommit` only when none is.
 */
export type StatementDriver = {
  /**
   * Runs one statement and reads up to `fetchSize` rows. Leaves the result open when `done` is false.
   * On an error it leaves no result open.
   */
  execute(sql: string, params: unknown[], fetchSize: number): Promise<StatementResult>;
  /** Reads up to `fetchSize` rows of the open result. Leaves it open when `done` is false; on an error it closes it. */
  fetch(fetchSize: number): Promise<RowsChunk>;
  /** Closes the open result. */
  closeResult(): Promise<void>;
  /** Transaction state now, as the server last reported it. */
  transaction(): TransactionState;
  /** Starts a transaction. Drivers whose manual mode starts transactions with `BEGIN` (PostgreSQL, SQLite). */
  begin?(): Promise<void>;
  /** Applies the commit mode on the server. Drivers whose manual mode is a server setting (MySQL). */
  setAutoCommit?(autoCommit: boolean): Promise<void>;
  /** Commits; reports whether the server rolled back instead. */
  commit(): Promise<{ rolledBack: boolean }>;
  /** Rolls back. */
  rollback(): Promise<void>;
  /** Whether an error from a call means the connection is lost. */
  isLost(e: unknown): boolean;
  /** True once after the connection was opened again under the same id, then false (MySQL). */
  takeReconnected?(): boolean;
};

/**
 * Checks a fetch size and applies the default.
 *
 * @remarks Like JDBC `setFetchSize`, `0` means "no preference" and a negative value is an error. PostgreSQL treats
 * a row count of `0` as "no limit", so `0` must never reach the driver.
 * @throws {@link InvalidArgumentError} If the size is negative or not an integer.
 */
export function fetchSizeOf(fetchSize: number | undefined): number {
  if (fetchSize === undefined || fetchSize === 0) return DEFAULT_FETCH_SIZE;
  if (!Number.isInteger(fetchSize) || fetchSize < 0) throw new InvalidArgumentError(`fetchSize must be a non-negative integer: ${fetchSize}`);
  return fetchSize;
}

/**
 * Wraps a driver's query, statement and close functions into a common {@link Connection}.
 *
 * - Calls run one at a time, in the order they were made.
 * - A result that is still open is closed before any other statement runs, and before the connection closes.
 * - Calls after close are rejected with {@link ConnectionClosedError}, and `close()` closes only once.
 * - In manual commit mode, a driver with `begin` gets `BEGIN` right before a statement that runs with no
 *   transaction open (as pgjdbc does).
 * - Statement, fetch, commit, rollback and commit-mode responses, and errors from them, carry the transaction state
 *   (read back with `errorTransaction`).
 *
 * @param driver - Driver kind of the connection.
 * @param serverVersion - Server version read right after connecting.
 * @param run - Runs a query on the underlying client. It takes no part in commit mode or transaction state.
 * @param end - Closes the underlying client.
 * @param statements - Statement execution of the driver.
 */
export function wrapConnection(
  driver: DriverId,
  serverVersion: string,
  run: (sql: string, params?: unknown[]) => Promise<QueryResult>,
  end: () => Promise<void> | void,
  statements: StatementDriver,
): Connection {
  let closed = false;
  let open = false;
  let autoCommit = true;
  /** State last reported to the caller; a reconnect or a lost connection loses the work of anything but `none`. */
  let reported: TransactionState = 'none';
  let tail: Promise<unknown> = Promise.resolve();

  /** Runs `fn` after every earlier call has settled. */
  const serial = <T>(fn: () => Promise<T>): Promise<T> => {
    const p = tail.then(fn);
    tail = p.catch(() => undefined);
    return p;
  };
  const ensureOpen = () => { if (closed) throw new ConnectionClosedError(); };
  const closeOpenResult = async () => {
    if (!open) return;
    open = false;
    await statements.closeResult();
  };
  const reconnectedNow = () => statements.takeReconnected?.() ?? false;
  /** State to report after a call; `gone` when the connection behind the earlier state was lost or replaced. */
  const report = (gone: boolean, transaction: TransactionState = statements.transaction()): TransactionInfo => {
    const transactionLost = gone && reported !== 'none';
    reported = transaction;
    return { transaction, transactionLost };
  };
  /** Runs a driver call; an error gets the transaction state recorded on it. */
  const tracked = async <T>(fn: () => Promise<T>): Promise<T> => {
    try {
      return await fn();
    } catch (e) {
      const lost = statements.isLost(e);
      const gone = reconnectedNow() || lost;
      setErrorTransaction(e, { ...report(gone, lost ? 'none' : statements.transaction()), connectionLost: lost });
      throw e;
    }
  };
  /** Commits when a transaction may be open; reports whether the server rolled back instead. */
  const commitOpen = async (): Promise<boolean> =>
    statements.transaction() === 'none' ? false : (await statements.commit()).rolledBack;
  const transactionResult = (rolledBack: boolean): TransactionResult => {
    const reconnected = reconnectedNow();
    return { rolledBack, reconnected, ...report(reconnected) };
  };
  const ensureManual = (what: string) => {
    if (autoCommit) throw new AutoCommitModeError(`cannot ${what} in auto-commit mode`);
  };

  return {
    driver,
    serverVersion,
    get closed() { return closed; },
    get hasOpenResult() { return open; },
    get autoCommit() { return autoCommit; },
    query(sql, params) {
      return serial(async () => {
        ensureOpen();
        await closeOpenResult();
        return run(sql, params);
      });
    },
    execute(sql, params, fetchSize, cancelled) {
      return serial(async () => {
        ensureOpen();
        if (cancelled?.()) throw new StatementCancelledError();
        if (sql.trim() === '') throw new InvalidArgumentError('sql is empty');
        const size = fetchSizeOf(fetchSize);
        return tracked(async () => {
          await closeOpenResult();
          if (!autoCommit && statements.begin && statements.transaction() === 'none') await statements.begin();
          const r = await statements.execute(sql, params ?? [], size);
          open = r.kind === 'rows' && !r.done;
          const reconnected = reconnectedNow();
          return { ...r, reconnected, ...report(reconnected) };
        });
      });
    },
    fetch(fetchSize) {
      return serial(async () => {
        ensureOpen();
        const size = fetchSizeOf(fetchSize);
        if (!open) throw new NoOpenResultError();
        return tracked(async () => {
          try {
            const chunk = await statements.fetch(size);
            open = !chunk.done;
            return { ...chunk, ...report(false) };
          } catch (e) {
            open = false;
            throw e;
          }
        });
      });
    },
    closeResult() {
      return serial(async () => {
        ensureOpen();
        return tracked(async () => {
          await closeOpenResult();
          const reconnected = reconnectedNow();
          return { reconnected, ...report(reconnected) };
        });
      });
    },
    setAutoCommit(on) {
      return serial(async () => {
        ensureOpen();
        return tracked(async () => {
          let rolledBack = false;
          if (on !== autoCommit) {
            await closeOpenResult();
            if (on) rolledBack = await commitOpen();
            await statements.setAutoCommit?.(on);
            autoCommit = on;
          }
          return transactionResult(rolledBack);
        });
      });
    },
    commit() {
      return serial(async () => {
        ensureOpen();
        ensureManual('commit');
        return tracked(async () => {
          await closeOpenResult();
          return transactionResult(await commitOpen());
        });
      });
    },
    rollback() {
      return serial(async () => {
        ensureOpen();
        ensureManual('rollback');
        return tracked(async () => {
          await closeOpenResult();
          if (statements.transaction() !== 'none') await statements.rollback();
          return transactionResult(false);
        });
      });
    },
    close() {
      return serial(async () => {
        if (closed) return;
        closed = true;
        try {
          await closeOpenResult();
        } finally {
          await end();
        }
      });
    },
  };
}

/**
 * Runs the first read after connecting; if it fails, closes the connection and rethrows the original error.
 *
 * @param read - Read to run right after connecting (for example, the server version).
 * @param close - Closes the connection on failure. Errors from it are ignored.
 */
export async function readOrClose<T>(read: () => Promise<T>, close: () => Promise<unknown>): Promise<T> {
  try {
    return await read();
  } catch (e) {
    await close().catch(() => {});
    throw e;
  }
}
