/**
 * vscode-jsonrpc message contract between the extension (connectivity layer) and the driver process (driver layer).
 *
 * @remarks Lives in the driver layer and is imported by the connectivity layer,
 * since only connectivity → driver dependencies are allowed.
 * @packageDocumentation
 */
import { NotificationType, RequestType } from 'vscode-jsonrpc';
import type { ConnectionConfig, DriverSecrets } from '../config';
import type { ExecuteResult, RowsChunk } from '../types';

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
 * Runs one statement on a connection and returns its first chunk.
 *
 * A result still open on the connection is closed first, and its id stops working. If the request is cancelled
 * after the statement ran, an open result is closed and the request fails with {@link CANCELLED_ERROR_CODE}.
 */
export const ExecuteRequest = new RequestType<
  { connectionId: string; sql: string; params?: unknown[]; fetchSize?: number },
  ExecuteResponse,
  void
>('bindb/query/execute');

/** Reads the next chunk of an open result. When the result ends or fails, its id stops working. */
export const FetchRequest = new RequestType<{ resultId: string; fetchSize?: number }, RowsChunk, void>('bindb/query/fetch');

/** Closes an open result. Closing an unknown or already closed id is a no-op. */
export const CloseResultRequest = new RequestType<{ resultId: string }, null, void>('bindb/query/close');

/** Error code used in response errors raised by driver handlers. */
export const DRIVER_ERROR_CODE = 1;
/** Error code for a connection id that is not open in this driver process. */
export const UNKNOWN_CONNECTION_ERROR_CODE = 2;
/** Error code for a result id that is not open (never existed, ended, closed or replaced). */
export const UNKNOWN_RESULT_ERROR_CODE = 3;
/** Error code for an invalid argument (blank SQL, a negative or non-integer fetch size). */
export const INVALID_ARGUMENT_ERROR_CODE = 4;
/** Error code for a request that was cancelled after its statement ran. */
export const CANCELLED_ERROR_CODE = 5;

/** Command-line argument prefix that passes the parent pid to the child. */
export const PARENT_PID_ARG = '--bindb-parent-pid=';
/** Command-line argument prefix that passes the parent-watch interval (ms) to the child. */
export const PARENT_POLL_ARG = '--bindb-parent-poll-ms=';
/** Default parent-watch interval in milliseconds. */
export const DEFAULT_PARENT_POLL_MS = 3000;
