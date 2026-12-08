import { randomUUID } from 'node:crypto';
import { ResponseError, type MessageConnection } from 'vscode-jsonrpc/node';
import { ConnectionFactory, type Connection } from '../factory';
import { CloseConnectionRequest, DRIVER_ERROR_CODE, OpenConnectionRequest } from './protocol';

/**
 * Turns a driver error into a response error that keeps the driver's error code.
 *
 * @param e - Error thrown by a driver.
 */
export function toResponseError(e: unknown): ResponseError<{ code?: string }> {
  const message = e instanceof Error ? e.message : String(e);
  const code = (e as { code?: unknown } | null)?.code;
  return new ResponseError(DRIVER_ERROR_CODE, message, typeof code === 'string' ? { code } : {});
}

/**
 * Registers the connection handlers of the driver process.
 *
 * Connections live in this process and are addressed by a random UUID, so an id held from an earlier driver
 * process (before a reconnect) can never match a connection of a new one.
 *
 * @param conn - Connection to the parent.
 * @param onClosed - Called with the id of a connection that is being closed, after it stops being open.
 * @returns The open connections, keyed by id (for handlers registered later, such as query execution).
 */
export function registerConnectionHandlers(conn: MessageConnection, onClosed?: (connectionId: string) => void): Map<string, Connection> {
  const open = new Map<string, Connection>();

  conn.onRequest(OpenConnectionRequest, async ({ config, secrets }) => {
    try {
      const c = await ConnectionFactory.connect(config, secrets);
      const connectionId = randomUUID();
      open.set(connectionId, c);
      return { connectionId, serverVersion: c.serverVersion };
    } catch (e) {
      throw toResponseError(e);
    }
  });

  conn.onRequest(CloseConnectionRequest, async ({ connectionId }) => {
    const c = open.get(connectionId);
    if (!c) return null;
    open.delete(connectionId);
    onClosed?.(connectionId);
    try {
      await c.close();
    } catch (e) {
      throw toResponseError(e);
    }
    return null;
  });

  return open;
}
