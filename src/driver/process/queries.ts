import { randomUUID } from 'node:crypto';
import { ResponseError, type MessageConnection, type RequestType } from 'vscode-jsonrpc/node';
import {
  AutoCommitModeError,
  errorTransaction,
  InvalidArgumentError,
  NoOpenResultError,
  StatementCancelledError,
  type Connection,
  type TransactionResult,
} from '../factory';
import { toResponseError } from './connections';
import {
  AUTO_COMMIT_MODE_ERROR_CODE,
  CANCELLED_ERROR_CODE,
  CloseResultRequest,
  CommitRequest,
  ExecuteRequest,
  FetchRequest,
  INVALID_ARGUMENT_ERROR_CODE,
  RollbackRequest,
  SetAutoCommitRequest,
  UNKNOWN_CONNECTION_ERROR_CODE,
  UNKNOWN_RESULT_ERROR_CODE,
  type ExecuteResponse,
  type QueryErrorData,
} from './protocol';

/** Turns an error of a query call into a response error with the code of its kind and the transaction state. */
function toQueryError(e: unknown): ResponseError<QueryErrorData> {
  const r =
    e instanceof InvalidArgumentError ? new ResponseError<QueryErrorData>(INVALID_ARGUMENT_ERROR_CODE, e.message, {})
    : e instanceof NoOpenResultError ? new ResponseError<QueryErrorData>(UNKNOWN_RESULT_ERROR_CODE, e.message, {})
    : e instanceof AutoCommitModeError ? new ResponseError<QueryErrorData>(AUTO_COMMIT_MODE_ERROR_CODE, e.message, {})
    : e instanceof StatementCancelledError ? new ResponseError<QueryErrorData>(CANCELLED_ERROR_CODE, e.message, {})
    : toResponseError(e);
  const t = errorTransaction(e);
  return t ? new ResponseError<QueryErrorData>(r.code, r.message, { ...r.data, ...t }) : r;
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
  /**
   * Marks a new request that closes the connection's open result: the result's id stops working now, and an
   * earlier execute still running on the connection does not hand out a result id. Returns the request's number.
   */
  const supersede = (connectionId: string): number => {
    const mine = ++sequence;
    latest.set(connectionId, mine);
    const previous = current.get(connectionId);
    if (previous !== undefined) forget(previous);
    return mine;
  };
  /** Registers a handler for a transaction request, which closes the connection's open result first. */
  const onTransaction = <P extends { connectionId: string }>(
    type: RequestType<P, TransactionResult, void>,
    call: (c: Connection, params: P) => Promise<TransactionResult>,
  ) => {
    conn.onRequest(type, async (params) => {
      const c = open.get(params.connectionId);
      if (!c) throw unknownConnection();
      supersede(params.connectionId);
      try {
        return await call(c, params);
      } catch (e) {
        throw toQueryError(e);
      }
    });
  };

  conn.onRequest(ExecuteRequest, async ({ connectionId, sql, params, fetchSize }, token) => {
    const c = open.get(connectionId);
    if (!c) throw unknownConnection();
    // The statement closes the result still open on the connection, so its id stops working now.
    const mine = supersede(connectionId);

    let r: ExecuteResponse;
    try {
      r = await c.execute(sql, params, fetchSize, () => token.isCancellationRequested);
    } catch (e) {
      throw toQueryError(e);
    }
    // A later statement on the same connection has started; it closes this result before it runs.
    if (latest.get(connectionId) !== mine) return r;
    if (token.isCancellationRequested) {
      // The statement ran, so the error carries the transaction state as a database error does.
      const t = c.hasOpenResult ? await c.closeResult().catch((e) => errorTransaction(e) ?? r) : r;
      throw new ResponseError<QueryErrorData>(CANCELLED_ERROR_CODE, 'request was cancelled', {
        transaction: t.transaction,
        transactionLost: t.transactionLost,
        connectionLost: 'connectionLost' in t && t.connectionLost === true,
      });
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
      return await c.closeResult();
    } catch (e) {
      throw toQueryError(e);
    }
  });

  onTransaction<{ connectionId: string; autoCommit: boolean }>(SetAutoCommitRequest, (c, p) => c.setAutoCommit(p.autoCommit));
  onTransaction(CommitRequest, (c) => c.commit());
  onTransaction(RollbackRequest, (c) => c.rollback());

  return (connectionId) => {
    const resultId = current.get(connectionId);
    if (resultId !== undefined) forget(resultId);
    latest.delete(connectionId);
  };
}
