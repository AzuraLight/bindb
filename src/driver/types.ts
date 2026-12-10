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

/**
 * Transaction state of a connection, as the server reports it.
 *
 * - `none`: no transaction is open.
 * - `open`: a transaction is open (on PostgreSQL also after a SELECT inside it).
 * - `failed`: PostgreSQL only; a statement failed inside the transaction and only a rollback can end it.
 * - `unknown`: MySQL only, while a row result is open; MySQL reports the state when the result ends.
 */
export type TransactionState = 'none' | 'open' | 'failed' | 'unknown';

/** Transaction state carried by every statement, fetch, commit and rollback response, and by their errors. */
export type TransactionInfo = {
  /** State after the call. */
  transaction: TransactionState;
  /**
   * True when a transaction may have been open and the connection behind it was lost or opened again, so its
   * uncommitted work is gone.
   */
  transactionLost: boolean;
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
export type ExecuteResult = (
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
    }
) & TransactionInfo;

/** Result of {@link Connection.commit}, {@link Connection.rollback} and {@link Connection.setAutoCommit}. */
export type TransactionResult = TransactionInfo & {
  /** True when a commit was asked for and the server rolled back instead (PostgreSQL, after a failed statement). */
  rolledBack: boolean;
  /** True when the connection was opened again before this call ran (MySQL, see {@link Connection.execute}). */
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
   * @param cancelled - Checked when the call's turn comes; if it returns true, nothing is sent.
   * @throws {@link InvalidArgumentError} If `sql` is empty or blank, or `fetchSize` is negative or not an integer.
   * @throws {@link ConnectionClosedError} If called on a closed connection.
   * @throws {@link StatementCancelledError} If `cancelled` returned true when the call's turn came.
   */
  execute(sql: string, params?: unknown[], fetchSize?: number, cancelled?: () => boolean): Promise<ExecuteResult>;
  /**
   * Reads the next chunk of the open result. When the result ends, or an error occurs while reading, the result
   * is closed; on an error the rows of that chunk are dropped.
   *
   * @param fetchSize - Rows to read. `undefined` or `0` means {@link DEFAULT_FETCH_SIZE}.
   * @throws {@link NoOpenResultError} If no result is open.
   * @throws {@link InvalidArgumentError} If `fetchSize` is negative or not an integer.
   */
  fetch(fetchSize?: number): Promise<RowsChunk & TransactionInfo>;
  /**
   * Closes the open result. Does nothing when no result is open. Reports the transaction state afterwards (on
   * MySQL the state of a row result is known only once it is closed) and whether the connection was opened again
   * to close it.
   */
  closeResult(): Promise<TransactionInfo & { reconnected: boolean }>;
  /** Whether a result is open. */
  readonly hasOpenResult: boolean;
  /** Whether statements commit on their own. A new connection starts in auto-commit mode. */
  readonly autoCommit: boolean;
  /**
   * Switches the commit mode. Turning auto-commit off: MySQL sends `SET autocommit=0`; PostgreSQL and SQLite send
   * `BEGIN` right before the next statement that runs with no transaction open. Turning it back on commits an
   * open transaction first; if that commit fails, the mode stays manual and the error is thrown.
   * Does nothing when the mode is already the one asked for.
   */
  setAutoCommit(autoCommit: boolean): Promise<TransactionResult>;
  /**
   * Commits the open transaction. With no transaction open, sends nothing.
   *
   * @throws {@link AutoCommitModeError} In auto-commit mode.
   */
  commit(): Promise<TransactionResult>;
  /**
   * Rolls back the open transaction. With no transaction open, sends nothing.
   *
   * @throws {@link AutoCommitModeError} In auto-commit mode.
   */
  rollback(): Promise<TransactionResult>;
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

/** Thrown by {@link Connection.commit} and {@link Connection.rollback} in auto-commit mode. */
export class AutoCommitModeError extends Error {}

/** Thrown by {@link Connection.execute} when it was cancelled while waiting for its turn; nothing was sent. */
export class StatementCancelledError extends Error {
  constructor() { super('cancelled before it ran'); }
}

/** Transaction state recorded on an error, and whether the error means the connection is lost. */
export type ErrorTransactionInfo = TransactionInfo & { connectionLost: boolean };

const errorTransactions = new WeakMap<object, ErrorTransactionInfo>();

/** Records the transaction state at the time an error was thrown by a {@link Connection} call. */
export function setErrorTransaction(e: unknown, info: ErrorTransactionInfo): void {
  if (typeof e === 'object' && e !== null) errorTransactions.set(e, info);
}

/** Transaction state recorded for an error thrown by a {@link Connection} call, if any. */
export function errorTransaction(e: unknown): ErrorTransactionInfo | undefined {
  return typeof e === 'object' && e !== null ? errorTransactions.get(e) : undefined;
}
