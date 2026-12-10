import mysql from 'mysql2';
import type { ServerConfig } from '../config';
import type { Connector, RowsChunk, TransactionState } from '../types';
import { readOrClose, wrapConnection, type StatementResult } from './connection';

/** How long closing an open result may spend reading and discarding its rest before the connection is reopened. */
const DRAIN_TIMEOUT_MS = 20000;

/** `SERVER_STATUS_IN_TRANS` bit of the server status (mysql2 `constants/server_status.js`). */
const IN_TRANS = 1;

/** Type names keyed by MySQL column type code (mysql2's `Types` table, for example `8` → `LONGLONG`). */
const TYPE_NAMES = mysql.Types as unknown as Record<number, string | undefined>;

/** An event-style query whose rows are buffered until read. */
type Stream = {
  fields?: mysql.FieldPacket[];
  header?: mysql.ResultSetHeader;
  rows: unknown[][];
  /** Set when rows are being thrown away while the result closes. */
  discard: boolean;
  ended: boolean;
  error?: Error;
  /** Called on every event while a reader waits. */
  waiter?: () => void;
};

/**
 * MySQL connector (the `mysql2` library).
 *
 * @remarks Statements run as event-style queries with rows as arrays; reading pauses the socket once a chunk is
 * full. BIGINT and DECIMAL arrive as strings, dates and times as the server's text.
 * MySQL cannot stop sending a result, so closing a result that is not fully read sends `KILL QUERY` from a short
 * second connection of the same user and then reads and discards the rest. If the second connection cannot be
 * opened, or the rest is not read within {@link DRAIN_TIMEOUT_MS}, the connection is destroyed and opened again.
 *
 * Transactions: manual commit mode is `SET autocommit=0`, applied again to a connection opened again. The state
 * comes from the server status of each result; a row result carries none in mysql2, so once it ends or closes the
 * state is read with `DO 0` (measured). While a row result is open the state is `unknown`.
 */
export const mysqlConnector: Connector<ServerConfig & { driver: 'mysql' }> = {
  async connect(cfg, credentials) {
    const options: mysql.ConnectionOptions = {
      host: cfg.host,
      port: cfg.port,
      database: cfg.database,
      user: cfg.user,
      password: credentials.password,
      supportBigNumbers: true,
      bigNumberStrings: true,
      dateStrings: true,
    };
    let stream: Stream | undefined;
    let reconnected = false;
    let autoCommit = true;
    let state: TransactionState = 'none';
    /** Errors of opening a connection; they are not the loss of an open one. */
    const openErrors = new WeakSet<object>();

    const open = (): Promise<mysql.Connection> =>
      new Promise((resolve, reject) => {
        const c = mysql.createConnection(options);
        // An error with no command to take it (for example the server closing an idle connection, or a fatal error
        // during an event-style query) is emitted on the connection; with no listener it would end the process.
        c.on('error', (e) => {
          if (c !== client || !stream) return;
          stream.error ??= e;
          stream.waiter?.();
        });
        c.connect((err) => (err ? reject(err) : resolve(c)));
      });

    let client: mysql.Connection | undefined;
    client = await open();
    const serverVersion = await readOrClose(
      async () => String(((await client!.promise().query<mysql.RowDataPacket[]>('SELECT VERSION() AS v'))[0][0]).v),
      () => client!.promise().end(),
    );

    /**
     * The open client. After closing a result destroyed it and opening again failed, there is none: the next call
     * opens it again (and reports `reconnected`), or fails with the error of opening.
     */
    const connected = async (): Promise<mysql.Connection> => {
      if (!client) {
        let c: mysql.Connection;
        try {
          c = await open();
          if (!autoCommit) await c.promise().query('SET autocommit=0').catch((e) => { c.destroy(); throw e; });
        } catch (e) {
          if (typeof e === 'object' && e !== null) openErrors.add(e);
          throw e;
        }
        client = c;
        state = 'none';
        reconnected = true;
      }
      return client;
    };

    /** Takes the transaction state from a result's server status. */
    const fromStatus = (h: { serverStatus?: number } | undefined) => {
      state = h?.serverStatus !== undefined && (h.serverStatus & IN_TRANS) !== 0 ? 'open' : 'none';
    };
    /** Reads the transaction state with `DO 0`, whose result carries the server status. Keeps `unknown` on failure. */
    const probe = async () => {
      state = 'unknown';
      const [r] = await client!.promise().query<mysql.ResultSetHeader>('DO 0').catch(() => [undefined]);
      if (r) fromStatus(r);
    };
    /** Updates the state once a row result has ended or failed (a fatal error leaves nothing to ask). */
    const settleState = async (s: Stream, done: boolean) => {
      if (s.error) {
        if (!(s.error as { fatal?: boolean }).fatal) await probe();
      } else if (done) {
        await probe();
      } else {
        state = 'unknown';
      }
    };

    /** Waits until `s` has `n` rows, ends or fails; pauses the socket when it stops on a full chunk. */
    const fill = (s: Stream, n: number): Promise<void> =>
      new Promise((resolve) => {
        const check = (): boolean => {
          if (!s.error && !s.ended && s.rows.length < n) return false;
          s.waiter = undefined;
          if (!s.error && !s.ended) client!.pause();
          resolve();
          return true;
        };
        s.waiter = check;
        if (!check()) client!.resume();
      });

    /** Takes the next chunk after {@link fill}; forgets the stream when it ends or fails. */
    const takeChunk = async (s: Stream, n: number): Promise<RowsChunk> => {
      if (s.error) {
        stream = undefined;
        await settleState(s, true);
        throw s.error;
      }
      const rows = s.rows.splice(0, n);
      const done = rows.length < n;
      if (done) stream = undefined;
      await settleState(s, done);
      return { rows, done };
    };
    /** Runs a statement that returns a server status, on the open client. */
    const command = async (sql: string) => {
      const [r] = await (await connected()).promise().query<mysql.ResultSetHeader>(sql);
      fromStatus(r);
    };

    /** Waits until the stream ends, discarding rows; false if it does not end within the timeout. */
    const drain = (s: Stream): Promise<boolean> =>
      new Promise((resolve) => {
        const timer = setTimeout(() => { s.waiter = undefined; resolve(false); }, DRAIN_TIMEOUT_MS);
        const check = (): boolean => {
          if (!s.ended) return false;
          s.waiter = undefined;
          clearTimeout(timer);
          resolve(true);
          return true;
        };
        s.waiter = check;
        if (!check()) client!.resume();
      });

    return wrapConnection(
      'mysql',
      serverVersion,
      async (sql, params) => {
        const [rows, fields] = await (await connected()).promise().query(sql, params);
        return Array.isArray(rows)
          ? { columns: (fields ?? []).map((f) => f.name), rows: rows as Record<string, unknown>[] }
          : { columns: [], rows: [] };
      },
      async () => { await client?.promise().end(); },
      {
        async execute(sql, params, fetchSize): Promise<StatementResult> {
          const c = await connected();
          const s: Stream = { rows: [], discard: false, ended: false };
          stream = s;
          const q = c.query({ sql, values: params, rowsAsArray: true });
          q.on('fields', (f) => { s.fields = f as unknown as mysql.FieldPacket[]; s.waiter?.(); });
          q.on('result', (r) => {
            if (Array.isArray(r)) {
              if (!s.discard) s.rows.push(r);
            } else {
              s.header = r as unknown as mysql.ResultSetHeader;
            }
            s.waiter?.();
          });
          q.on('error', (e) => { s.error ??= e; s.waiter?.(); });
          q.on('end', () => { s.ended = true; s.waiter?.(); });

          await fill(s, fetchSize);
          if (!s.fields && !s.error) {
            stream = undefined;
            fromStatus(s.header);
            return { kind: 'update', affectedRows: s.header?.affectedRows ?? null };
          }
          const chunk = await takeChunk(s, fetchSize);
          return {
            kind: 'rows',
            columns: s.fields!.map((f) => ({ name: f.name, type: TYPE_NAMES[f.columnType ?? -1] ?? null })),
            ...chunk,
          };
        },
        async fetch(fetchSize) {
          const s = stream!;
          await fill(s, fetchSize);
          return await takeChunk(s, fetchSize);
        },
        async closeResult() {
          const s = stream;
          stream = undefined;
          if (!s) return;
          if (!s.ended) {
            s.discard = true;
            s.rows.length = 0;
            const k = await open().catch(() => undefined);
            let drained = false;
            if (k) {
              // A refused KILL (another user's thread, a proxy) is ignored: draining still ends the result, only later.
              await k.promise().query(`KILL QUERY ${client!.threadId}`).catch(() => undefined);
              await k.promise().end().catch(() => undefined);
              drained = await drain(s);
            }
            if (!drained) {
              // The state stays until a new connection opens, so a failed opening does not hide the loss.
              const old = client!;
              client = undefined;
              old.destroy();
              await connected();
              return;
            }
          }
          await probe();
        },
        transaction: () => state,
        async setAutoCommit(on) {
          await command(on ? 'SET autocommit=1' : 'SET autocommit=0');
          autoCommit = on;
        },
        async commit() {
          await command('COMMIT');
          return { rolledBack: false };
        },
        async rollback() { await command('ROLLBACK'); },
        // A lost connection fails with a fatal error (measured); failing to open one again is not a loss.
        isLost: (e) => typeof e === 'object' && e !== null && (e as { fatal?: boolean }).fatal === true && !openErrors.has(e),
        takeReconnected() {
          const r = reconnected;
          reconnected = false;
          return r;
        },
      },
    );
  },
};
