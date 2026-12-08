import type { DriverId } from '../config';
import {
  ConnectionClosedError,
  DEFAULT_FETCH_SIZE,
  InvalidArgumentError,
  NoOpenResultError,
  type Connection,
  type ExecuteResult,
  type QueryResult,
  type RowsChunk,
} from '../types';

/**
 * Statement execution of one driver. {@link wrapConnection} calls it one call at a time and only in a valid state:
 * `fetch` and `closeResult` only while a result is open, `execute` only when none is.
 */
export type StatementDriver = {
  /**
   * Runs one statement and reads up to `fetchSize` rows. Leaves the result open when `done` is false.
   * On an error it leaves no result open.
   */
  execute(sql: string, params: unknown[], fetchSize: number): Promise<ExecuteResult>;
  /** Reads up to `fetchSize` rows of the open result. Leaves it open when `done` is false; on an error it closes it. */
  fetch(fetchSize: number): Promise<RowsChunk>;
  /** Closes the open result. */
  closeResult(): Promise<void>;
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
 *
 * @param driver - Driver kind of the connection.
 * @param serverVersion - Server version read right after connecting.
 * @param run - Runs a query on the underlying client.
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

  return {
    driver,
    serverVersion,
    get closed() { return closed; },
    get hasOpenResult() { return open; },
    query(sql, params) {
      return serial(async () => {
        ensureOpen();
        await closeOpenResult();
        return run(sql, params);
      });
    },
    execute(sql, params, fetchSize) {
      return serial(async () => {
        ensureOpen();
        if (sql.trim() === '') throw new InvalidArgumentError('sql is empty');
        const size = fetchSizeOf(fetchSize);
        await closeOpenResult();
        const r = await statements.execute(sql, params ?? [], size);
        open = r.kind === 'rows' && !r.done;
        return r;
      });
    },
    fetch(fetchSize) {
      return serial(async () => {
        ensureOpen();
        const size = fetchSizeOf(fetchSize);
        if (!open) throw new NoOpenResultError();
        try {
          const chunk = await statements.fetch(size);
          open = !chunk.done;
          return chunk;
        } catch (e) {
          open = false;
          throw e;
        }
      });
    },
    closeResult() {
      return serial(async () => {
        ensureOpen();
        await closeOpenResult();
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
