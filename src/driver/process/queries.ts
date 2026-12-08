import { randomUUID } from 'node:crypto';
import { ResponseError, type MessageConnection } from 'vscode-jsonrpc/node';
import { InvalidArgumentError, NoOpenResultError, type Connection } from '../factory';
import { toResponseError } from './connections';
import {
  CANCELLED_ERROR_CODE,
  CloseResultRequest,
  ExecuteRequest,
  FetchRequest,
  INVALID_ARGUMENT_ERROR_CODE,
  UNKNOWN_CONNECTION_ERROR_CODE,
  UNKNOWN_RESULT_ERROR_CODE,
  type ExecuteResponse,
} from './protocol';

/** Turns an error of a query call into a response error with the code of its kind. */
function toQueryError(e: unknown): ResponseError<{ code?: string }> {
  if (e instanceof InvalidArgumentError) return new ResponseError(INVALID_ARGUMENT_ERROR_CODE, e.message, {});
  if (e instanceof NoOpenResultError) return new ResponseError(UNKNOWN_RESULT_ERROR_CODE, e.message, {});
  return toResponseError(e);
}

const unknownConnection = () => new ResponseError(UNKNOWN_CONNECTION_ERROR_CODE, 'connection is not open', {});
const unknownResult = () => new ResponseError(UNKNOWN_RESULT_ERROR_CODE, 'result is not open', {});

/**
 * Registers the query handlers of the driver process.
 *
 * A connection has at most one open result, addressed by a random UUID. The id stops working when the result ends,
 * fails or closes, when another statement runs on the connection, and when the connection closes.
 *
 * @param conn - Connection to the parent.
 * @param open - Open connections, keyed by id (from `registerConnectionHandlers`).
 * @returns A function that forgets the result id and execute number of a connection that is being closed.
 */
export function registerQueryHandlers(conn: MessageConnection, open: Map<string, Connection>): (connectionId: string) => void {
  /** Connection id of each open result id. */
  const results = new Map<string, string>();
  /** Open result id of each connection id. */
  const current = new Map<string, string>();
  /** Number of the latest execute request of each connection id. */
  const latest = new Map<string, number>();
  let sequence = 0;

  const forget = (resultId: string) => {
    const connectionId = results.get(resultId);
    results.delete(resultId);
    if (connectionId !== undefined) current.delete(connectionId);
  };

  conn.onRequest(ExecuteRequest, async ({ connectionId, sql, params, fetchSize }, token) => {
    const c = open.get(connectionId);
    if (!c) throw unknownConnection();
    const mine = ++sequence;
    latest.set(connectionId, mine);
    // The statement closes the result still open on the connection, so its id stops working now.
    const previous = current.get(connectionId);
    if (previous !== undefined) forget(previous);

    let r: ExecuteResponse;
    try {
      r = await c.execute(sql, params, fetchSize);
    } catch (e) {
      throw toQueryError(e);
    }
    // A later statement on the same connection has started; it closes this result before it runs.
    if (latest.get(connectionId) !== mine) return r;
    if (token.isCancellationRequested) {
      if (c.hasOpenResult) await c.closeResult().catch(() => undefined);
      throw new ResponseError(CANCELLED_ERROR_CODE, 'request was cancelled', {});
    }
    if (r.kind === 'rows' && !r.done) {
      const resultId = randomUUID();
      results.set(resultId, connectionId);
      current.set(connectionId, resultId);
      return { ...r, resultId };
    }
    return r;
  });

  conn.onRequest(FetchRequest, async ({ resultId, fetchSize }) => {
    const connectionId = results.get(resultId);
    if (connectionId === undefined) throw unknownResult();
    const c = open.get(connectionId);
    if (!c) {
      forget(resultId);
      throw unknownResult();
    }
    try {
      const chunk = await c.fetch(fetchSize);
      return chunk;
    } catch (e) {
      // An invalid fetch size is rejected before reading (`fetchSizeOf`), so the result stays open.
      if (!(e instanceof InvalidArgumentError)) forget(resultId);
      throw toQueryError(e);
    }
  });

  conn.onRequest(CloseResultRequest, async ({ resultId }) => {
    const connectionId = results.get(resultId);
    if (connectionId === undefined) return null;
    forget(resultId);
    const c = open.get(connectionId);
    if (!c) return null;
    try {
      await c.closeResult();
    } catch (e) {
      throw toQueryError(e);
    }
    return null;
  });

  return (connectionId) => {
    const resultId = current.get(connectionId);
    if (resultId !== undefined) forget(resultId);
    latest.delete(connectionId);
  };
}
