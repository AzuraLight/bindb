import { ResponseError, type CancellationToken } from 'vscode-jsonrpc/node';
import type { ConnectionConfig, DriverSecrets } from '../driver/config';
import {
  AUTO_COMMIT_MODE_ERROR_CODE,
  CANCELLED_ERROR_CODE,
  CloseConnectionRequest,
  CloseResultRequest,
  CommitRequest,
  ExecuteRequest,
  FetchRequest,
  INVALID_ARGUMENT_ERROR_CODE,
  OpenConnectionRequest,
  RollbackRequest,
  SetAutoCommitRequest,
  UNKNOWN_CONNECTION_ERROR_CODE,
  UNKNOWN_RESULT_ERROR_CODE,
  type ExecuteResponse,
  type QueryErrorData,
} from '../driver/process/protocol';
import type { ErrorTransactionInfo, RowsChunk, TransactionInfo, TransactionResult } from '../driver/types';
import { DriverHost, DriverProcessExitedError, type DriverExitInfo, type DriverHostOptions } from './driverHost';

/** Connection state of a data source. */
export type DataSourceState = 'disconnected' | 'connecting' | 'connected' | 'failed';

/** A state change, as reported to {@link DataSourceRuntime.onStateChange} listeners. */
export type DataSourceStateChange = {
  state: DataSourceState;
  /** Set when the state is `failed`. */
  error?: DataSourceError;
};

/** Why a data source failed. */
export class DataSourceError extends Error {
  constructor(
    message: string,
    /** Driver error code (for example `28P01` or `ER_ACCESS_DENIED_ERROR`) when the driver reported one. */
    readonly code?: string,
    /** Exit info when the failure was the driver process ending. */
    readonly exit?: DriverExitInfo,
    /** Transaction state after a failed statement, fetch or transaction call, when the call reached the driver. */
    readonly transaction?: ErrorTransactionInfo,
  ) {
    super(message);
  }
}

/** Rejects operations that need a connected data source. */
export class DataSourceNotConnectedError extends Error {
  constructor(state: DataSourceState) { super(`data source is not connected (${state})`); }
}

/** Rejects a statement on a connection id that is not open in this data source. */
export class UnknownConnectionError extends Error {
  constructor(connectionId: string) { super(`connection is not open: ${connectionId}`); }
}

/** Rejects a fetch of a result id that is not open (never existed, ended, closed or replaced). */
export class UnknownResultError extends Error {}

/** Rejects an invalid argument (blank SQL, a negative or non-integer fetch size). */
export class InvalidQueryArgumentError extends Error {}

/**
 * Rejects an execute that was cancelled: either while it waited behind earlier calls (nothing was sent), or after
 * its statement ran (the result it opened was closed).
 */
export class QueryCancelledError extends Error {
  constructor(
    message: string,
    /** Transaction state after the statement, when it ran before the cancellation; unset when nothing was sent. */
    readonly transaction?: ErrorTransactionInfo,
  ) {
    super(message);
  }
}

/** Rejects a commit or rollback in auto-commit mode. */
export class AutoCommitModeError extends Error {}

/**
 * Normalizes an error of a query request by its response error code. A database error becomes a
 * {@link DataSourceError} with the driver's code; anything else (the driver process ending, a cancellation before
 * sending) passes through as is.
 *
 * @param connectionId - Connection id of the request, for {@link UnknownConnectionError}.
 */
function toQueryError(e: unknown, connectionId = ''): unknown {
  if (!(e instanceof ResponseError)) return e;
  if (e.code === UNKNOWN_CONNECTION_ERROR_CODE) return new UnknownConnectionError(connectionId);
  if (e.code === UNKNOWN_RESULT_ERROR_CODE) return new UnknownResultError(e.message);
  if (e.code === INVALID_ARGUMENT_ERROR_CODE) return new InvalidQueryArgumentError(e.message);
  if (e.code === CANCELLED_ERROR_CODE) return new QueryCancelledError(e.message, transactionOf(e));
  if (e.code === AUTO_COMMIT_MODE_ERROR_CODE) return new AutoCommitModeError(e.message);
  return toDataSourceError(e);
}

/** Options for {@link DataSourceRuntime}. */
export type DataSourceRuntimeOptions = {
  /** Data source id. */
  id: string;
  /** Stored connection config. */
  config: ConnectionConfig;
  /** Returns the secrets at connect time (from the security layer). */
  secrets: () => Promise<DriverSecrets>;
  /** How to start this data source's driver process. */
  host: DriverHostOptions;
};

/** Transaction state carried by a response error, when the call reached the driver. */
function transactionOf(e: ResponseError<unknown>): ErrorTransactionInfo | undefined {
  const data = e.data as QueryErrorData | undefined;
  return data?.transaction === undefined ? undefined : {
    transaction: data.transaction,
    transactionLost: data.transactionLost === true,
    connectionLost: data.connectionLost === true,
  };
}

/** Normalizes anything thrown while connecting or opening into a {@link DataSourceError}. */
function toDataSourceError(e: unknown): DataSourceError {
  if (e instanceof DataSourceError) return e;
  if (e instanceof DriverProcessExitedError) return new DataSourceError(e.message, undefined, e.info);
  if (e instanceof ResponseError) {
    const data = e.data as QueryErrorData | undefined;
    const code = typeof data?.code === 'string' ? data.code : undefined;
    return new DataSourceError(e.message, code, undefined, transactionOf(e));
  }
  return new DataSourceError(e instanceof Error ? e.message : String(e));
}

/**
 * Runtime state of one data source: its driver process and the connections open in it.
 *
 * @remarks Plays the role of DataGrip's per-data-source connection point. `connect()` starts the driver process
 * (one per data source) and opens a primary connection to verify the settings. Sessions open more connections
 * with {@link DataSourceRuntime.openConnection}. If the driver process ends unexpectedly, every connection is lost
 * and the state becomes `failed`; reconnecting is left to the user.
 */
export class DataSourceRuntime {
  readonly id: string;
  private _state: DataSourceState = 'disconnected';
  private _error?: DataSourceError;
  private _serverVersion?: string;
  private _primary?: string;
  private readonly connections = new Set<string>();
  private readonly listeners = new Set<(change: DataSourceStateChange) => void>();
  private readonly host: DriverHost;
  private connecting?: Promise<void>;
  private disconnecting?: Promise<void>;
  private abortConnect?: () => void;
  /**
   * Bumped on every state change and when a disconnect starts, so a reply that arrives after a disconnect or
   * failure is recognized as stale.
   */
  private generation = 0;

  constructor(private readonly opts: DataSourceRuntimeOptions) {
    this.id = opts.id;
    this.host = new DriverHost(opts.host);
    // While connecting, the failed request already reports the exit, and during a disconnect the exit is wanted;
    // only a connected data source that is not disconnecting reacts here.
    this.host.onExit((info) => {
      if (info.expected || this._state !== 'connected' || this.disconnecting) return;
      this.forgetConnections();
      this.setState('failed', new DataSourceError(`driver process ended unexpectedly: ${new DriverProcessExitedError(info).message}`, undefined, info));
    });
  }

  /** Current state. */
  get state(): DataSourceState { return this._state; }
  /** Error of the last failure, while the state is `failed`. */
  get error(): DataSourceError | undefined { return this._error; }
  /** Server version reported by the primary connection, while connected. */
  get serverVersion(): string | undefined { return this._serverVersion; }
  /** Id of the primary connection, while connected. */
  get primaryConnectionId(): string | undefined { return this._primary; }
  /** Ids of all open connections, including the primary one. */
  get connectionIds(): string[] { return [...this.connections]; }
  /** Pid of the driver process, if it is running. */
  get driverPid(): number | undefined { return this.host.pid; }

  /**
   * Subscribes to state changes. A listener that throws does not affect other listeners.
   *
   * @returns A function that unsubscribes.
   */
  onStateChange(listener: (change: DataSourceStateChange) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private forgetConnections(): void {
    this.connections.clear();
    this._primary = undefined;
  }

  private setState(state: DataSourceState, error?: DataSourceError): void {
    this.generation++;
    this._state = state;
    this._error = error;
    if (state !== 'connected') this._serverVersion = undefined;
    for (const l of [...this.listeners]) {
      try { l({ state, error }); } catch (e) { console.error('[bindb] data source listener failed', e); }
    }
  }

  /**
   * Connects the data source: starts the driver process and opens the primary connection.
   * Concurrent calls share one attempt; calling it while connected does nothing.
   *
   * @throws {@link DataSourceError} If the secrets cannot be read, the driver process cannot start, or the database
   * refuses the connection. The state is then `failed` and the driver process is stopped.
   * Also if {@link DataSourceRuntime.disconnect} cancels the attempt; the state then ends `disconnected`.
   */
  async connect(): Promise<void> {
    if (this.disconnecting) await this.disconnecting;
    if (this._state === 'connected') return;
    if (this.connecting) return this.connecting;
    this.connecting = this.doConnect().finally(() => { this.connecting = undefined; });
    return this.connecting;
  }

  private async doConnect(): Promise<void> {
    this.setState('connecting');
    let aborted = false;
    const abort = new Promise<never>((_, reject) => {
      this.abortConnect = () => {
        aborted = true;
        reject(new DataSourceError('connect was cancelled by disconnect'));
      };
    });
    abort.catch(() => undefined);
    try {
      const secrets = await Promise.race([this.opts.secrets(), abort]);
      await Promise.race([this.host.start(), abort]);
      const r = await Promise.race([this.host.request(OpenConnectionRequest, { config: this.opts.config, secrets }), abort]);
      this.connections.add(r.connectionId);
      this._primary = r.connectionId;
      this._serverVersion = r.serverVersion;
      this.setState('connected');
    } catch (e) {
      this.forgetConnections();
      if (aborted) {
        // A stuck start or open is ended by killing the process; disconnect() then reports `disconnected`.
        await this.host.kill().catch(() => undefined);
        throw e;
      }
      const error = toDataSourceError(e);
      await this.host.stop().catch(() => undefined);
      this.setState('failed', error);
      throw error;
    } finally {
      this.abortConnect = undefined;
    }
  }

  /**
   * Opens one more connection in the driver process, for a session.
   *
   * @returns The new connection id.
   * @throws {@link DataSourceNotConnectedError} If the data source is not connected, or stops being connected
   * before the connection is open.
   * @throws {@link DataSourceError} If the database refuses the connection. The data source stays connected.
   */
  async openConnection(): Promise<string> {
    if (this._state !== 'connected') throw new DataSourceNotConnectedError(this._state);
    // If the data source is disconnected or fails while this is opening, the result is stale: keep no id.
    const generation = this.generation;
    const stale = () => generation !== this.generation;
    let r: { connectionId: string };
    try {
      const secrets = await this.opts.secrets();
      r = await this.host.request(OpenConnectionRequest, { config: this.opts.config, secrets });
    } catch (e) {
      throw stale() ? new DataSourceNotConnectedError(this._state) : toDataSourceError(e);
    }
    if (stale()) throw new DataSourceNotConnectedError(this._state);
    this.connections.add(r.connectionId);
    return r.connectionId;
  }

  /**
   * Closes a connection opened in this data source. Closing an unknown id does nothing.
   * The primary connection is closed only by {@link DataSourceRuntime.disconnect}.
   *
   * @throws {@link DataSourceError} If the driver fails to close it; the id is forgotten anyway.
   */
  async closeConnection(connectionId: string): Promise<void> {
    if (connectionId === this._primary || !this.connections.delete(connectionId)) return;
    if (this._state !== 'connected') return;
    try {
      await this.host.request(CloseConnectionRequest, { connectionId });
    } catch (e) {
      throw toDataSourceError(e);
    }
  }

  /**
   * Sends a query request while connected. A reply that arrives after a disconnect or failure is dropped
   * (the ids it carries belong to a process that is gone) and the call fails with {@link DataSourceNotConnectedError};
   * the driver process ending while waiting fails with {@link DriverProcessExitedError}.
   */
  private async queryRequest<R>(send: () => Promise<R>, connectionId?: string): Promise<R> {
    if (this._state !== 'connected') throw new DataSourceNotConnectedError(this._state);
    const generation = this.generation;
    const stale = () => generation !== this.generation;
    let r: R;
    try {
      r = await send();
    } catch (e) {
      if (e instanceof DriverProcessExitedError) throw e;
      throw stale() ? new DataSourceNotConnectedError(this._state) : toQueryError(e, connectionId);
    }
    if (stale()) throw new DataSourceNotConnectedError(this._state);
    return r;
  }

  /**
   * Runs one statement on a connection and returns its first chunk. A result still open on the connection is
   * closed first. `resultId` is set when the result stays open for {@link DataSourceRuntime.fetch}.
   *
   * @param fetchSize - Rows per chunk; omitted or `0` means the default (200).
   * @param token - Cancelling it after the statement ran closes the result it opened.
   * @throws {@link DataSourceNotConnectedError} If the data source is not connected, or stops being connected.
   * @throws {@link UnknownConnectionError} If the connection id is not open in this data source.
   * @throws {@link InvalidQueryArgumentError} If the SQL is blank or the fetch size is invalid.
   * @throws {@link QueryCancelledError} If the token was cancelled after the statement ran.
   * @throws {@link DataSourceError} If the database rejects the statement (with the driver's code).
   */
  async execute(connectionId: string, sql: string, params?: unknown[], fetchSize?: number, token?: CancellationToken): Promise<ExecuteResponse> {
    return this.queryRequest(() => this.host.request(ExecuteRequest, { connectionId, sql, params, fetchSize }, token), connectionId);
  }

  /**
   * Reads the next chunk of an open result. When the result ends or fails, its id stops working.
   *
   * @throws {@link DataSourceNotConnectedError} If the data source is not connected, or stops being connected.
   * @throws {@link UnknownResultError} If the result id is not open.
   * @throws {@link InvalidQueryArgumentError} If the fetch size is invalid; the result stays open.
   * @throws {@link DataSourceError} If reading fails (with the driver's code); the result is closed.
   */
  async fetch(resultId: string, fetchSize?: number, token?: CancellationToken): Promise<RowsChunk & TransactionInfo> {
    return this.queryRequest(() => this.host.request(FetchRequest, { resultId, fetchSize }, token));
  }

  /**
   * Closes an open result and reports the transaction state afterwards. Closing an unknown or already closed id
   * does nothing and returns `null`.
   *
   * @throws {@link DataSourceNotConnectedError} If the data source is not connected.
   * @throws {@link DataSourceError} If the driver fails to close it.
   */
  async closeResult(resultId: string): Promise<(TransactionInfo & { reconnected: boolean }) | null> {
    return this.queryRequest(() => this.host.request(CloseResultRequest, { resultId }));
  }

  /**
   * Replaces the primary connection with a new one, for a shared session whose primary connection was lost:
   * opens the new one, then closes the old one (best effort).
   *
   * @returns The new primary connection id.
   * @throws {@link DataSourceNotConnectedError} If the data source is not connected, or stops being connected.
   * @throws {@link DataSourceError} If the database refuses the connection; the old primary stays.
   */
  async replacePrimary(): Promise<string> {
    const id = await this.openConnection();
    const old = this._primary;
    this._primary = id;
    if (old !== undefined) {
      this.connections.delete(old);
      await this.host.request(CloseConnectionRequest, { connectionId: old }).catch(() => undefined);
    }
    return id;
  }

  /**
   * Switches the commit mode of a connection. Turning auto-commit back on commits an open transaction first; if
   * that commit fails, the mode stays manual. A result still open on the connection is closed first.
   *
   * @throws {@link DataSourceNotConnectedError} If the data source is not connected, or stops being connected.
   * @throws {@link UnknownConnectionError} If the connection id is not open in this data source.
   * @throws {@link DataSourceError} If the database rejects the switch or the commit (with the driver's code).
   */
  async setAutoCommit(connectionId: string, autoCommit: boolean): Promise<TransactionResult> {
    return this.queryRequest(() => this.host.request(SetAutoCommitRequest, { connectionId, autoCommit }), connectionId);
  }

  /**
   * Commits the open transaction of a connection; with none open, sends nothing. A result still open on the
   * connection is closed first.
   *
   * @throws {@link AutoCommitModeError} In auto-commit mode.
   * @throws {@link DataSourceNotConnectedError} If the data source is not connected, or stops being connected.
   * @throws {@link UnknownConnectionError} If the connection id is not open in this data source.
   * @throws {@link DataSourceError} If the database rejects the commit (with the driver's code).
   */
  async commit(connectionId: string): Promise<TransactionResult> {
    return this.queryRequest(() => this.host.request(CommitRequest, { connectionId }), connectionId);
  }

  /**
   * Rolls back the open transaction of a connection; with none open, sends nothing. A result still open on the
   * connection is closed first.
   *
   * @throws {@link AutoCommitModeError} In auto-commit mode.
   * @throws {@link DataSourceNotConnectedError} If the data source is not connected, or stops being connected.
   * @throws {@link UnknownConnectionError} If the connection id is not open in this data source.
   * @throws {@link DataSourceError} If the database rejects the rollback (with the driver's code).
   */
  async rollback(connectionId: string): Promise<TransactionResult> {
    return this.queryRequest(() => this.host.request(RollbackRequest, { connectionId }), connectionId);
  }

  /**
   * Disconnects: closes every connection (best effort) and stops the driver process.
   * A connect in progress is cancelled (its promise rejects) rather than awaited, so a connect stuck on secrets
   * or on an unreachable host cannot block it. Does nothing when already disconnected.
   */
  async disconnect(): Promise<void> {
    if (this.connecting) {
      this.abortConnect?.();
      await this.connecting.catch(() => undefined);
    }
    if (this.disconnecting) return this.disconnecting;
    if (this._state === 'disconnected') return;
    // Opens still in flight become stale now; their connections die with the process.
    this.generation++;
    this.disconnecting = (async () => {
      for (const connectionId of [...this.connections]) {
        await this.host.request(CloseConnectionRequest, { connectionId }).catch(() => undefined);
      }
      this.forgetConnections();
      await this.host.stop().catch(() => undefined);
      this.setState('disconnected');
    })().finally(() => { this.disconnecting = undefined; });
    return this.disconnecting;
  }
}
