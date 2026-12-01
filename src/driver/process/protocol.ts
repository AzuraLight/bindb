/**
 * vscode-jsonrpc message contract between the extension (connectivity layer) and the driver process (driver layer).
 *
 * @remarks Lives in the driver layer and is imported by the connectivity layer,
 * since only connectivity → driver dependencies are allowed.
 * @packageDocumentation
 */
import { NotificationType, RequestType } from 'vscode-jsonrpc';
import type { ConnectionConfig, DriverSecrets } from '../config';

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

/** Error code used in response errors raised by driver handlers. */
export const DRIVER_ERROR_CODE = 1;

/** Command-line argument prefix that passes the parent pid to the child. */
export const PARENT_PID_ARG = '--bindb-parent-pid=';
/** Command-line argument prefix that passes the parent-watch interval (ms) to the child. */
export const PARENT_POLL_ARG = '--bindb-parent-poll-ms=';
/** Default parent-watch interval in milliseconds. */
export const DEFAULT_PARENT_POLL_MS = 3000;
