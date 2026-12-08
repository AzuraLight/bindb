import type { ConnectionConfig, DriverId, DriverSecrets } from './config';

/** Result of one query. Statements other than SELECT have no columns and no rows. */
export type QueryResult = {
  /** Result column names, in order. */
  columns: string[];
  /** Rows, keyed by column name. */
  rows: Record<string, unknown>[];
};

/** One result column. */
export type ColumnInfo = {
  /** Column name as the database reports it. Names may repeat. */
  name: string;
  /** Type name, or `null` when the driver does not know it (for example an SQLite expression column). */
  type: string | null;
};

/** Rows read from an open result. */
export type RowsChunk = {
  /** Rows, each an array of values in column order. */
  rows: unknown[][];
  /**
   * True when the result has no more rows. A chunk that fills the requested size reports `false` even if no rows
   * are left; the next fetch then returns no rows and `true`.
   */
  done: boolean;
};

/** Result of {@link Connection.execute}. */
export type ExecuteResult =
  | ({
      kind: 'rows';
      columns: ColumnInfo[];
      /** True when the connection was opened again before this statement ran (see {@link Connection.execute}). */
      reconnected: boolean;
    } & RowsChunk)
  | {
      kind: 'update';
      /** Rows changed, as the driver reports it, or `null` when the driver reports none. */
      affectedRows: number | null;
      /** True when the connection was opened again before this statement ran (see {@link Connection.execute}). */
      reconnected: boolean;
    };

/** Number of rows read per chunk when the caller passes none or `0`. */
export const DEFAULT_FETCH_SIZE = 200;

/** One open database connection. */
export interface Connection {
  /** Driver kind of this connection. */
  readonly driver: DriverId;
  /** Server version string read right after connecting. */
  readonly serverVersion: string;
  /** Whether `close()` has been called. */
  readonly closed: boolean;
  /**
   * Runs one SQL statement.
   *
   * @param sql - SQL to run.
   * @param params - Bind values. Placeholder syntax depends on the database: PostgreSQL `$1`, MySQL and SQLite `?`.
   * @throws {@link ConnectionClosedError} If called on a closed connection.
   */
  query(sql: string, params?: unknown[]): Promise<QueryResult>;
  /**
   * Runs one SQL statement and reads its first chunk of rows.
   *
   * Calls on one connection run one at a time, in the order they were made. A result that is still open is closed
   * before the statement runs. A row-returning statement whose rows are not all read stays open for
   * {@link Connection.fetch}. On MySQL, if the open result cannot be stopped, the connection is opened again and
   * the result reports `reconnected: true`; work not committed on the old connection is lost. If opening it again
   * fails, this call fails with that error and the next call tries to open it again.
   *
   * @param sql - One SQL statement.
   * @param params - Bind values. Placeholder syntax depends on the database: PostgreSQL `$1`, MySQL and SQLite `?`.
   * @param fetchSize - Rows to read now. `undefined` or `0` means {@link DEFAULT_FETCH_SIZE}.
   * @throws {@link InvalidArgumentError} If `sql` is empty or blank, or `fetchSize` is negative or not an integer.
   * @throws {@link ConnectionClosedError} If called on a closed connection.
   */
  execute(sql: string, params?: unknown[], fetchSize?: number): Promise<ExecuteResult>;
  /**
   * Reads the next chunk of the open result. When the result ends, or an error occurs while reading, the result
   * is closed; on an error the rows of that chunk are dropped.
   *
   * @param fetchSize - Rows to read. `undefined` or `0` means {@link DEFAULT_FETCH_SIZE}.
   * @throws {@link NoOpenResultError} If no result is open.
   * @throws {@link InvalidArgumentError} If `fetchSize` is negative or not an integer.
   */
  fetch(fetchSize?: number): Promise<RowsChunk>;
  /** Closes the open result. Does nothing when no result is open. */
  closeResult(): Promise<void>;
  /** Whether a result is open. */
  readonly hasOpenResult: boolean;
  /** Closes the connection, closing an open result first. Calling it more than once closes only once. */
  close(): Promise<void>;
}

/**
 * Opens connections for one kind of database.
 *
 * @typeParam C - Connection config type this connector accepts.
 */
export interface Connector<C extends ConnectionConfig = ConnectionConfig> {
  /**
   * Opens a connection from a config and secrets.
   *
   * @param config - Stored connection config.
   * @param credentials - Secrets, received only at connect time.
   */
  connect(config: C, credentials: DriverSecrets): Promise<Connection>;
}

/** Thrown when a query is run on a closed connection. */
export class ConnectionClosedError extends Error {
  constructor() { super('connection is closed'); }
}

/** Thrown when an argument is invalid (blank SQL, a negative or non-integer fetch size). */
export class InvalidArgumentError extends Error {}

/** Thrown by {@link Connection.fetch} when no result is open. */
export class NoOpenResultError extends Error {
  constructor() { super('no result is open'); }
}
