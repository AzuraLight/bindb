import type { ConnectionConfig, DriverId, DriverSecrets } from './config';

/** Result of one query. Statements other than SELECT have no columns and no rows. */
export type QueryResult = {
  /** Result column names, in order. */
  columns: string[];
  /** Rows, keyed by column name. */
  rows: Record<string, unknown>[];
};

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
  /** Closes the connection. Calling it more than once closes only once. */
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
