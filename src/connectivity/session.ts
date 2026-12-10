import type { CancellationToken } from 'vscode-jsonrpc/node';
import type { ExecuteResponse } from '../driver/process/protocol';
import type { RowsChunk, TransactionInfo, TransactionResult, TransactionState } from '../driver/types';
import { DataSourceError, QueryCancelledError, type DataSourceRuntime } from './dataSourceRuntime';

/**
 * How clients share connections, as DataGrip's session modes do.
 *
 * - `shared`: every client uses one session on the data source's primary connection (the default).
 * - `sharedIntrospection`: introspection uses its own session; every other client shares one.
 * - `dedicated`: every client, introspection included, gets its own session and connection.
 */
export type SessionMode = 'shared' | 'sharedIntrospection' | 'dedicated';

/** What a client is. */
export type ClientKind = 'console' | 'dataEditor' | 'introspection';

/** What to do with an open transaction when its session ends. */
export type TransactionChoice = 'commit' | 'rollback';

/** Rejects ending a session, or disconnecting, while a transaction may be open and no choice was given. */
export class PendingTransactionError extends Error {}

/** Rejects a request of a client that was closed. */
export class ClientClosedError extends Error {}

/** Result of {@link SessionClient.close}. */
export type CloseReport = {
  /** Error of the commit or rollback chosen for the session's transaction; the session was closed anyway. */
  failure?: unknown;
  /** Set when `commit` was chosen and the server rolled back instead (a failed PostgreSQL transaction). */
  rolledBack?: true;
};

/** Result of {@link SessionManager.disconnect}. */
export type DisconnectReport = {
  /** Sessions whose commit or rollback failed; the disconnect went on anyway. */
  failures: { session: Session; error: unknown }[];
  /** Sessions for which `commit` was chosen and the server rolled back instead (a failed PostgreSQL transaction). */
  rolledBack: Session[];
};

/**
 * One connection and its commit mode, used by one or more clients. Transactions belong to the connection, so the
 * clients of a session share its transaction and commit mode.
 */
export class Session {
  private _connectionId?: string;
  private _autoCommit = true;
  private _transaction: TransactionState = 'none';
  /** The connection was lost; the next call replaces it (the shared session replaces the primary connection). */
  private lostConnection = false;
  /** The connection was lost; the next response reports `reconnected`. */
  private reopened = false;
  /** Id of the result open on the session's connection, if any. */
  private openResult?: string;
  private acquiring?: Promise<string>;
  /** Clients using this session. */
  readonly clients = new Set<SessionClient>();

  /**
   * @param runtime - Data source of the session.
   * @param owned - True when the session opens a connection of its own; false for the shared session, which uses
   * the data source's primary connection.
   * @param onLost - Called when the connection goes away with the data source while a transaction may be open.
   */
  constructor(
    private readonly runtime: DataSourceRuntime,
    readonly owned: boolean,
    private readonly onLost: (session: Session) => void,
  ) {}

  /** Connection id in use, if the session has one now. */
  get connectionId(): string | undefined { return this.live() ? this._connectionId : undefined; }
  /** Whether statements commit on their own. A new session starts in auto-commit mode. */
  get autoCommit(): boolean { return this._autoCommit; }
  /** Transaction state last reported by the server for this session's connection. */
  get transaction(): TransactionState { return this.live() ? this._transaction : 'none'; }
  /** Whether a transaction may be open: open, failed, or not known while a MySQL result is open (see `settle`). */
  get pending(): boolean { return this.transaction !== 'none'; }

  private live(): boolean {
    return this._connectionId !== undefined && this.runtime.state === 'connected' && this.runtime.connectionIds.includes(this._connectionId);
  }

  /**
   * The session's connection, connecting the data source first when it is not connected. A connection that is
   * gone (the data source was disconnected or failed, or the connection was lost) is replaced, and the commit mode
   * is applied to the new one.
   */
  connection(): Promise<string> {
    this.acquiring ??= this.acquire().finally(() => { this.acquiring = undefined; });
    return this.acquiring;
  }

  private async acquire(): Promise<string> {
    if (this.runtime.state !== 'connected') await this.runtime.connect();
    if (this.live()) return this._connectionId!;
    const lost = this.lostConnection;
    // Gone with the data source (disconnect, failure) rather than lost on its own: the transaction went with it.
    if (this._connectionId !== undefined && !lost) this.loseTransaction();
    this._connectionId = undefined;
    this._transaction = 'none';
    this.openResult = undefined;
    const id = this.owned ? await this.runtime.openConnection()
      : lost ? await this.runtime.replacePrimary()
      : this.runtime.primaryConnectionId!;
    this.lostConnection = false;
    if (!this._autoCommit) {
      try {
        await this.runtime.setAutoCommit(id, false);
      } catch (e) {
        if (id !== this.runtime.primaryConnectionId) await this.runtime.closeConnection(id).catch(() => undefined);
        throw e;
      }
    }
    this._connectionId = id;
    return id;
  }

  /**
   * Forgets the transaction of a connection that went away with the data source, reporting it when one may have
   * been open.
   */
  loseTransaction(): void {
    const had = this._transaction !== 'none';
    this._transaction = 'none';
    this.openResult = undefined;
    // A lost connection went with the data source too, so the next connection needs no replacing.
    this.lostConnection = false;
    if (had) this.onLost(this);
  }

  /** Forgets a connection that an error reported lost; the next call replaces it. */
  private markLost(): void {
    const id = this._connectionId;
    this._connectionId = undefined;
    this._transaction = 'none';
    this.openResult = undefined;
    this.reopened = true;
    this.lostConnection = true;
    // The shared session's primary connection is replaced on the next call.
    if (this.owned && id !== undefined) void this.runtime.closeConnection(id).catch(() => undefined);
  }

  /** Records the state of a response and adds what the session knows to it. */
  private finish<T extends TransactionInfo & { reconnected?: boolean }>(r: T): T {
    const out = { ...r };
    if (this.reopened && 'reconnected' in out) {
      out.reconnected = true;
      this.reopened = false;
    }
    this._transaction = out.transaction;
    return out;
  }

  /** Records the state an error carries, and forgets a lost connection. */
  private failed(e: unknown): never {
    if ((e instanceof DataSourceError || e instanceof QueryCancelledError) && e.transaction) {
      this._transaction = e.transaction.transaction;
      if (e.transaction.connectionLost) this.markLost();
    }
    throw e;
  }

  /** Runs a call on the session's connection and records the state of its response. */
  async run<T extends TransactionInfo & { reconnected?: boolean }>(call: (connectionId: string) => Promise<T>): Promise<T> {
    const id = await this.connection();
    try {
      return this.finish(await call(id));
    } catch (e) {
      this.failed(e);
    }
  }

  /** Runs a call on a result of the session and records the state of its response. */
  async read<T extends TransactionInfo>(call: () => Promise<T>): Promise<T> {
    try {
      return this.finish(await call());
    } catch (e) {
      this.failed(e);
    }
  }

  /** Runs a statement; the result it leaves open becomes the session's open result. */
  async execute(sql: string, params?: unknown[], fetchSize?: number, token?: CancellationToken): Promise<ExecuteResponse> {
    this.openResult = undefined;
    const r = await this.run((id) => this.runtime.execute(id, sql, params, fetchSize, token));
    this.openResult = r.resultId;
    return r;
  }

  /** Reads the next chunk of a result; a result that ends or fails is no longer open. */
  async fetch(resultId: string, fetchSize?: number, token?: CancellationToken): Promise<RowsChunk & TransactionInfo> {
    try {
      const r = await this.read(() => this.runtime.fetch(resultId, fetchSize, token));
      if (r.done && this.openResult === resultId) this.openResult = undefined;
      return r;
    } catch (e) {
      if (this.openResult === resultId) this.openResult = undefined;
      throw e;
    }
  }

  /** Closes a result and records the transaction state reported with it. */
  async closeResult(resultId: string): Promise<void> {
    if (this.openResult === resultId) this.openResult = undefined;
    // An unknown or already closed id answers null: nothing changed, so the recorded state stays.
    await this.read(async () => (await this.runtime.closeResult(resultId)) ?? { transaction: this._transaction, transactionLost: false });
  }

  /** Runs a call that closes the open result first (commit mode, commit, rollback). */
  async transactionCall(call: (connectionId: string) => Promise<TransactionResult>): Promise<TransactionResult> {
    this.openResult = undefined;
    return this.run(call);
  }

  /** Switches the commit mode; turning auto-commit back on commits an open transaction first. */
  async setAutoCommit(autoCommit: boolean): Promise<TransactionResult> {
    const r = await this.transactionCall((id) => this.runtime.setAutoCommit(id, autoCommit));
    this._autoCommit = autoCommit;
    return r;
  }

  /**
   * Makes the transaction state known before deciding whether a transaction is open: while a MySQL row result is
   * open the state is `unknown`, so that result is closed first, which reads the state.
   */
  async settle(): Promise<void> {
    if (this.transaction === 'unknown' && this.openResult !== undefined) await this.closeResult(this.openResult);
  }

  /**
   * Commits or rolls back what may be open. In auto-commit mode (a transaction the user began with `BEGIN`) it runs
   * `COMMIT` or `ROLLBACK` as a statement, since the driver's commit and rollback refuse that mode.
   *
   * @returns True when `commit` was chosen and the server rolled back instead.
   */
  async end(choice: TransactionChoice): Promise<boolean> {
    if (!this.pending) return false;
    if (this._autoCommit) {
      // A COMMIT statement in a failed PostgreSQL transaction succeeds and rolls back; the statement result does
      // not say so, so the state before it does.
      const failed = this._transaction === 'failed';
      await this.execute(choice === 'commit' ? 'COMMIT' : 'ROLLBACK');
      return choice === 'commit' && failed;
    }
    const r = await this.transactionCall((id) => (choice === 'commit' ? this.runtime.commit(id) : this.runtime.rollback(id)));
    return choice === 'commit' && r.rolledBack;
  }

  /** Closes the session's own connection; the shared session keeps the primary connection. */
  async closeConnection(): Promise<void> {
    const id = this.connectionId;
    this._connectionId = undefined;
    this._transaction = 'none';
    this.openResult = undefined;
    if (this.owned && id !== undefined) await this.runtime.closeConnection(id);
  }
}

/** A console, data editor or introspection that runs statements through a session. */
export class SessionClient {
  private closed = false;

  constructor(
    readonly kind: ClientKind,
    readonly session: Session,
    private readonly runtime: DataSourceRuntime,
    private readonly detach: (client: SessionClient) => void,
  ) {}

  /** Whether statements commit on their own (the session's mode). */
  get autoCommit(): boolean { return this.session.autoCommit; }
  /** Transaction state of the session. */
  get transaction(): TransactionState { return this.session.transaction; }

  /** Rejects the requests below once the client is closed. */
  private open(): void {
    if (this.closed) throw new ClientClosedError('the client is closed');
  }

  /**
   * Runs one statement on the session's connection, connecting the data source first when needed. Requests of the
   * clients of one session run in the order they were made.
   *
   * @throws {@link ClientClosedError} If the client is closed; so do the other requests of a closed client.
   */
  async execute(sql: string, params?: unknown[], fetchSize?: number, token?: CancellationToken): Promise<ExecuteResponse> {
    this.open();
    return this.session.execute(sql, params, fetchSize, token);
  }

  /** Reads the next chunk of a result this client opened. */
  async fetch(resultId: string, fetchSize?: number, token?: CancellationToken): Promise<RowsChunk & TransactionInfo> {
    this.open();
    return this.session.fetch(resultId, fetchSize, token);
  }

  /** Closes a result this client opened. */
  async closeResult(resultId: string): Promise<void> {
    this.open();
    return this.session.closeResult(resultId);
  }

  /** Switches the session's commit mode, for every client of the session. */
  async setAutoCommit(autoCommit: boolean): Promise<TransactionResult> {
    this.open();
    return this.session.setAutoCommit(autoCommit);
  }

  /** Commits the session's transaction. */
  async commit(): Promise<TransactionResult> {
    this.open();
    return this.session.transactionCall((id) => this.runtime.commit(id));
  }

  /** Rolls back the session's transaction. */
  async rollback(): Promise<TransactionResult> {
    this.open();
    return this.session.transactionCall((id) => this.runtime.rollback(id));
  }

  /**
   * Closes the client. A shared session and its transaction stay as they are, even for its last client. A session
   * of its own ends: with a transaction open, `choice` commits or rolls it back first (a caller closing without the
   * user, such as cleanup, passes `rollback`); with none open, `choice` is ignored. If that commit or rollback
   * fails, the session is closed anyway and the failure is reported (the server rolls back what is left).
   *
   * @throws {@link PendingTransactionError} If the session is its own, a transaction is open and no choice was
   * given. Nothing changes, except that an open MySQL result whose state was unknown has been closed.
   */
  async close(choice?: TransactionChoice): Promise<CloseReport> {
    if (this.closed) return {};
    const report: CloseReport = {};
    if (this.session.owned) {
      await this.session.settle();
      if (this.session.pending) {
        if (!choice) throw new PendingTransactionError('the session has a transaction that is not committed');
        try {
          if (await this.session.end(choice)) report.rolledBack = true;
        } catch (failure) {
          report.failure = failure;
        }
      }
      await this.session.closeConnection();
    }
    this.closed = true;
    this.detach(this);
    return report;
  }
}

/**
 * Sessions of one data source: which session each client uses, by {@link SessionMode}.
 *
 * @remarks A client can be opened while the data source is not connected; its first request connects it. A
 * session survives a disconnect, a reconnect and a failed driver process: its next request gets a connection again
 * and applies its commit mode to it. When the data source fails or is disconnected while a session's transaction
 * may be open, {@link SessionManager.onTransactionLost} listeners hear of it at once.
 */
export class SessionManager {
  private _mode: SessionMode = 'shared';
  private shared?: Session;
  private introspection?: Session;
  private readonly sessions = new Set<Session>();
  private readonly lostListeners = new Set<(session: Session) => void>();

  constructor(private readonly runtime: DataSourceRuntime) {
    runtime.onStateChange(({ state }) => {
      if (state === 'failed' || state === 'disconnected') for (const s of this.sessions) s.loseTransaction();
    });
  }

  /**
   * Subscribes to sessions losing a transaction that may have been open, because the data source failed or was
   * disconnected. A listener that throws does not affect other listeners.
   *
   * @returns A function that unsubscribes.
   */
  onTransactionLost(listener: (session: Session) => void): () => void {
    this.lostListeners.add(listener);
    return () => this.lostListeners.delete(listener);
  }

  private readonly lost = (session: Session) => {
    for (const l of [...this.lostListeners]) {
      try { l(session); } catch (e) { console.error('[bindb] session listener failed', e); }
    }
  };

  /** Mode used for clients opened from now on. */
  get mode(): SessionMode { return this._mode; }

  /** Sessions in use. */
  get all(): Session[] { return [...this.sessions]; }

  /** Changes the mode for clients opened from now on; clients already open keep their sessions. */
  setMode(mode: SessionMode): void { this._mode = mode; }

  /** Opens a client and gives it the session the mode calls for. No connection is opened yet. */
  openClient(kind: ClientKind): SessionClient {
    const session = this.sessionFor(kind);
    this.sessions.add(session);
    const client = new SessionClient(kind, session, this.runtime, (c) => {
      session.clients.delete(c);
      if (session.owned && session !== this.introspection && session.clients.size === 0) this.sessions.delete(session);
      if (session === this.introspection && session.clients.size === 0) {
        this.introspection = undefined;
        this.sessions.delete(session);
      }
    });
    session.clients.add(client);
    return client;
  }

  private sessionFor(kind: ClientKind): Session {
    if (this._mode === 'dedicated') return new Session(this.runtime, true, this.lost);
    if (this._mode === 'sharedIntrospection' && kind === 'introspection') {
      return (this.introspection ??= new Session(this.runtime, true, this.lost));
    }
    return (this.shared ??= new Session(this.runtime, false, this.lost));
  }

  /**
   * Disconnects the data source. With sessions whose transaction is open, `choice` is applied to each of them
   * first; one that fails does not stop the others or the disconnect.
   *
   * @throws {@link PendingTransactionError} If a transaction is open and no choice was given. Nothing changes,
   * except that open MySQL results whose state was unknown have been closed.
   */
  async disconnect(choice?: TransactionChoice): Promise<DisconnectReport> {
    for (const s of this.all) await s.settle();
    const pending = this.all.filter((s) => s.pending);
    if (pending.length > 0 && !choice) throw new PendingTransactionError('a session has a transaction that is not committed');
    const failures: DisconnectReport['failures'] = [];
    const rolledBack: Session[] = [];
    for (const s of pending) {
      try {
        if (await s.end(choice!)) rolledBack.push(s);
      } catch (error) {
        failures.push({ session: s, error });
      }
    }
    await this.runtime.disconnect();
    return { failures, rolledBack };
  }

  /**
   * Disconnects as {@link SessionManager.disconnect} does, then connects again. Sessions keep their commit mode and
   * apply it to their next connection.
   *
   * @throws {@link PendingTransactionError} If a transaction may be open and no choice was given. Nothing changes.
   */
  async reconnect(choice?: TransactionChoice): Promise<DisconnectReport> {
    const report = await this.disconnect(choice);
    await this.runtime.connect();
    return report;
  }
}
