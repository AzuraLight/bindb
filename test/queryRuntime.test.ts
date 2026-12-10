// connectivity: statement execution through DataSourceRuntime and the real driver process (src/driver/process/main.ts).
// Row ids (A1, D1, …) refer to the state table of the query-execution design.
// SQLite always runs; PostgreSQL runs when the BINDB_TEST_PG variables are set.
import { describe, it, afterEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CancellationTokenSource } from 'vscode-jsonrpc/node';
import { connectionConfig, type ConnectionConfig } from '../src/driver/config';
import {
  DataSourceError,
  DataSourceNotConnectedError,
  DataSourceRuntime,
  InvalidQueryArgumentError,
  QueryCancelledError,
  UnknownConnectionError,
  UnknownResultError,
} from '../src/connectivity/dataSourceRuntime';
import { DriverProcessExitedError } from '../src/connectivity/driverHost';
import { ConnectionFactory } from '../src/driver/factory';
import { testServer as server, testServerConfig, waitFor } from './helpers';

const MAIN = join(import.meta.dirname, '..', 'src', 'driver', 'process', 'main.ts');
const dir = mkdtempSync(join(tmpdir(), 'bindb-qrt-'));
after(() => rmSync(dir, { recursive: true, force: true }));

const runtimes: DataSourceRuntime[] = [];
afterEach(async () => {
  for (const r of runtimes.splice(0)) await r.disconnect();
});

async function connected(config: ConnectionConfig, password?: string) {
  const r = new DataSourceRuntime({ id: `q${runtimes.length}`, config, secrets: async () => ({ password }), host: { modulePath: MAIN, execArgv: ['--import', 'tsx'] } });
  runtimes.push(r);
  await r.connect();
  return r;
}
const sqlite = () => connected(connectionConfig().driver('sqlite').file(join(dir, 'r.db')).build());
const series = (n: number) => `WITH RECURSIVE t(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM t WHERE n<${n}) SELECT n FROM t`;

describe('DataSourceRuntime statements (SQLite)', () => {
  it('A1, A2: a result that is done carries no result id', async () => {
    const r = await sqlite();
    const a = await r.execute(r.primaryConnectionId!, "SELECT 'x' AS a WHERE 1=0");
    assert.equal(a.kind === 'rows' && a.done, true);
    assert.equal(a.resultId, undefined);
    const b = await r.execute(r.primaryConnectionId!, series(3), [], 5);
    assert.equal(b.resultId, undefined);
  });

  it('A3, A4, B2, B3: an open result has an id until its last chunk', async () => {
    const r = await sqlite();
    const a = await r.execute(r.primaryConnectionId!, series(4), [], 2);
    assert.ok(a.resultId);
    assert.deepEqual(await r.fetch(a.resultId, 2), { rows: [[3n], [4n]], done: false, transaction: 'none', transactionLost: false });
    assert.deepEqual(await r.fetch(a.resultId, 2), { rows: [], done: true, transaction: 'none', transactionLost: false });
    await assert.rejects(r.fetch(a.resultId), UnknownResultError);
  });

  it('A5: an update carries the changed row count and no result id', async () => {
    const r = await sqlite();
    const c = r.primaryConnectionId!;
    await r.execute(c, 'CREATE TABLE IF NOT EXISTS r_t (id INT)');
    assert.deepEqual(await r.execute(c, 'INSERT INTO r_t VALUES (1), (2)'), { kind: 'update', affectedRows: 2, reconnected: false, transaction: 'none', transactionLost: false });
    await r.execute(c, 'DROP TABLE r_t');
  });

  it('A10, B6: argument errors are InvalidQueryArgumentError; a bad fetch size keeps the result open', async () => {
    const r = await sqlite();
    const c = r.primaryConnectionId!;
    await assert.rejects(r.execute(c, '  '), InvalidQueryArgumentError);
    const a = await r.execute(c, series(5), [], 2);
    await assert.rejects(r.fetch(a.resultId!, -1), InvalidQueryArgumentError);
    assert.deepEqual((await r.fetch(a.resultId!, 2)).rows, [[3n], [4n]]);
  });

  it('A11: a database error is a DataSourceError with the driver code', async () => {
    const r = await sqlite();
    await assert.rejects(r.execute(r.primaryConnectionId!, 'SELEC 1'), (e) => e instanceof DataSourceError && e.code === 'ERR_SQLITE_ERROR');
  });

  it('A14, A15: bigint and bytes survive the driver process boundary', async () => {
    const r = await sqlite();
    const a = await r.execute(r.primaryConnectionId!, "SELECT 9223372036854775807 AS i, X'0102' AS b");
    assert.equal(a.kind, 'rows');
    const [i, b] = (a as { rows: unknown[][] }).rows[0];
    assert.equal(i, 9223372036854775807n);
    assert.ok(b instanceof Uint8Array);
    assert.deepEqual([...b], [1, 2]);
  });

  it('B4, B5: an unknown, closed or replaced result id is UnknownResultError', async () => {
    const r = await sqlite();
    const c = r.primaryConnectionId!;
    await assert.rejects(r.fetch('no-such-id'), UnknownResultError);
    const a = await r.execute(c, series(5), [], 2);
    await r.closeResult(a.resultId!);
    await assert.rejects(r.fetch(a.resultId!), UnknownResultError);
    const b = await r.execute(c, series(5), [], 2);
    const n = await r.execute(c, series(5), [], 2);
    await assert.rejects(r.fetch(b.resultId!), UnknownResultError);
    assert.deepEqual((await r.fetch(n.resultId!, 1)).rows, [[3n]]);
  });

  it('B8: closing an unknown or closed result id does nothing', async () => {
    const r = await sqlite();
    const a = await r.execute(r.primaryConnectionId!, series(5), [], 2);
    await r.closeResult(a.resultId!);
    await r.closeResult(a.resultId!);
    await r.closeResult('no-such-id');
  });

  it('B8: closing a replaced result id leaves the new result open', async () => {
    const r = await sqlite();
    const c = r.primaryConnectionId!;
    const a = await r.execute(c, series(5), [], 2);
    const b = await r.execute(c, series(5), [], 2);
    await r.closeResult(a.resultId!);
    assert.deepEqual((await r.fetch(b.resultId!, 1)).rows, [[3n]]);
  });

  it('C10: of two statements made together, the first result id never reads the second result', async () => {
    const r = await sqlite();
    const c = r.primaryConnectionId!;
    const [a, b] = await Promise.all([r.execute(c, series(5), [], 2), r.execute(c, 'SELECT 100 AS x UNION ALL SELECT 200 UNION ALL SELECT 300', [], 1)]);
    if (a.resultId) await assert.rejects(r.fetch(a.resultId), UnknownResultError);
    assert.deepEqual((await r.fetch(b.resultId!, 1)).rows, [[200n]]);
  });

  it('D1: an unknown or closed connection id is UnknownConnectionError', async () => {
    const r = await sqlite();
    await assert.rejects(r.execute('no-such-id', 'SELECT 1'), UnknownConnectionError);
    const extra = await r.openConnection();
    await r.closeConnection(extra);
    await assert.rejects(r.execute(extra, 'SELECT 1'), UnknownConnectionError);
  });

  it('D2: execute, fetch and close need a connected data source', async () => {
    const r = await sqlite();
    const c = r.primaryConnectionId!;
    const a = await r.execute(c, series(5), [], 2);
    await r.disconnect();
    await assert.rejects(r.execute(c, 'SELECT 1'), DataSourceNotConnectedError);
    await assert.rejects(r.fetch(a.resultId!), DataSourceNotConnectedError);
    await assert.rejects(r.closeResult(a.resultId!), DataSourceNotConnectedError);
  });

  it('D3: the primary connection runs statements', async () => {
    const r = await sqlite();
    const a = await r.execute(r.primaryConnectionId!, 'SELECT 1 AS one');
    assert.deepEqual(a.kind === 'rows' && a.rows, [[1n]]);
  });

  it('D4: closing a connection with an open result makes the result id unknown', async () => {
    const r = await sqlite();
    const extra = await r.openConnection();
    const a = await r.execute(extra, series(5), [], 2);
    await r.closeConnection(extra);
    await assert.rejects(r.fetch(a.resultId!), UnknownResultError);
  });

  it('D5: a reply that arrives after disconnect starts is dropped', async () => {
    const r = await sqlite();
    const rejected = assert.rejects(r.execute(r.primaryConnectionId!, series(5), [], 2), DataSourceNotConnectedError);
    await r.disconnect();
    await rejected;
  });

  it('D6: after the driver process dies, the data source fails and forgets every id', async () => {
    const r = await sqlite();
    const c = r.primaryConnectionId!;
    await r.execute(c, series(5), [], 2);
    process.kill(r.driverPid!, 'SIGKILL');
    assert.ok(await waitFor(() => r.state === 'failed', 5000));
    assert.deepEqual(r.connectionIds, []);
    await assert.rejects(r.execute(c, 'SELECT 1'), DataSourceNotConnectedError);
  });

  it('D7: ids from before a reconnect: fetch is UnknownResultError, close does nothing, execute is UnknownConnectionError', async () => {
    const r = await sqlite();
    const c = r.primaryConnectionId!;
    const a = await r.execute(c, series(5), [], 2);
    await r.disconnect();
    await r.connect();
    await assert.rejects(r.fetch(a.resultId!), UnknownResultError);
    await r.closeResult(a.resultId!);
    await assert.rejects(r.execute(c, 'SELECT 1'), UnknownConnectionError);
  });
});

const pg = server('PG');
if (pg) {
  describe('DataSourceRuntime statements (PostgreSQL)', () => {
    const open = () => connected(testServerConfig('postgres', pg), pg.password);

    it('D6: a request waiting when the driver process dies fails with DriverProcessExitedError', async () => {
      const r = await open();
      const p = r.execute(r.primaryConnectionId!, 'SELECT pg_sleep(5)');
      setTimeout(() => process.kill(r.driverPid!, 'SIGKILL'), 200);
      await assert.rejects(p, DriverProcessExitedError);
    });

    it('D8: cancelling after the statement ran closes its result and fails with QueryCancelledError', async () => {
      const r = await open();
      const c = r.primaryConnectionId!;
      const watch = await ConnectionFactory.connect(testServerConfig('postgres', pg), { password: pg.password });
      try {
        const pid = (await r.execute(c, 'SELECT pg_backend_pid()') as { rows: unknown[][] }).rows[0][0];
        const cts = new CancellationTokenSource();
        const p = r.execute(c, 'SELECT g FROM pg_sleep(0.5), generate_series(1, 5) g', [], 2, cts.token);
        setTimeout(() => cts.cancel(), 100);
        await assert.rejects(p, QueryCancelledError);
        // A backend with an open result reports `active`; after the close it is `idle`.
        assert.deepEqual((await watch.execute('SELECT state FROM pg_stat_activity WHERE pid = $1', [pid]) as { rows: unknown[][] }).rows, [['idle']]);
      } finally {
        await watch.close();
      }
    });

    it('B7: closing a result id closes the result in the database', async () => {
      const r = await open();
      const c = r.primaryConnectionId!;
      const watch = await ConnectionFactory.connect(testServerConfig('postgres', pg), { password: pg.password });
      try {
        const pid = (await r.execute(c, 'SELECT pg_backend_pid()') as { rows: unknown[][] }).rows[0][0];
        const state = async () => (await watch.execute('SELECT state FROM pg_stat_activity WHERE pid = $1', [pid]) as { rows: unknown[][] }).rows;
        const a = await r.execute(c, 'SELECT g FROM generate_series(1, 5) g', [], 2);
        assert.deepEqual(await state(), [['active']]);
        await r.closeResult(a.resultId!);
        assert.deepEqual(await state(), [['idle']]);
      } finally {
        await watch.close();
      }
    });

    it('C10: of two statements made together, the first result id never reads the second result', async () => {
      const r = await open();
      const c = r.primaryConnectionId!;
      const [a, b] = await Promise.all([
        r.execute(c, 'SELECT g FROM generate_series(1, 5) g', [], 2),
        r.execute(c, 'SELECT g FROM generate_series(100, 105) g', [], 1),
      ]);
      if (a.resultId) await assert.rejects(r.fetch(a.resultId), UnknownResultError);
      assert.deepEqual((await r.fetch(b.resultId!, 1)).rows, [[101]]);
    });
  });
} else {
  it.skip('DataSourceRuntime statements (PostgreSQL) (set BINDB_TEST_PG and BINDB_TEST_PG_USER)');
}

const my = server('MYSQL');
if (my) {
  describe('DataSourceRuntime statements (MySQL)', () => {
    it('D8: cancelling after the statement ran closes its result (the statement is killed)', async () => {
      const r = await connected(testServerConfig('mysql', my), my.password);
      const c = r.primaryConnectionId!;
      const watch = await ConnectionFactory.connect(testServerConfig('mysql', my), { password: my.password });
      try {
        const id = String((await r.execute(c, 'SELECT CONNECTION_ID()') as { rows: unknown[][] }).rows[0][0]);
        const cts = new CancellationTokenSource();
        const p = r.execute(
          c,
          'WITH RECURSIVE t(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM t WHERE n<1000) SELECT a.n, b.n FROM (SELECT SLEEP(0.5)) s, t a, t b',
          [],
          2,
          cts.token,
        );
        setTimeout(() => cts.cancel(), 100);
        await assert.rejects(p, QueryCancelledError);
        // 1317 = ER_QUERY_INTERRUPTED in the thread's statement history: the open result was closed.
        const history = (await watch.execute(
          `SELECT h.MYSQL_ERRNO FROM performance_schema.events_statements_history h
             JOIN performance_schema.threads t ON t.THREAD_ID = h.THREAD_ID WHERE t.PROCESSLIST_ID = ?`,
          [id],
        ) as { rows: unknown[][] }).rows.map((x) => String(x[0]));
        assert.ok(history.includes('1317'), JSON.stringify(history));
      } finally {
        await watch.close();
      }
    });
  });
} else {
  it.skip('DataSourceRuntime statements (MySQL) (set BINDB_TEST_MYSQL and BINDB_TEST_MYSQL_USER)');
}
