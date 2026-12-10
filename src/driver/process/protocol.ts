/**
 * vscode-jsonrpc message contract between the extension (connectivity layer) and the driver process (driver layer).
 *
 * @remarks Lives in the driver layer and is imported by the connectivity layer,
 * since only connectivity → driver dependencies are allowed.
 * @packageDocumentation
 */
import { NotificationType, RequestType } from 'vscode-jsonrpc';
import type { ConnectionConfig, DriverSecrets } from '../config';
import type { ExecuteResult, RowsChunk, TransactionInfo, TransactionResult, TransactionState } from '../types';

/** Sent once by the child after it starts listening. The parent treats the start as complete only on this. */
export const ReadyNotification = new NotificationType<{ pid: number }>('bindb/ready');

/** Sent by the parent to ask for a clean shutdown. The child closes its connection and exits. */
export const ShutdownNotification = new NotificationType<void>('bindb/shutdown');

/** Checks that the child is alive and that values survive serialization. */
export const PingRequest = new RequestType<{ echo?: unknown }, { pid: number; echo?: unknown }, void>('bindb/ping');

/**
 * Opens a database connection inside the driver process.
 *
 * On failure the response error carries the driver's error code (for example `28P01` or `ER_ACCESS_DENIED_ERROR`)
 * in `data.code` when the driver reports one.
 */
export const OpenConnectionRequest = new RequestType<
  { config: ConnectionConfig; secrets: DriverSecrets },
  { connectionId: string; serverVersion: string },
  void
>('bindb/connection/open');

/** Closes a connection opened by {@link OpenConnectionRequest}. Closing an unknown or already closed id is a no-op. */
export const CloseConnectionRequest = new RequestType<{ connectionId: string }, null, void>('bindb/connection/close');

/** A result of {@link ExecuteRequest}. `resultId` is set when the result stays open for {@link FetchRequest}. */
export type ExecuteResponse = ExecuteResult & { resultId?: string };

/**
 * Data of a response error raised by statement, fetch and transaction handlers.
 *
 * `code` is the driver's error code when it reports one. `transaction` and `transactionLost` are the transaction
 * state after the failed call, when the call reached the driver (an execute cancelled after its statement ran
 * carries them too); `connectionLost` is true when the error means the connection is lost (later calls on it fail
 * too).
 */
export type QueryErrorData = { code?: string; transaction?: TransactionState; transactionLost?: boolean; connectionLost?: boolean };

/**
 * Runs one statement on a connection and returns its first chunk.
 *
 * A result still open on the connection is closed first, and its id stops working. If the request is cancelled
 * while it waits behind earlier calls on the connection, nothing is sent; if it is cancelled after the statement
 * ran, an open result is closed. Either way the request fails with {@link CANCELLED_ERROR_CODE}.
 */
export const ExecuteRequest = new RequestType<
  { connectionId: string; sql: string; params?: unknown[]; fetchSize?: number },
  ExecuteResponse,
  void
>('bindb/query/execute');

/** Reads the next chunk of an open result. When the result ends or fails, its id stops working. */
export const FetchRequest = new RequestType<{ resultId: string; fetchSize?: number }, RowsChunk & TransactionInfo, void>('bindb/query/fetch');

/**
 * Closes an open result and reports the transaction state afterwards (on MySQL the state of a row result is known
 * only once it is closed). Closing an unknown or already closed id is a no-op and answers `null`.
 */
export const CloseResultRequest = new RequestType<{ resultId: string }, (TransactionInfo & { reconnected: boolean }) | null, void>(
  'bindb/query/close',
);

/**
 * Switches the commit mode of a connection. Turning auto-commit back on commits an open transaction first.
 * A result still open on the connection is closed first, and its id stops working.
 */
export const SetAutoCommitRequest = new RequestType<{ connectionId: string; autoCommit: boolean }, TransactionResult, void>(
  'bindb/transaction/setAutoCommit',
);

/**
 * Commits the open transaction of a connection; with none open, sends nothing. Fails with
 * {@link AUTO_COMMIT_MODE_ERROR_CODE} in auto-commit mode. A result still open on the connection is closed first.
 */
export const CommitRequest = new RequestType<{ connectionId: string }, TransactionResult, void>('bindb/transaction/commit');

/**
 * Rolls back the open transaction of a connection; with none open, sends nothing. Fails with
 * {@link AUTO_COMMIT_MODE_ERROR_CODE} in auto-commit mode. A result still open on the connection is closed first.
 */
export const RollbackRequest = new RequestType<{ connectionId: string }, TransactionResult, void>('bindb/transaction/rollback');

/** Error code used in response errors raised by driver handlers. */
export const DRIVER_ERROR_CODE = 1;
/** Error code for a connection id that is not open in this driver process. */
export const UNKNOWN_CONNECTION_ERROR_CODE = 2;
/** Error code for a result id that is not open (never existed, ended, closed or replaced). */
export const UNKNOWN_RESULT_ERROR_CODE = 3;
/** Error code for an invalid argument (blank SQL, a negative or non-integer fetch size). */
export const INVALID_ARGUMENT_ERROR_CODE = 4;
/** Error code for a request that was cancelled while waiting for its turn, or after its statement ran. */
export const CANCELLED_ERROR_CODE = 5;
/** Error code for a commit or rollback asked for in auto-commit mode. */
export const AUTO_COMMIT_MODE_ERROR_CODE = 6;

/** Command-line argument prefix that passes the parent pid to the child. */
export const PARENT_PID_ARG = '--bindb-parent-pid=';
/** Command-line argument prefix that passes the parent-watch interval (ms) to the child. */
export const PARENT_POLL_ARG = '--bindb-parent-poll-ms=';
/** Default parent-watch interval in milliseconds. */
export const DEFAULT_PARENT_POLL_MS = 3000;
