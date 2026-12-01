/**
 * vscode-jsonrpc message contract between the extension (connectivity layer) and the driver process (driver layer).
 *
 * @remarks Lives in the driver layer and is imported by the connectivity layer,
 * since only connectivity → driver dependencies are allowed.
 * @packageDocumentation
 */
import { NotificationType, RequestType } from 'vscode-jsonrpc';

/** Sent once by the child after it starts listening. The parent treats the start as complete only on this. */
export const ReadyNotification = new NotificationType<{ pid: number }>('bindb/ready');

/** Sent by the parent to ask for a clean shutdown. The child closes its connection and exits. */
export const ShutdownNotification = new NotificationType<void>('bindb/shutdown');

/** Checks that the child is alive and that values survive serialization. */
export const PingRequest = new RequestType<{ echo?: unknown }, { pid: number; echo?: unknown }, void>('bindb/ping');

/** Command-line argument prefix that passes the parent pid to the child. */
export const PARENT_PID_ARG = '--bindb-parent-pid=';
/** Command-line argument prefix that passes the parent-watch interval (ms) to the child. */
export const PARENT_POLL_ARG = '--bindb-parent-poll-ms=';
/** Default parent-watch interval in milliseconds. */
export const DEFAULT_PARENT_POLL_MS = 3000;
