import type { DriverId } from '../config';
import { ConnectionClosedError, type Connection, type QueryResult } from '../types';

/**
 * Wraps a driver's query and close functions into a common {@link Connection}.
 *
 * Queries after close are rejected with {@link ConnectionClosedError}, and `close()` closes only once
 * no matter how many times it is called.
 *
 * @param driver - Driver kind of the connection.
 * @param serverVersion - Server version read right after connecting.
 * @param run - Runs a query on the underlying client.
 * @param end - Closes the underlying client.
 */
export function wrapConnection(
  driver: DriverId,
  serverVersion: string,
  run: (sql: string, params?: unknown[]) => Promise<QueryResult>,
  end: () => Promise<void> | void,
): Connection {
  let closed = false;
  return {
    driver,
    serverVersion,
    get closed() { return closed; },
    async query(sql, params) {
      if (closed) throw new ConnectionClosedError();
      return run(sql, params);
    },
    async close() {
      if (closed) return;
      closed = true;
      await end();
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
